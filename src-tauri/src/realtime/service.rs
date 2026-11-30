use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;

use crate::auth::service::AuthService;
use crate::error::{AppError, ErrorCode, RecoveryAction};
use crate::github::GithubService;
use crate::settings::service::LocalSettingsService;

use super::client::{build_ws_request, CloudflareRealtimeClient};
use super::model::{
    ChatHistoryPage, ChatMessageRecord, PrNotificationEvent, PublishSharedWorkspaceInput,
    RealtimeConnectionState, RealtimeServerFrame, RealtimeStatus, SharedWorkspaceRecord,
};

pub const REALTIME_STATUS_EVENT: &str = "realtime:status";
pub const REALTIME_PR_NOTIFICATION_EVENT: &str = "realtime:pr-notification";
pub const REALTIME_CHAT_MESSAGE_EVENT: &str = "realtime:chat-message";

pub trait RealtimeEventSink: Send + Sync {
    fn emit_status(&self, status: &RealtimeStatus);
    fn emit_pr_notification(&self, notification: &PrNotificationEvent);
    fn emit_chat_message(&self, message: &ChatMessageRecord);
}

pub struct NoopRealtimeEventSink;

impl RealtimeEventSink for NoopRealtimeEventSink {
    fn emit_status(&self, _status: &RealtimeStatus) {}
    fn emit_pr_notification(&self, _notification: &PrNotificationEvent) {}
    fn emit_chat_message(&self, _message: &ChatMessageRecord) {}
}

pub struct TauriRealtimeEventSink {
    app: AppHandle,
}

impl TauriRealtimeEventSink {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl RealtimeEventSink for TauriRealtimeEventSink {
    fn emit_status(&self, status: &RealtimeStatus) {
        let _ = self.app.emit(REALTIME_STATUS_EVENT, status);
    }

    fn emit_pr_notification(&self, notification: &PrNotificationEvent) {
        let _ = self.app.emit(REALTIME_PR_NOTIFICATION_EVENT, notification);
        let summary = format!(
            "[{}] PR #{} ({}) — @{}",
            notification.repository_full_name,
            notification.pr_number,
            describe_pr_action(&notification.action),
            notification.author_login
        );
        let _ = self
            .app
            .notification()
            .builder()
            .title(&summary)
            .body(&notification.title)
            .show();
    }

    fn emit_chat_message(&self, message: &ChatMessageRecord) {
        let _ = self.app.emit(REALTIME_CHAT_MESSAGE_EVENT, message);
    }
}

fn describe_pr_action(action: &str) -> &str {
    match action {
        "opened" => "새 PR",
        "reopened" => "다시 열림",
        "ready_for_review" => "리뷰 준비",
        "review_requested" => "리뷰 요청",
        "merged" => "병합됨",
        "closed" => "닫힘",
        "review_approved" => "승인됨",
        "review_changes_requested" => "수정 요청",
        "review_commented" => "리뷰 코멘트",
        other => other,
    }
}

struct WatchHandle {
    cancellation: CancellationToken,
    tasks: Vec<JoinHandle<()>>,
}

pub struct RealtimeHubService {
    local_settings: LocalSettingsService,
    auth: Option<Arc<AuthService>>,
    github: Option<Arc<GithubService>>,
    client: Arc<CloudflareRealtimeClient>,
    sink: Arc<dyn RealtimeEventSink>,
    status: Mutex<RealtimeStatus>,
    watch: Mutex<Option<WatchHandle>>,
    workspace_installations: Mutex<HashMap<String, u64>>,
}

impl Drop for RealtimeHubService {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.watch.try_lock() {
            if let Some(handle) = guard.take() {
                handle.cancellation.cancel();
            }
        }
    }
}

impl RealtimeHubService {
    pub fn new(
        local_settings: LocalSettingsService,
        auth: Option<Arc<AuthService>>,
        github: Option<Arc<GithubService>>,
        sink: Arc<dyn RealtimeEventSink>,
    ) -> Self {
        let initial_url = local_settings.get_realtime_hub_url().ok().flatten();
        let initial_status = RealtimeStatus::disconnected(initial_url);
        Self {
            local_settings,
            auth,
            github,
            client: Arc::new(CloudflareRealtimeClient::new()),
            sink,
            status: Mutex::new(initial_status),
            watch: Mutex::new(None),
            workspace_installations: Mutex::new(HashMap::new()),
        }
    }

    pub fn without_auth(local_settings: LocalSettingsService) -> Self {
        Self::new(local_settings, None, None, Arc::new(NoopRealtimeEventSink))
    }

    pub async fn status(&self) -> RealtimeStatus {
        let mut current = self.status.lock().await.clone();
        if let Ok(url) = self.local_settings.get_realtime_hub_url() {
            current.hub_url = url.clone();
            if url.is_none() {
                current.state = RealtimeConnectionState::Unconfigured;
            }
        }
        current
    }

    pub async fn set_hub_url(&self, url: Option<&str>) -> Result<RealtimeStatus, AppError> {
        self.stop_watchers().await;
        self.client.clear_session().await;
        self.workspace_installations.lock().await.clear();

        let saved = self.local_settings.set_realtime_hub_url(url)?;
        if saved.is_none() {
            let next = RealtimeStatus::unconfigured();
            self.update_status(next.clone()).await;
            return Ok(next);
        }
        self.reconnect().await
    }

    pub async fn disconnect_and_clear(&self) {
        self.stop_watchers().await;
        self.client.clear_session().await;
        self.workspace_installations.lock().await.clear();
        let hub_url = self.local_settings.get_realtime_hub_url().ok().flatten();
        self.update_status(RealtimeStatus::disconnected(hub_url))
            .await;
    }

    pub async fn reconnect(&self) -> Result<RealtimeStatus, AppError> {
        self.stop_watchers().await;
        let hub_url = self.local_settings.get_realtime_hub_url()?;
        let Some(hub_url) = hub_url else {
            let status = RealtimeStatus::unconfigured();
            self.update_status(status.clone()).await;
            return Ok(status);
        };

        let Some(auth) = self.auth.clone() else {
            let status = RealtimeStatus::disconnected(Some(hub_url));
            self.update_status(status.clone()).await;
            return Ok(status);
        };

        if auth.valid_access_token().await.is_err() {
            let status = RealtimeStatus::disconnected(Some(hub_url));
            self.update_status(status.clone()).await;
            return Ok(status);
        }

        self.update_status(RealtimeStatus {
            state: RealtimeConnectionState::Connecting,
            hub_url: Some(hub_url.clone()),
            installation_ids: Vec::new(),
            last_error: None,
        })
        .await;

        let session = match self.client.ensure_session(&hub_url, &auth).await {
            Ok(session) => session,
            Err(error) => {
                let err_status = RealtimeStatus {
                    state: RealtimeConnectionState::Error,
                    hub_url: Some(hub_url),
                    installation_ids: Vec::new(),
                    last_error: Some(error.message.clone()),
                };
                self.update_status(err_status.clone()).await;
                return Ok(err_status);
            }
        };

        let installation_ids = session.installation_ids.clone();
        let cancellation = CancellationToken::new();
        let mut tasks = Vec::with_capacity(installation_ids.len());
        for installation_id in &installation_ids {
            let token = cancellation.child_token();
            let client = self.client.clone();
            let auth_clone = auth.clone();
            let sink_clone = self.sink.clone();
            let hub_clone = hub_url.clone();
            let id = *installation_id;
            tasks.push(tokio::spawn(async move {
                run_ws_loop(token, client, auth_clone, sink_clone, hub_clone, id).await;
            }));
        }

        *self.watch.lock().await = Some(WatchHandle {
            cancellation,
            tasks,
        });

        let connected = RealtimeStatus {
            state: RealtimeConnectionState::Connected,
            hub_url: Some(hub_url),
            installation_ids,
            last_error: None,
        };
        self.update_status(connected.clone()).await;
        Ok(connected)
    }

    pub async fn list_shared_workspaces(&self) -> Result<Vec<SharedWorkspaceRecord>, AppError> {
        let (hub_url, auth) = self.require_configured_and_authed()?;
        let items = self.client.list_workspaces(&hub_url, &auth).await?;
        let mut cache = self.workspace_installations.lock().await;
        for item in &items {
            cache.insert(item.workspace_id.clone(), item.installation_id);
        }
        Ok(items)
    }

    pub async fn publish_shared_workspace(
        &self,
        input: PublishSharedWorkspaceInput,
    ) -> Result<SharedWorkspaceRecord, AppError> {
        let (hub_url, auth) = self.require_configured_and_authed()?;
        let repo_hint = input
            .docs_repository_full_name
            .as_deref()
            .or(Some(input.base_repository_full_name.as_str()));
        let installation_id = self
            .resolve_installation_for_repo(&hub_url, &auth, Some(&input.workspace_id), repo_hint)
            .await?;
        let record = self
            .client
            .publish_workspace(&hub_url, &auth, installation_id, &input)
            .await?;
        self.workspace_installations
            .lock()
            .await
            .insert(record.workspace_id.clone(), record.installation_id);
        Ok(record)
    }

    pub async fn delete_shared_workspace(&self, workspace_id: &str) -> Result<(), AppError> {
        let (hub_url, auth) = self.require_configured_and_authed()?;
        self.client
            .delete_workspace(&hub_url, &auth, workspace_id)
            .await?;
        self.workspace_installations
            .lock()
            .await
            .remove(workspace_id);
        Ok(())
    }

    pub async fn list_notifications(
        &self,
        since: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Vec<PrNotificationEvent>, AppError> {
        let (hub_url, auth) = self.require_configured_and_authed()?;
        self.client
            .list_notifications(&hub_url, &auth, since, limit)
            .await
    }

    pub async fn list_chat_messages(
        &self,
        workspace_id: &str,
        before: Option<&str>,
        limit: Option<u32>,
    ) -> Result<ChatHistoryPage, AppError> {
        let (hub_url, auth) = self.require_configured_and_authed()?;
        let installation_id = self
            .resolve_installation_for_workspace(&hub_url, &auth, workspace_id)
            .await?;
        self.client
            .list_chat_messages(
                &hub_url,
                &auth,
                workspace_id,
                installation_id,
                before,
                limit,
            )
            .await
    }

    pub async fn send_chat_message(
        &self,
        workspace_id: &str,
        body: &str,
    ) -> Result<ChatMessageRecord, AppError> {
        let (hub_url, auth) = self.require_configured_and_authed()?;
        let installation_id = self
            .resolve_installation_for_workspace(&hub_url, &auth, workspace_id)
            .await?;
        self.client
            .send_chat_message(&hub_url, &auth, workspace_id, installation_id, body)
            .await
    }

    pub async fn mark_chat_read(
        &self,
        workspace_id: &str,
        last_read_message_id: &str,
        last_read_at: Option<&str>,
    ) -> Result<(), AppError> {
        let (hub_url, auth) = self.require_configured_and_authed()?;
        let installation_id = self
            .resolve_installation_for_workspace(&hub_url, &auth, workspace_id)
            .await?;
        self.client
            .mark_chat_read(
                &hub_url,
                &auth,
                workspace_id,
                installation_id,
                last_read_message_id,
                last_read_at,
            )
            .await
    }

    pub async fn list_unread_counts(&self) -> Result<HashMap<String, u64>, AppError> {
        let (hub_url, auth) = self.require_configured_and_authed()?;
        self.client.list_unread_counts(&hub_url, &auth).await
    }

    async fn resolve_installation_for_workspace(
        &self,
        hub_url: &str,
        auth: &AuthService,
        workspace_id: &str,
    ) -> Result<u64, AppError> {
        let repo_hint = self.find_local_repo_hint(workspace_id);
        self.resolve_installation_for_repo(hub_url, auth, Some(workspace_id), repo_hint.as_deref())
            .await
    }

    async fn resolve_installation_for_repo(
        &self,
        hub_url: &str,
        auth: &AuthService,
        workspace_id: Option<&str>,
        repo_full_name: Option<&str>,
    ) -> Result<u64, AppError> {
        if let Some(ws_id) = workspace_id {
            if let Some(id) = self
                .workspace_installations
                .lock()
                .await
                .get(ws_id)
                .copied()
            {
                return Ok(id);
            }
        }
        if let (Some(github), Some(repo)) = (self.github.as_ref(), repo_full_name) {
            if let Some(id) = github.find_installation_for_repository(repo).await? {
                if let Some(ws_id) = workspace_id {
                    self.workspace_installations
                        .lock()
                        .await
                        .insert(ws_id.to_owned(), id);
                }
                return Ok(id);
            }
        }
        let session = self.client.ensure_session(hub_url, auth).await?;
        if let Some(&single_id) = (session.installation_ids.len() == 1)
            .then(|| session.installation_ids.first())
            .flatten()
        {
            if let Some(ws_id) = workspace_id {
                self.workspace_installations
                    .lock()
                    .await
                    .insert(ws_id.to_owned(), single_id);
            }
            return Ok(single_id);
        }
        Err(AppError::new(
            ErrorCode::GithubPermissionDenied,
            "워크스페이스가 연결된 GitHub App 설치 정보를 찾을 수 없습니다.",
        )
        .with_recovery(RecoveryAction::ReinstallGithubApp))
    }

    fn find_local_repo_hint(&self, workspace_id: &str) -> Option<String> {
        if let Ok(uuid) = uuid::Uuid::parse_str(workspace_id) {
            if let Ok(snapshot) = self.local_settings.workspace_registry().snapshot() {
                if let Some(reg) = snapshot
                    .registrations
                    .into_iter()
                    .find(|entry| entry.workspace_id == uuid)
                {
                    return Some(reg.source.full_name);
                }
            }
        }
        if let Ok(workspaces) = self.local_settings.load_hub_workspaces() {
            if let Some(ws) = workspaces
                .into_iter()
                .find(|entry| entry.id == workspace_id)
            {
                if let Some(docs_repo) = ws.docs_repository {
                    return Some(docs_repo.full_name);
                }
            }
        }
        None
    }

    fn require_configured_and_authed(&self) -> Result<(String, Arc<AuthService>), AppError> {
        let hub_url = self.local_settings.get_realtime_hub_url()?.ok_or_else(|| {
            AppError::new(
                ErrorCode::LocalSettingsUnavailable,
                "Cloudflare 실시간 허브 URL이 설정되지 않았습니다.",
            )
        })?;
        let auth = self.auth.clone().ok_or_else(|| {
            AppError::new(
                ErrorCode::ReauthenticationRequired,
                "GitHub 로그인이 필요합니다.",
            )
            .with_recovery(RecoveryAction::RestartLogin)
        })?;
        Ok((hub_url, auth))
    }

    async fn stop_watchers(&self) {
        let handle = self.watch.lock().await.take();
        if let Some(handle) = handle {
            handle.cancellation.cancel();
            for task in handle.tasks {
                task.abort();
            }
        }
    }

    async fn update_status(&self, next: RealtimeStatus) {
        *self.status.lock().await = next.clone();
        self.sink.emit_status(&next);
    }
}

async fn run_ws_loop(
    cancellation: CancellationToken,
    client: Arc<CloudflareRealtimeClient>,
    auth: Arc<AuthService>,
    sink: Arc<dyn RealtimeEventSink>,
    hub_url: String,
    installation_id: u64,
) {
    let mut backoff_secs = 2_u64;
    loop {
        if cancellation.is_cancelled() {
            break;
        }
        let Ok(session) = client.ensure_session(&hub_url, &auth).await else {
            tokio::select! {
                _ = cancellation.cancelled() => break,
                _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
            }
            backoff_secs = (backoff_secs * 2).min(60);
            continue;
        };
        let Ok(request) = build_ws_request(&hub_url, installation_id, &session.session_token)
        else {
            break;
        };

        match connect_async(request).await {
            Ok((ws_stream, _)) => {
                backoff_secs = 2;
                let (mut write, mut read) = ws_stream.split();
                let mut ping_interval = tokio::time::interval(Duration::from_secs(30));
                ping_interval.tick().await;
                loop {
                    tokio::select! {
                        _ = cancellation.cancelled() => {
                            let _ = write.close().await;
                            return;
                        }
                        _ = ping_interval.tick() => {
                            let ping_payload = r#"{"type":"ping"}"#;
                            if write.send(Message::Text(ping_payload.into())).await.is_err() {
                                break;
                            }
                        }
                        msg = read.next() => {
                            match msg {
                                Some(Ok(Message::Text(text))) => {
                                    if let Ok(frame) = serde_json::from_str::<RealtimeServerFrame>(&text) {
                                        match frame {
                                            RealtimeServerFrame::PrNotification { notification } => {
                                                sink.emit_pr_notification(&notification);
                                            }
                                            RealtimeServerFrame::ChatMessage { message } => {
                                                sink.emit_chat_message(&message);
                                            }
                                            RealtimeServerFrame::Connected { .. }
                                            | RealtimeServerFrame::Pong { .. } => {}
                                        }
                                    }
                                }
                                Some(Ok(Message::Ping(data))) => {
                                    if write.send(Message::Pong(data)).await.is_err() {
                                        break;
                                    }
                                }
                                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => {
                                    break;
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
            Err(_) => {
                tokio::select! {
                    _ = cancellation.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
                }
                backoff_secs = (backoff_secs * 2).min(60);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::Mutex;

    use super::*;

    #[derive(Default)]
    struct MemoryStore {
        entries: Mutex<HashMap<String, String>>,
    }

    impl crate::settings::service::LocalSettingsStore for MemoryStore {
        fn read(&self, key: &str) -> Result<Option<String>, AppError> {
            Ok(self.entries.lock().unwrap().get(key).cloned())
        }

        fn write(&self, key: &str, value: &str) -> Result<(), AppError> {
            self.entries
                .lock()
                .unwrap()
                .insert(key.to_owned(), value.to_owned());
            Ok(())
        }

        fn remove(&self, key: &str) -> Result<(), AppError> {
            self.entries.lock().unwrap().remove(key);
            Ok(())
        }
    }

    #[tokio::test]
    async fn reports_default_official_url_then_unconfigured_when_cleared_without_auth() {
        let settings = LocalSettingsService::new(MemoryStore::default());
        let service = RealtimeHubService::without_auth(settings);

        let initial = service.status().await;
        assert_eq!(initial.state, RealtimeConnectionState::Disconnected);
        assert_eq!(
            initial.hub_url.as_deref(),
            Some(crate::settings::service::OFFICIAL_REALTIME_HUB_URL)
        );

        let saved = service
            .set_hub_url(Some("https://okhub-hub.example.workers.dev/"))
            .await
            .unwrap();
        assert_eq!(saved.state, RealtimeConnectionState::Disconnected);
        assert_eq!(
            saved.hub_url.as_deref(),
            Some("https://okhub-hub.example.workers.dev")
        );

        let cleared = service.set_hub_url(None).await.unwrap();
        assert_eq!(cleared.state, RealtimeConnectionState::Unconfigured);
        assert!(cleared.hub_url.is_none());

        let reloaded = service.status().await;
        assert_eq!(reloaded.state, RealtimeConnectionState::Unconfigured);
        assert!(reloaded.hub_url.is_none());
    }
}

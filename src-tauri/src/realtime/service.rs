use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tauri::{AppHandle, Emitter};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::{mpsc, Mutex};
use tokio::task::JoinHandle;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;

use crate::auth::service::AuthService;
use crate::error::{AppError, ErrorCode, RecoveryAction};
use crate::github::GithubService;
use crate::settings::service::LocalSettingsService;

use super::cache::ChatLocalCache;
use super::client::{
    build_ws_request, ChatAttachmentUpload, CloudflareRealtimeClient, MAX_CHAT_FILE_BYTES,
};
use super::model::{
    ChatAttachmentRecord, ChatHistoryPage, ChatMessageDeletedEvent, ChatMessageRecord,
    ChatParticipantRecord, ChatReactionRecord, ChatReactionsByMessage, ChatSyncResult,
    ChatTypingEvent, PrNotificationEvent, PresenceUser, PublishSharedWorkspaceInput,
    RealtimeConnectionState, RealtimeServerFrame, RealtimeStatus, SharedWorkspaceRecord,
};
use base64::Engine as _;

pub const REALTIME_STATUS_EVENT: &str = "realtime:status";
pub const REALTIME_PR_NOTIFICATION_EVENT: &str = "realtime:pr-notification";
pub const REALTIME_CHAT_MESSAGE_EVENT: &str = "realtime:chat-message";
pub const REALTIME_PRESENCE_EVENT: &str = "realtime:presence";
pub const REALTIME_TYPING_EVENT: &str = "realtime:typing";
pub const REALTIME_CHAT_UPDATED_EVENT: &str = "realtime:chat-updated";
pub const REALTIME_CHAT_DELETED_EVENT: &str = "realtime:chat-deleted";

pub trait RealtimeEventSink: Send + Sync {
    fn emit_status(&self, status: &RealtimeStatus);
    fn emit_pr_notification(&self, notification: &PrNotificationEvent);
    fn emit_chat_message(&self, message: &ChatMessageRecord);
    fn emit_mention_notification(&self, message: &ChatMessageRecord);
    fn emit_presence(&self, users: &[PresenceUser]);
    fn emit_typing(&self, event: &ChatTypingEvent);
    fn emit_chat_updated(&self, message: &ChatMessageRecord);
    fn emit_chat_deleted(&self, event: &ChatMessageDeletedEvent);
}

pub struct NoopRealtimeEventSink;

impl RealtimeEventSink for NoopRealtimeEventSink {
    fn emit_status(&self, _status: &RealtimeStatus) {}
    fn emit_pr_notification(&self, _notification: &PrNotificationEvent) {}
    fn emit_chat_message(&self, _message: &ChatMessageRecord) {}
    fn emit_mention_notification(&self, _message: &ChatMessageRecord) {}
    fn emit_presence(&self, _users: &[PresenceUser]) {}
    fn emit_typing(&self, _event: &ChatTypingEvent) {}
    fn emit_chat_updated(&self, _message: &ChatMessageRecord) {}
    fn emit_chat_deleted(&self, _event: &ChatMessageDeletedEvent) {}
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

    fn emit_mention_notification(&self, message: &ChatMessageRecord) {
        let title = format!("💬 @멘션 · {}", message.author_login);
        let _ = self
            .app
            .notification()
            .builder()
            .title(&title)
            .body(&message.body)
            .show();
    }

    fn emit_presence(&self, users: &[PresenceUser]) {
        let _ = self.app.emit(REALTIME_PRESENCE_EVENT, users);
    }

    fn emit_typing(&self, event: &ChatTypingEvent) {
        let _ = self.app.emit(REALTIME_TYPING_EVENT, event);
    }

    fn emit_chat_updated(&self, message: &ChatMessageRecord) {
        let _ = self.app.emit(REALTIME_CHAT_UPDATED_EVENT, message);
    }

    fn emit_chat_deleted(&self, event: &ChatMessageDeletedEvent) {
        let _ = self.app.emit(REALTIME_CHAT_DELETED_EVENT, event);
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
    cache: Arc<ChatLocalCache>,
    status: Mutex<RealtimeStatus>,
    watch: Mutex<Option<WatchHandle>>,
    workspace_installations: Mutex<HashMap<String, u64>>,
    online_by_installation: Arc<Mutex<HashMap<u64, Vec<PresenceUser>>>>,
    ws_outbound_tx: Arc<Mutex<HashMap<u64, mpsc::UnboundedSender<String>>>>,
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
            cache: Arc::new(ChatLocalCache::new(None)),
            status: Mutex::new(initial_status),
            watch: Mutex::new(None),
            workspace_installations: Mutex::new(HashMap::new()),
            online_by_installation: Arc::new(Mutex::new(HashMap::new())),
            ws_outbound_tx: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn with_cache_dir(mut self, cache_dir: Option<PathBuf>) -> Self {
        self.cache = Arc::new(ChatLocalCache::new(cache_dir));
        self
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
        self.online_by_installation.lock().await.clear();
        self.ws_outbound_tx.lock().await.clear();
        self.sink.emit_presence(&[]);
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
            let cache_clone = self.cache.clone();
            let online_clone = self.online_by_installation.clone();
            let outbound_clone = self.ws_outbound_tx.clone();
            let hub_clone = hub_url.clone();
            let id = *installation_id;
            tasks.push(tokio::spawn(async move {
                run_ws_loop(
                    token,
                    client,
                    auth_clone,
                    sink_clone,
                    cache_clone,
                    online_clone,
                    outbound_clone,
                    hub_clone,
                    id,
                )
                .await;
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

    pub async fn list_cached_chat_messages(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<ChatMessageRecord>, AppError> {
        self.cache.load_messages(workspace_id).await
    }

    pub async fn sync_chat_messages(&self, workspace_id: &str) -> Result<ChatSyncResult, AppError> {
        let local_messages = self.cache.load_messages(workspace_id).await?;
        let (hub_url, auth) = match self.require_configured_and_authed() {
            Ok(pair) => pair,
            Err(error) => {
                if !local_messages.is_empty() {
                    return Ok(ChatSyncResult {
                        messages: local_messages,
                        appended_count: 0,
                        from_cache: true,
                    });
                }
                return Err(error);
            }
        };

        let installation_id = self
            .resolve_installation_for_workspace(&hub_url, &auth, workspace_id)
            .await?;
        let after_cursor = self.cache.last_cursor(workspace_id).await?;
        let page = match self
            .client
            .list_chat_messages(
                &hub_url,
                &auth,
                workspace_id,
                installation_id,
                None,
                after_cursor.as_deref(),
                Some(100),
            )
            .await
        {
            Ok(page) => page,
            Err(error) => {
                if !local_messages.is_empty() {
                    return Ok(ChatSyncResult {
                        messages: local_messages,
                        appended_count: 0,
                        from_cache: true,
                    });
                }
                return Err(error);
            }
        };

        let (merged, appended_count) = self
            .cache
            .merge_messages(workspace_id, page.messages)
            .await?;
        Ok(ChatSyncResult {
            messages: merged,
            appended_count,
            from_cache: after_cursor.is_some(),
        })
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
        let page = self
            .client
            .list_chat_messages(
                &hub_url,
                &auth,
                workspace_id,
                installation_id,
                before,
                None,
                limit,
            )
            .await?;
        if before.is_none() && !page.messages.is_empty() {
            let _ = self
                .cache
                .merge_messages(workspace_id, page.messages.clone())
                .await;
        }
        Ok(page)
    }

    pub async fn send_chat_message(
        &self,
        workspace_id: &str,
        body: &str,
        attachments: Vec<ChatAttachmentRecord>,
    ) -> Result<ChatMessageRecord, AppError> {
        let (hub_url, auth) = self.require_configured_and_authed()?;
        let installation_id = self
            .resolve_installation_for_workspace(&hub_url, &auth, workspace_id)
            .await?;
        let created = self
            .client
            .send_chat_message(
                &hub_url,
                &auth,
                workspace_id,
                installation_id,
                body,
                &attachments,
            )
            .await?;
        let _ = self
            .cache
            .upsert_message(workspace_id, created.clone())
            .await;
        Ok(created)
    }

    pub async fn upload_chat_image(
        &self,
        workspace_id: &str,
        bytes_base64: &str,
        width: u32,
        height: u32,
    ) -> Result<ChatAttachmentRecord, AppError> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(bytes_base64.trim())
            .map_err(|_| {
                AppError::new(
                    ErrorCode::WorkspaceInvalid,
                    "올바르지 않은 이미지 인코딩 형식입니다.",
                )
            })?;
        if bytes.is_empty() || bytes.len() > 5 * 1024 * 1024 || !is_webp_magic_bytes(&bytes) {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                "5MB 이하의 유효한 WebP 이미지만 업로드할 수 있습니다.",
            ));
        }

        let (hub_url, auth) = self.require_configured_and_authed()?;
        let installation_id = self
            .resolve_installation_for_workspace(&hub_url, &auth, workspace_id)
            .await?;
        let record = self
            .client
            .upload_chat_attachment(
                &hub_url,
                &auth,
                workspace_id,
                installation_id,
                bytes.clone(),
                ChatAttachmentUpload::Webp { width, height },
            )
            .await?;
        let _ = self
            .cache
            .save_media(workspace_id, &record.id, &bytes)
            .await;
        Ok(record)
    }

    pub async fn upload_chat_file(
        &self,
        workspace_id: &str,
        file_name: &str,
        data_base64: &str,
    ) -> Result<ChatAttachmentRecord, AppError> {
        let file_name = valid_chat_file_name(file_name).ok_or_else(|| {
            AppError::new(
                ErrorCode::WorkspaceInvalid,
                "올바르지 않은 첨부파일 이름입니다.",
            )
        })?;
        let bytes = decode_chat_file(data_base64)?;
        let (hub_url, auth) = self.require_configured_and_authed()?;
        let installation_id = self
            .resolve_installation_for_workspace(&hub_url, &auth, workspace_id)
            .await?;
        self.client
            .upload_chat_attachment(
                &hub_url,
                &auth,
                workspace_id,
                installation_id,
                bytes,
                ChatAttachmentUpload::File { file_name },
            )
            .await
    }

    pub async fn download_chat_file(
        &self,
        workspace_id: &str,
        attachment_id: &str,
    ) -> Result<Vec<u8>, AppError> {
        let (hub_url, auth) = self.require_configured_and_authed()?;
        let installation_id = self
            .resolve_installation_for_workspace(&hub_url, &auth, workspace_id)
            .await?;
        self.client
            .download_chat_attachment(
                &hub_url,
                &auth,
                workspace_id,
                installation_id,
                attachment_id,
            )
            .await
    }

    pub async fn list_chat_reactions(
        &self,
        workspace_id: &str,
        message_ids: &[String],
    ) -> Result<ChatReactionsByMessage, AppError> {
        if message_ids.is_empty() {
            return Ok(HashMap::new());
        }

        let (hub_url, auth) = self.require_configured_and_authed()?;
        let installation_id = self
            .resolve_installation_for_workspace(&hub_url, &auth, workspace_id)
            .await?;
        self.client
            .list_chat_reactions(&hub_url, &auth, workspace_id, installation_id, message_ids)
            .await
    }

    pub async fn set_chat_reaction(
        &self,
        workspace_id: &str,
        message_id: &str,
        emoji: &str,
        active: bool,
    ) -> Result<Vec<ChatReactionRecord>, AppError> {
        let (hub_url, auth) = self.require_configured_and_authed()?;
        let installation_id = self
            .resolve_installation_for_workspace(&hub_url, &auth, workspace_id)
            .await?;
        self.client
            .set_chat_reaction(
                &hub_url,
                &auth,
                workspace_id,
                installation_id,
                message_id,
                emoji,
                active,
            )
            .await
    }

    pub async fn get_chat_image_data_url(
        &self,
        workspace_id: &str,
        attachment_id: &str,
    ) -> Result<String, AppError> {
        if let Some(cached_bytes) = self.cache.load_media(workspace_id, attachment_id).await? {
            if is_webp_magic_bytes(&cached_bytes) {
                let b64 = base64::engine::general_purpose::STANDARD.encode(cached_bytes);
                return Ok(format!("data:image/webp;base64,{b64}"));
            }
        }

        let (hub_url, auth) = self.require_configured_and_authed()?;
        let installation_id = self
            .resolve_installation_for_workspace(&hub_url, &auth, workspace_id)
            .await?;
        let bytes = self
            .client
            .download_chat_attachment(
                &hub_url,
                &auth,
                workspace_id,
                installation_id,
                attachment_id,
            )
            .await?;
        if !is_webp_magic_bytes(&bytes) {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                "유효하지 않은 WebP 이미지 응답입니다.",
            ));
        }
        let _ = self
            .cache
            .save_media(workspace_id, attachment_id, &bytes)
            .await;
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        Ok(format!("data:image/webp;base64,{b64}"))
    }

    pub async fn edit_chat_message(
        &self,
        workspace_id: &str,
        message_id: &str,
        body: &str,
    ) -> Result<ChatMessageRecord, AppError> {
        let (hub_url, auth) = self.require_configured_and_authed()?;
        let updated = self
            .client
            .edit_chat_message(&hub_url, &auth, workspace_id, message_id, body)
            .await?;
        let _ = self
            .cache
            .upsert_message(workspace_id, updated.clone())
            .await;
        Ok(updated)
    }

    pub async fn delete_chat_message(
        &self,
        workspace_id: &str,
        message_id: &str,
    ) -> Result<ChatMessageDeletedEvent, AppError> {
        let (hub_url, auth) = self.require_configured_and_authed()?;
        let deleted = self
            .client
            .delete_chat_message(&hub_url, &auth, workspace_id, message_id)
            .await?;
        let _ = self
            .cache
            .mark_deleted(workspace_id, message_id, &deleted.deleted_at)
            .await;
        Ok(deleted)
    }

    pub async fn send_typing_indicator(
        &self,
        workspace_id: &str,
        is_typing: bool,
    ) -> Result<(), AppError> {
        let resolved_id = {
            let cached_id = self
                .workspace_installations
                .lock()
                .await
                .get(workspace_id)
                .copied();
            if cached_id.is_some() {
                cached_id
            } else if let Ok((hub_url, auth)) = self.require_configured_and_authed() {
                self.resolve_installation_for_workspace(&hub_url, &auth, workspace_id)
                    .await
                    .ok()
            } else {
                None
            }
        };
        let Some(installation_id) = resolved_id else {
            return Ok(());
        };
        let payload = serde_json::json!({
            "type": "typing",
            "workspaceId": workspace_id,
            "isTyping": is_typing,
        })
        .to_string();
        if let Some(tx) = self.ws_outbound_tx.lock().await.get(&installation_id) {
            let _ = tx.send(payload);
        }
        Ok(())
    }

    pub async fn list_presence(&self) -> Result<Vec<PresenceUser>, AppError> {
        let (hub_url, auth) = match self.require_configured_and_authed() {
            Ok(pair) => pair,
            Err(_) => {
                let guard = self.online_by_installation.lock().await;
                return Ok(aggregate_presence(&guard));
            }
        };
        match self.client.list_presence(&hub_url, &auth).await {
            Ok(users) => Ok(users),
            Err(_) => {
                let guard = self.online_by_installation.lock().await;
                Ok(aggregate_presence(&guard))
            }
        }
    }

    pub async fn list_chat_participants(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<ChatParticipantRecord>, AppError> {
        let (hub_url, auth) = self.require_configured_and_authed()?;
        let installation_id = self
            .resolve_installation_for_workspace(&hub_url, &auth, workspace_id)
            .await?;
        self.client
            .list_chat_participants(&hub_url, &auth, workspace_id, installation_id)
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
        self.ws_outbound_tx.lock().await.clear();
        let mut online = self.online_by_installation.lock().await;
        if !online.is_empty() {
            online.clear();
            drop(online);
            self.sink.emit_presence(&[]);
        }
    }

    async fn update_status(&self, next: RealtimeStatus) {
        *self.status.lock().await = next.clone();
        self.sink.emit_status(&next);
    }
}

fn aggregate_presence(by_installation: &HashMap<u64, Vec<PresenceUser>>) -> Vec<PresenceUser> {
    let mut merged = HashMap::<u64, PresenceUser>::new();
    for users in by_installation.values() {
        for user in users {
            merged.entry(user.user_id).or_insert_with(|| user.clone());
        }
    }
    let mut list: Vec<PresenceUser> = merged.into_values().collect();
    list.sort_by(|a, b| a.login.cmp(&b.login));
    list
}

fn is_webp_magic_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP"
}

pub(crate) fn valid_chat_file_name(name: &str) -> Option<&str> {
    if name.chars().any(|c| {
        c.is_control()
            || matches!(c, '/' | '\\' | '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    }) {
        return None;
    }
    let name = name.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let valid = !matches!(name, "" | "." | "..") && name.len() <= 180;
    valid.then_some(name)
}

fn decode_chat_file(input: &str) -> Result<Vec<u8>, AppError> {
    let too_large_or_empty = || {
        AppError::new(
            ErrorCode::WorkspaceInvalid,
            "내용이 있고 10 MiB 이하인 파일만 첨부할 수 있습니다.",
        )
    };
    if input.is_empty() || input.len() > MAX_CHAT_FILE_BYTES.div_ceil(3) * 4 {
        return Err(too_large_or_empty());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(input)
        .map_err(|_| {
            AppError::new(
                ErrorCode::WorkspaceInvalid,
                "올바르지 않은 파일 인코딩 형식입니다.",
            )
        })?;
    if bytes.is_empty() || bytes.len() > MAX_CHAT_FILE_BYTES {
        return Err(too_large_or_empty());
    }
    Ok(bytes)
}

fn should_notify_mention(current_user_login: Option<&str>, message: &ChatMessageRecord) -> bool {
    let Some(login) = current_user_login.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    if message.deleted_at.is_some() || message.author_login.eq_ignore_ascii_case(login) {
        return false;
    }
    message
        .mentions
        .iter()
        .any(|mention| mention.eq_ignore_ascii_case(login))
}

#[allow(clippy::too_many_arguments)]
async fn run_ws_loop(
    cancellation: CancellationToken,
    client: Arc<CloudflareRealtimeClient>,
    auth: Arc<AuthService>,
    sink: Arc<dyn RealtimeEventSink>,
    cache: Arc<ChatLocalCache>,
    online_by_installation: Arc<Mutex<HashMap<u64, Vec<PresenceUser>>>>,
    ws_outbound_tx: Arc<Mutex<HashMap<u64, mpsc::UnboundedSender<String>>>>,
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
        let current_user_login = session.current_user_login.clone();

        match connect_async(request).await {
            Ok((ws_stream, _)) => {
                backoff_secs = 2;
                let (mut write, mut read) = ws_stream.split();
                let (outbound_tx, mut outbound_rx) = mpsc::unbounded_channel::<String>();
                ws_outbound_tx
                    .lock()
                    .await
                    .insert(installation_id, outbound_tx);

                let mut ping_interval = tokio::time::interval(Duration::from_secs(45));
                ping_interval.tick().await;
                loop {
                    tokio::select! {
                        _ = cancellation.cancelled() => {
                            let _ = write.close().await;
                            ws_outbound_tx.lock().await.remove(&installation_id);
                            let remaining = {
                                let mut online = online_by_installation.lock().await;
                                online.remove(&installation_id);
                                aggregate_presence(&online)
                            };
                            sink.emit_presence(&remaining);
                            return;
                        }
                        _ = ping_interval.tick() => {
                            if write.send(Message::Text("ping".into())).await.is_err() {
                                break;
                            }
                        }
                        outbound = outbound_rx.recv() => {
                            if let Some(payload) = outbound {
                                if write.send(Message::Text(payload.into())).await.is_err() {
                                    break;
                                }
                            }
                        }
                        msg = read.next() => {
                            match msg {
                                Some(Ok(Message::Text(text))) => {
                                    if text.as_str() == "pong" {
                                        continue;
                                    }
                                    if let Ok(frame) = serde_json::from_str::<RealtimeServerFrame>(&text) {
                                        match frame {
                                            RealtimeServerFrame::PrNotification { notification } => {
                                                sink.emit_pr_notification(&notification);
                                            }
                                            RealtimeServerFrame::ChatMessage { message } => {
                                                let _ = cache.upsert_message(&message.workspace_id, message.clone()).await;
                                                sink.emit_chat_message(&message);
                                                if should_notify_mention(current_user_login.as_deref(), &message) {
                                                    sink.emit_mention_notification(&message);
                                                }
                                            }
                                            RealtimeServerFrame::ChatMessageUpdated { message } => {
                                                let _ = cache.upsert_message(&message.workspace_id, message.clone()).await;
                                                sink.emit_chat_updated(&message);
                                            }
                                            RealtimeServerFrame::ChatMessageDeleted {
                                                message_id,
                                                workspace_id,
                                                deleted_at,
                                            } => {
                                                let _ = cache.mark_deleted(&workspace_id, &message_id, &deleted_at).await;
                                                sink.emit_chat_deleted(&ChatMessageDeletedEvent {
                                                    id: message_id,
                                                    workspace_id,
                                                    deleted_at,
                                                });
                                            }
                                            RealtimeServerFrame::Presence {
                                                installation_id: frame_inst_id,
                                                online_users,
                                            } => {
                                                let target_inst = if frame_inst_id == 0 {
                                                    installation_id
                                                } else {
                                                    frame_inst_id
                                                };
                                                let aggregated = {
                                                    let mut online = online_by_installation.lock().await;
                                                    online.insert(target_inst, online_users);
                                                    aggregate_presence(&online)
                                                };
                                                sink.emit_presence(&aggregated);
                                            }
                                            RealtimeServerFrame::Typing {
                                                workspace_id,
                                                user_id,
                                                login,
                                                is_typing,
                                            } => {
                                                let is_self = current_user_login
                                                    .as_deref()
                                                    .is_some_and(|me| me.eq_ignore_ascii_case(&login));
                                                if !is_self {
                                                    sink.emit_typing(&ChatTypingEvent {
                                                        workspace_id,
                                                        user_id,
                                                        login,
                                                        is_typing,
                                                    });
                                                }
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
                ws_outbound_tx.lock().await.remove(&installation_id);
                let remaining = {
                    let mut online = online_by_installation.lock().await;
                    online.remove(&installation_id);
                    aggregate_presence(&online)
                };
                sink.emit_presence(&remaining);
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

    #[test]
    fn chat_file_name_must_be_a_short_non_deceptive_basename() {
        assert_eq!(
            valid_chat_file_name(" 회의록 + Q&A.pdf "),
            Some("회의록 + Q&A.pdf")
        );
        assert_eq!(valid_chat_file_name("\u{feff}ca.txt"), Some("ca.txt"));
        for name in [
            "",
            ".",
            "..",
            "/tmp/report.pdf",
            "..\\report.pdf",
            "a\u{202e}.pdf",
            "x\0.pdf",
            "report.pdf\t",
        ] {
            assert_eq!(valid_chat_file_name(name), None, "accepted {name:?}");
        }
        assert!(valid_chat_file_name(&"가".repeat(60)).is_some());
        assert!(valid_chat_file_name(&"가".repeat(61)).is_none());
    }

    #[test]
    fn chat_file_decoder_enforces_decoded_not_encoded_size() {
        let engine = base64::engine::general_purpose::STANDARD;
        let allowance = 10 * 1024 * 1024;
        assert_eq!(
            decode_chat_file(&engine.encode(vec![0; allowance]))
                .unwrap()
                .len(),
            allowance
        );
        assert!(decode_chat_file(&engine.encode(vec![0; allowance + 1])).is_err());
        assert!(decode_chat_file("").is_err());
        assert!(decode_chat_file("not base64").is_err());
    }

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
            Some(crate::settings::service::default_realtime_hub_url())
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

    #[test]
    fn mention_notification_checks_recipient_and_excludes_self_and_deleted() {
        let msg = ChatMessageRecord {
            id: "m1".to_owned(),
            workspace_id: "ws-1".to_owned(),
            installation_id: 1,
            author_id: 10,
            author_login: "hyeeun".to_owned(),
            author_avatar_url: String::new(),
            body: "리뷰 부탁 @Donggeun".to_owned(),
            created_at: "2026-12-01T00:00:00Z".to_owned(),
            edited_at: None,
            deleted_at: None,
            mentions: vec!["donggeun".to_owned()],
            attachments: Vec::new(),
        };
        assert!(should_notify_mention(Some("donggeun"), &msg));
        assert!(should_notify_mention(Some("Donggeun"), &msg));
        assert!(!should_notify_mention(Some("hyeeun"), &msg));
        assert!(!should_notify_mention(Some("other"), &msg));

        let mut deleted = msg.clone();
        deleted.deleted_at = Some("2026-12-01T00:01:00Z".to_owned());
        assert!(!should_notify_mention(Some("donggeun"), &deleted));
    }
}

use std::collections::HashMap;
use std::time::{Duration, Instant};

use reqwest::StatusCode;
use serde::Serialize;
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{HeaderValue, AUTHORIZATION};
use tokio_tungstenite::tungstenite::http::Request;

use crate::auth::service::AuthService;
use crate::error::{AppError, ErrorCode, RecoveryAction};

use super::model::{
    AuthExchangeResponse, ChatAttachmentRecord, ChatAttachmentUploadResponse, ChatDeleteResponse,
    ChatHistoryPage, ChatMessageDeletedEvent, ChatMessageRecord, ChatParticipantRecord,
    ChatPostResponse, ChatReactionRecord, ChatReactionUpdateResponse, ChatReactionsByMessage,
    ChatReactionsResponse, NotificationsResponse, ParticipantsResponse, PrNotificationEvent,
    PresenceResponse, PresenceUser, PublishSharedWorkspaceInput, SharedWorkspaceRecord,
    UnreadCountsResponse, WorkspacePutResponse, WorkspacesResponse,
};

pub(super) const MAX_CHAT_FILE_BYTES: usize = 10 * 1024 * 1024;

pub(super) enum ChatAttachmentUpload<'a> {
    Webp { width: u32, height: u32 },
    File { file_name: &'a str },
}

impl ChatAttachmentUpload<'_> {
    fn url_and_mime_type(
        self,
        hub_url: &str,
        workspace_id: &str,
        installation_id: u64,
    ) -> Result<(url::Url, &'static str), AppError> {
        let mut url = url::Url::parse(&chat_endpoint(hub_url, workspace_id, "attachments"))
            .map_err(|_| realtime_unavailable_error("잘못된 실시간 허브 URL입니다."))?;
        let mime_type = {
            let mut params = url.query_pairs_mut();
            params.append_pair("installationId", &installation_id.to_string());
            match self {
                Self::Webp { width, height } => {
                    params.append_pair("width", &width.to_string());
                    params.append_pair("height", &height.to_string());
                    "image/webp"
                }
                Self::File { file_name } => {
                    params.append_pair("fileName", file_name);
                    "application/octet-stream"
                }
            }
        };
        Ok((url, mime_type))
    }
}

#[derive(Debug, Clone)]
pub struct CachedRealtimeSession {
    pub hub_url: String,
    pub session_token: String,
    pub installation_ids: Vec<u64>,
    pub current_user_login: Option<String>,
    pub expires_at: Instant,
}

impl CachedRealtimeSession {
    pub fn is_valid_for(&self, hub_url: &str, now: Instant) -> bool {
        self.hub_url == hub_url && now + Duration::from_secs(60) < self.expires_at
    }
}

pub struct CloudflareRealtimeClient {
    http: reqwest::Client,
    session: Mutex<Option<CachedRealtimeSession>>,
}

impl Default for CloudflareRealtimeClient {
    fn default() -> Self {
        Self::new()
    }
}

impl CloudflareRealtimeClient {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            http,
            session: Mutex::new(None),
        }
    }

    pub async fn clear_session(&self) {
        *self.session.lock().await = None;
    }

    pub async fn ensure_session(
        &self,
        hub_url: &str,
        auth: &AuthService,
    ) -> Result<CachedRealtimeSession, AppError> {
        let now = Instant::now();
        {
            let guard = self.session.lock().await;
            if let Some(existing) = guard.as_ref() {
                if existing.is_valid_for(hub_url, now) {
                    return Ok(existing.clone());
                }
            }
        }

        let github_token = auth.valid_access_token().await?;
        let url = format!("{}/api/auth/exchange", hub_url.trim_end_matches('/'));
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct ExchangeBody<'a> {
            github_access_token: &'a str,
        }

        let response = self
            .http
            .post(&url)
            .json(&ExchangeBody {
                github_access_token: github_token.expose_secret(),
            })
            .send()
            .await
            .map_err(|e| realtime_network_error(&e.to_string()))?;

        let status = response.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(AppError::new(
                ErrorCode::ReauthenticationRequired,
                "GitHub 인증을 다시 확인해 주세요.",
            )
            .with_recovery(RecoveryAction::RestartLogin));
        }
        if !status.is_success() {
            return Err(realtime_unavailable_error(format!(
                "실시간 허브 인증 교환에 실패했습니다 (HTTP {}).",
                status.as_u16()
            )));
        }

        let payload: AuthExchangeResponse = response.json().await.map_err(|_| {
            realtime_unavailable_error("실시간 허브 인증 응답을 해석할 수 없습니다.")
        })?;

        let ttl = compute_session_ttl(&payload.expires_at);
        let cached = CachedRealtimeSession {
            hub_url: hub_url.to_owned(),
            session_token: payload.session_token,
            installation_ids: payload.installation_ids,
            current_user_login: payload.user.map(|u| u.login),
            expires_at: Instant::now() + ttl,
        };
        *self.session.lock().await = Some(cached.clone());
        Ok(cached)
    }

    pub async fn list_workspaces(
        &self,
        hub_url: &str,
        auth: &AuthService,
    ) -> Result<Vec<SharedWorkspaceRecord>, AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let url = format!("{}/api/workspaces", hub_url.trim_end_matches('/'));
        let res = self
            .send_authed_get(&url, &session.session_token, hub_url, auth)
            .await?;
        let payload: WorkspacesResponse = parse_json_response(res).await?;
        Ok(payload.workspaces)
    }

    pub async fn publish_workspace(
        &self,
        hub_url: &str,
        auth: &AuthService,
        installation_id: u64,
        input: &PublishSharedWorkspaceInput,
    ) -> Result<SharedWorkspaceRecord, AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let url = format!(
            "{}/api/workspaces/{}",
            hub_url.trim_end_matches('/'),
            urlencoding_component(&input.workspace_id)
        );
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct PutBody<'a> {
            installation_id: u64,
            base_repository_id: &'a str,
            base_repository_full_name: &'a str,
            name: &'a str,
            docs_repository_id: Option<&'a str>,
            docs_repository_full_name: Option<&'a str>,
            project_id: Option<&'a str>,
            project_owner: Option<&'a str>,
            project_number: Option<u64>,
            project_title: Option<&'a str>,
            project_scope: Option<&'a str>,
        }
        let body = PutBody {
            installation_id,
            base_repository_id: &input.base_repository_id,
            base_repository_full_name: &input.base_repository_full_name,
            name: &input.name,
            docs_repository_id: input.docs_repository_id.as_deref(),
            docs_repository_full_name: input.docs_repository_full_name.as_deref(),
            project_id: input.project_id.as_deref(),
            project_owner: input.project_owner.as_deref(),
            project_number: input.project_number,
            project_title: input.project_title.as_deref(),
            project_scope: input.project_scope.as_deref(),
        };
        let res = self
            .send_authed_json(
                reqwest::Method::PUT,
                &url,
                &session.session_token,
                hub_url,
                auth,
                Some(&body),
            )
            .await?;
        let payload: WorkspacePutResponse = parse_json_response(res).await?;
        Ok(payload.workspace)
    }

    pub async fn delete_workspace(
        &self,
        hub_url: &str,
        auth: &AuthService,
        workspace_id: &str,
    ) -> Result<(), AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let url = format!(
            "{}/api/workspaces/{}",
            hub_url.trim_end_matches('/'),
            urlencoding_component(workspace_id)
        );
        let res = self
            .send_authed_json::<()>(
                reqwest::Method::DELETE,
                &url,
                &session.session_token,
                hub_url,
                auth,
                None,
            )
            .await?;
        let _: serde_json::Value = parse_json_response(res).await?;
        Ok(())
    }

    pub async fn list_notifications(
        &self,
        hub_url: &str,
        auth: &AuthService,
        since: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Vec<PrNotificationEvent>, AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let mut parsed = url::Url::parse(&format!(
            "{}/api/notifications",
            hub_url.trim_end_matches('/')
        ))
        .map_err(|_| realtime_unavailable_error("잘못된 실시간 허브 URL입니다."))?;
        {
            let mut qp = parsed.query_pairs_mut();
            if let Some(since) = since.map(str::trim).filter(|s| !s.is_empty()) {
                qp.append_pair("since", since);
            }
            if let Some(limit) = limit {
                qp.append_pair("limit", &limit.to_string());
            }
        }
        let res = self
            .send_authed_get(parsed.as_str(), &session.session_token, hub_url, auth)
            .await?;
        let payload: NotificationsResponse = parse_json_response(res).await?;
        Ok(payload.notifications)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn list_chat_messages(
        &self,
        hub_url: &str,
        auth: &AuthService,
        workspace_id: &str,
        installation_id: u64,
        before: Option<&str>,
        after: Option<&str>,
        limit: Option<u32>,
    ) -> Result<ChatHistoryPage, AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let mut parsed = url::Url::parse(&format!(
            "{}/api/workspaces/{}/chat",
            hub_url.trim_end_matches('/'),
            urlencoding_component(workspace_id)
        ))
        .map_err(|_| realtime_unavailable_error("잘못된 실시간 허브 URL입니다."))?;
        {
            let mut qp = parsed.query_pairs_mut();
            qp.append_pair("installationId", &installation_id.to_string());
            if let Some(before) = before.map(str::trim).filter(|s| !s.is_empty()) {
                qp.append_pair("before", before);
            }
            if let Some(after) = after.map(str::trim).filter(|s| !s.is_empty()) {
                qp.append_pair("after", after);
            }
            if let Some(limit) = limit {
                qp.append_pair("limit", &limit.to_string());
            }
        }
        let res = self
            .send_authed_get(parsed.as_str(), &session.session_token, hub_url, auth)
            .await?;
        parse_json_response(res).await
    }

    pub async fn edit_chat_message(
        &self,
        hub_url: &str,
        auth: &AuthService,
        workspace_id: &str,
        message_id: &str,
        body: &str,
    ) -> Result<ChatMessageRecord, AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let url = format!(
            "{}/api/workspaces/{}/chat/{}",
            hub_url.trim_end_matches('/'),
            urlencoding_component(workspace_id),
            urlencoding_component(message_id)
        );
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct PatchChat<'a> {
            body: &'a str,
        }
        let payload_body = PatchChat { body };
        let res = self
            .send_authed_json(
                reqwest::Method::PATCH,
                &url,
                &session.session_token,
                hub_url,
                auth,
                Some(&payload_body),
            )
            .await?;
        let payload: ChatPostResponse = parse_json_response(res).await?;
        Ok(payload.message)
    }

    pub async fn delete_chat_message(
        &self,
        hub_url: &str,
        auth: &AuthService,
        workspace_id: &str,
        message_id: &str,
    ) -> Result<ChatMessageDeletedEvent, AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let url = format!(
            "{}/api/workspaces/{}/chat/{}",
            hub_url.trim_end_matches('/'),
            urlencoding_component(workspace_id),
            urlencoding_component(message_id)
        );
        let res = self
            .send_authed_json::<()>(
                reqwest::Method::DELETE,
                &url,
                &session.session_token,
                hub_url,
                auth,
                None,
            )
            .await?;
        let payload: ChatDeleteResponse = parse_json_response(res).await?;
        Ok(ChatMessageDeletedEvent {
            id: payload.message_id,
            workspace_id: payload.workspace_id,
            deleted_at: payload.deleted_at,
        })
    }

    pub async fn list_presence(
        &self,
        hub_url: &str,
        auth: &AuthService,
    ) -> Result<Vec<PresenceUser>, AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let url = format!("{}/api/realtime/presence", hub_url.trim_end_matches('/'));
        let res = self
            .send_authed_get(&url, &session.session_token, hub_url, auth)
            .await?;
        let payload: PresenceResponse = parse_json_response(res).await?;
        Ok(payload.online_users)
    }

    pub async fn list_chat_participants(
        &self,
        hub_url: &str,
        auth: &AuthService,
        workspace_id: &str,
        installation_id: u64,
    ) -> Result<Vec<ChatParticipantRecord>, AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let mut parsed = url::Url::parse(&format!(
            "{}/api/workspaces/{}/chat/participants",
            hub_url.trim_end_matches('/'),
            urlencoding_component(workspace_id)
        ))
        .map_err(|_| realtime_unavailable_error("잘못된 실시간 허브 URL입니다."))?;
        {
            let mut qp = parsed.query_pairs_mut();
            qp.append_pair("installationId", &installation_id.to_string());
        }
        let res = self
            .send_authed_get(parsed.as_str(), &session.session_token, hub_url, auth)
            .await?;
        let payload: ParticipantsResponse = parse_json_response(res).await?;
        Ok(payload.participants)
    }

    pub async fn send_chat_message(
        &self,
        hub_url: &str,
        auth: &AuthService,
        workspace_id: &str,
        installation_id: u64,
        body: &str,
        attachments: &[ChatAttachmentRecord],
    ) -> Result<ChatMessageRecord, AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let url = format!(
            "{}/api/workspaces/{}/chat",
            hub_url.trim_end_matches('/'),
            urlencoding_component(workspace_id)
        );
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct PostChat<'a> {
            installation_id: u64,
            body: &'a str,
            attachments: &'a [ChatAttachmentRecord],
        }
        let payload_body = PostChat {
            installation_id,
            body,
            attachments,
        };
        let res = self
            .send_authed_json(
                reqwest::Method::POST,
                &url,
                &session.session_token,
                hub_url,
                auth,
                Some(&payload_body),
            )
            .await?;
        let payload: ChatPostResponse = parse_json_response(res).await?;
        Ok(payload.message)
    }

    pub(super) async fn upload_chat_attachment(
        &self,
        hub_url: &str,
        auth: &AuthService,
        workspace_id: &str,
        installation_id: u64,
        bytes: Vec<u8>,
        kind: ChatAttachmentUpload<'_>,
    ) -> Result<ChatAttachmentRecord, AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let (url, mime_type) = kind.url_and_mime_type(hub_url, workspace_id, installation_id)?;

        let send_req = |token: &str, body_bytes: Vec<u8>| {
            self.http
                .post(url.as_str())
                .bearer_auth(token)
                .header(reqwest::header::CONTENT_TYPE, mime_type)
                .body(body_bytes)
                .send()
        };

        let mut res = send_req(&session.session_token, bytes.clone())
            .await
            .map_err(|e| realtime_network_error(&e.to_string()))?;
        if res.status() == StatusCode::UNAUTHORIZED {
            self.clear_session().await;
            let refreshed = self.ensure_session(hub_url, auth).await?;
            res = send_req(&refreshed.session_token, bytes)
                .await
                .map_err(|e| realtime_network_error(&e.to_string()))?;
        }
        let payload: ChatAttachmentUploadResponse = parse_json_response(res).await?;
        Ok(payload.attachment)
    }

    pub async fn download_chat_attachment(
        &self,
        hub_url: &str,
        auth: &AuthService,
        workspace_id: &str,
        installation_id: u64,
        attachment_id: &str,
    ) -> Result<Vec<u8>, AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let mut parsed = url::Url::parse(&format!(
            "{}/api/workspaces/{}/chat/attachments/{}",
            hub_url.trim_end_matches('/'),
            urlencoding_component(workspace_id),
            urlencoding_component(attachment_id)
        ))
        .map_err(|_| realtime_unavailable_error("잘못된 실시간 허브 URL입니다."))?;
        {
            let mut qp = parsed.query_pairs_mut();
            qp.append_pair("installationId", &installation_id.to_string());
        }
        let mut res = self
            .send_authed_get(parsed.as_str(), &session.session_token, hub_url, auth)
            .await?;
        if !res.status().is_success() {
            return Err(realtime_unavailable_error(format!(
                "채팅 첨부파일을 불러오지 못했습니다 (HTTP {}).",
                res.status().as_u16()
            )));
        }
        let too_large =
            || realtime_unavailable_error("채팅 첨부파일이 최대 크기(10 MiB)를 초과했습니다.");
        if res
            .content_length()
            .is_some_and(|len| len > MAX_CHAT_FILE_BYTES as u64)
        {
            return Err(too_large());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = res
            .chunk()
            .await
            .map_err(|e| realtime_network_error(&e.to_string()))?
        {
            if chunk.len() > MAX_CHAT_FILE_BYTES - bytes.len() {
                return Err(too_large());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }

    pub async fn list_chat_reactions(
        &self,
        hub_url: &str,
        auth: &AuthService,
        workspace_id: &str,
        installation_id: u64,
        message_ids: &[String],
    ) -> Result<ChatReactionsByMessage, AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let mut url = url::Url::parse(&chat_endpoint(hub_url, workspace_id, "reactions"))
            .map_err(|_| realtime_unavailable_error("잘못된 실시간 허브 URL입니다."))?;
        url.query_pairs_mut()
            .append_pair("installationId", &installation_id.to_string())
            .append_pair("messageIds", &message_ids.join(","));
        let res = self
            .send_authed_get(url.as_str(), &session.session_token, hub_url, auth)
            .await?;
        let payload: ChatReactionsResponse = parse_json_response(res).await?;
        Ok(payload.reactions_by_message)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn set_chat_reaction(
        &self,
        hub_url: &str,
        auth: &AuthService,
        workspace_id: &str,
        installation_id: u64,
        message_id: &str,
        emoji: &str,
        active: bool,
    ) -> Result<Vec<ChatReactionRecord>, AppError> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct SetReaction<'a> {
            installation_id: u64,
            message_id: &'a str,
            emoji: &'a str,
            active: bool,
        }

        let session = self.ensure_session(hub_url, auth).await?;
        let url = chat_endpoint(hub_url, workspace_id, "reactions");
        let body = SetReaction {
            installation_id,
            message_id,
            emoji,
            active,
        };
        let res = self
            .send_authed_json(
                reqwest::Method::POST,
                &url,
                &session.session_token,
                hub_url,
                auth,
                Some(&body),
            )
            .await?;
        let payload: ChatReactionUpdateResponse = parse_json_response(res).await?;
        Ok(payload.reactions)
    }

    pub async fn mark_chat_read(
        &self,
        hub_url: &str,
        auth: &AuthService,
        workspace_id: &str,
        installation_id: u64,
        last_read_message_id: &str,
        last_read_at: Option<&str>,
    ) -> Result<(), AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let url = format!(
            "{}/api/workspaces/{}/chat/read",
            hub_url.trim_end_matches('/'),
            urlencoding_component(workspace_id)
        );
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct ReadBody<'a> {
            installation_id: u64,
            last_read_message_id: &'a str,
            last_read_at: Option<&'a str>,
        }
        let payload_body = ReadBody {
            installation_id,
            last_read_message_id,
            last_read_at,
        };
        let res = self
            .send_authed_json(
                reqwest::Method::PUT,
                &url,
                &session.session_token,
                hub_url,
                auth,
                Some(&payload_body),
            )
            .await?;
        if !res.status().is_success() {
            return Err(realtime_unavailable_error(format!(
                "채팅 읽음 처리에 실패했습니다 (HTTP {}).",
                res.status().as_u16()
            )));
        }
        Ok(())
    }

    pub async fn list_unread_counts(
        &self,
        hub_url: &str,
        auth: &AuthService,
    ) -> Result<HashMap<String, u64>, AppError> {
        let session = self.ensure_session(hub_url, auth).await?;
        let url = format!("{}/api/chat/unread", hub_url.trim_end_matches('/'));
        let res = self
            .send_authed_get(&url, &session.session_token, hub_url, auth)
            .await?;
        let payload: UnreadCountsResponse = parse_json_response(res).await?;
        Ok(payload.unread_counts)
    }

    async fn send_authed_get(
        &self,
        url: &str,
        initial_token: &str,
        hub_url: &str,
        auth: &AuthService,
    ) -> Result<reqwest::Response, AppError> {
        self.send_authed_json::<()>(
            reqwest::Method::GET,
            url,
            initial_token,
            hub_url,
            auth,
            None,
        )
        .await
    }

    async fn send_authed_json<B: Serialize + ?Sized>(
        &self,
        method: reqwest::Method,
        url: &str,
        initial_token: &str,
        hub_url: &str,
        auth: &AuthService,
        body: Option<&B>,
    ) -> Result<reqwest::Response, AppError> {
        let build_req = |token: &str| {
            let req = self.http.request(method.clone(), url).bearer_auth(token);
            if let Some(payload) = body {
                req.json(payload)
            } else {
                req
            }
        };
        let res = build_req(initial_token)
            .send()
            .await
            .map_err(|e| realtime_network_error(&e.to_string()))?;
        if res.status() == StatusCode::UNAUTHORIZED {
            self.clear_session().await;
            let refreshed = self.ensure_session(hub_url, auth).await?;
            return build_req(&refreshed.session_token)
                .send()
                .await
                .map_err(|e| realtime_network_error(&e.to_string()));
        }
        Ok(res)
    }
}

pub fn build_ws_request(
    hub_url: &str,
    installation_id: u64,
    session_token: &str,
) -> Result<Request<()>, AppError> {
    let ws_url = to_websocket_url(hub_url, installation_id)?;
    let mut request = ws_url
        .into_client_request()
        .map_err(|_| realtime_unavailable_error("WebSocket 요청을 생성할 수 없습니다."))?;
    let auth_value = HeaderValue::from_str(&format!("Bearer {session_token}"))
        .map_err(|_| realtime_unavailable_error("잘못된 세션 토큰 형식입니다."))?;
    request.headers_mut().insert(AUTHORIZATION, auth_value);
    Ok(request)
}

pub fn to_websocket_url(hub_url: &str, installation_id: u64) -> Result<String, AppError> {
    let mut parsed = url::Url::parse(hub_url.trim_end_matches('/'))
        .map_err(|_| realtime_unavailable_error("올바르지 않은 실시간 허브 URL입니다."))?;
    match parsed.scheme() {
        "https" => {
            parsed
                .set_scheme("wss")
                .map_err(|_| realtime_unavailable_error("WebSocket URL 변환에 실패했습니다."))?;
        }
        "http" => {
            parsed
                .set_scheme("ws")
                .map_err(|_| realtime_unavailable_error("WebSocket URL 변환에 실패했습니다."))?;
        }
        _ => {
            return Err(realtime_unavailable_error(
                "지원하지 않는 실시간 허브 URL 스킴입니다.",
            ));
        }
    }
    parsed.set_path("/api/realtime/ws");
    parsed.set_query(Some(&format!("installationId={installation_id}")));
    Ok(parsed.to_string())
}

fn urlencoding_component(raw: &str) -> String {
    url::form_urlencoded::byte_serialize(raw.as_bytes()).collect()
}

fn chat_endpoint(hub_url: &str, workspace_id: &str, endpoint: &str) -> String {
    format!(
        "{}/api/workspaces/{}/chat/{endpoint}",
        hub_url.trim_end_matches('/'),
        urlencoding_component(workspace_id)
    )
}

fn compute_session_ttl(expires_at_iso: &str) -> Duration {
    if let Ok(parsed) = time::OffsetDateTime::parse(
        expires_at_iso,
        &time::format_description::well_known::Rfc3339,
    ) {
        let diff = parsed - time::OffsetDateTime::now_utc();
        if let Ok(std_dur) = diff.try_into() {
            return std_dur;
        }
    }
    Duration::from_secs(900)
}

async fn parse_json_response<T: serde::de::DeserializeOwned>(
    res: reqwest::Response,
) -> Result<T, AppError> {
    let status = res.status();
    if status == StatusCode::FORBIDDEN {
        return Err(AppError::new(
            ErrorCode::GithubPermissionDenied,
            "해당 GitHub App 설치에 접근할 권한이 없습니다.",
        ));
    }
    if status == StatusCode::BAD_REQUEST || status == StatusCode::NOT_FOUND {
        let text = res.text().await.unwrap_or_default();
        let message = serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|val| val.get("error").and_then(|v| v.as_str()).map(str::to_owned))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if text.is_empty() {
                    if status == StatusCode::NOT_FOUND {
                        "요청한 대상을 찾을 수 없습니다.".to_owned()
                    } else {
                        "요청 형식이 올바르지 않습니다.".to_owned()
                    }
                } else {
                    text
                }
            });
        return Err(AppError::new(ErrorCode::WorkspaceInvalid, message));
    }
    if !status.is_success() {
        return Err(realtime_unavailable_error(format!(
            "실시간 허브 요청에 실패했습니다 (HTTP {}).",
            status.as_u16()
        )));
    }
    res.json::<T>()
        .await
        .map_err(|_| realtime_unavailable_error("실시간 허브 응답을 해석할 수 없습니다."))
}

fn realtime_network_error(detail: &str) -> AppError {
    AppError::new(
        ErrorCode::GithubNetworkError,
        "Cloudflare 실시간 허브에 연결하지 못했습니다.",
    )
    .with_recovery(RecoveryAction::Retry)
    .with_detail("reason", detail)
}

fn realtime_unavailable_error(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::GithubUnavailable, message).with_recovery(RecoveryAction::Retry)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uploads_files_without_image_dimensions_and_encodes_the_filename() {
        let (url, mime_type) = ChatAttachmentUpload::File {
            file_name: "회의록 + Q&A.pdf",
        }
        .url_and_mime_type("https://hub.example/", "workspace-1", 42)
        .unwrap();
        assert_eq!(mime_type, "application/octet-stream");
        assert_eq!(url.path(), "/api/workspaces/workspace-1/chat/attachments");
        assert_eq!(
            url.query_pairs().into_owned().collect::<Vec<_>>(),
            vec![
                ("installationId".into(), "42".into()),
                ("fileName".into(), "회의록 + Q&A.pdf".into()),
            ]
        );
    }

    #[test]
    fn webp_upload_retains_the_existing_request_format() {
        let (url, mime_type) = ChatAttachmentUpload::Webp {
            width: 64,
            height: 48,
        }
        .url_and_mime_type("https://hub.example", "workspace-1", 42)
        .unwrap();
        assert_eq!(mime_type, "image/webp");
        assert_eq!(url.query(), Some("installationId=42&width=64&height=48"));
    }

    #[test]
    fn converts_http_and_https_to_ws_and_wss() {
        assert_eq!(
            to_websocket_url("https://hub.example.workers.dev/", 1234).unwrap(),
            "wss://hub.example.workers.dev/api/realtime/ws?installationId=1234"
        );
        assert_eq!(
            to_websocket_url("http://localhost:8787", 55).unwrap(),
            "ws://localhost:8787/api/realtime/ws?installationId=55"
        );
    }

    #[test]
    fn builds_ws_request_with_bearer_header() {
        let req = build_ws_request("https://hub.example.workers.dev", 99, "jwt-abc").unwrap();
        assert_eq!(
            req.headers().get(AUTHORIZATION).unwrap().to_str().unwrap(),
            "Bearer jwt-abc"
        );
    }

    #[test]
    fn validates_session_cache_with_expiry_buffer() {
        let now = Instant::now();
        let session = CachedRealtimeSession {
            hub_url: "https://hub.example".into(),
            session_token: "tok".into(),
            installation_ids: vec![1],
            current_user_login: None,
            expires_at: now + Duration::from_secs(120),
        };
        assert!(session.is_valid_for("https://hub.example", now));
        assert!(!session.is_valid_for("https://other.example", now));
        assert!(!session.is_valid_for("https://hub.example", now + Duration::from_secs(65)));
    }
}

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RealtimeConnectionState {
    Unconfigured,
    Disconnected,
    Connecting,
    Connected,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeStatus {
    pub state: RealtimeConnectionState,
    pub hub_url: Option<String>,
    pub installation_ids: Vec<u64>,
    pub last_error: Option<String>,
}

impl RealtimeStatus {
    pub fn unconfigured() -> Self {
        Self {
            state: RealtimeConnectionState::Unconfigured,
            hub_url: None,
            installation_ids: Vec::new(),
            last_error: None,
        }
    }

    pub fn disconnected(hub_url: Option<String>) -> Self {
        Self {
            state: if hub_url.is_some() {
                RealtimeConnectionState::Disconnected
            } else {
                RealtimeConnectionState::Unconfigured
            },
            hub_url,
            installation_ids: Vec::new(),
            last_error: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedWorkspaceRecord {
    pub workspace_id: String,
    pub installation_id: u64,
    pub base_repository_id: String,
    pub base_repository_full_name: String,
    pub name: String,
    #[serde(default)]
    pub docs_repository_id: Option<String>,
    pub docs_repository_full_name: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub project_owner: Option<String>,
    #[serde(default)]
    pub project_number: Option<u64>,
    pub project_title: Option<String>,
    #[serde(default)]
    pub project_scope: Option<String>,
    pub updated_by_login: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishSharedWorkspaceInput {
    pub workspace_id: String,
    pub base_repository_id: String,
    pub base_repository_full_name: String,
    pub name: String,
    #[serde(default)]
    pub docs_repository_id: Option<String>,
    pub docs_repository_full_name: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub project_owner: Option<String>,
    #[serde(default)]
    pub project_number: Option<u64>,
    pub project_title: Option<String>,
    #[serde(default)]
    pub project_scope: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrNotificationEvent {
    pub id: String,
    pub delivery_id: String,
    pub installation_id: u64,
    pub repository_id: String,
    pub repository_full_name: String,
    pub pr_number: u64,
    pub action: String,
    pub title: String,
    pub url: String,
    pub author_login: String,
    pub author_avatar_url: String,
    pub is_draft: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageRecord {
    pub id: String,
    pub workspace_id: String,
    pub installation_id: u64,
    pub author_id: u64,
    pub author_login: String,
    pub author_avatar_url: String,
    pub body: String,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatHistoryPage {
    pub messages: Vec<ChatMessageRecord>,
    pub next_before: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RealtimeServerFrame {
    Connected {
        #[serde(rename = "installationId")]
        installation_id: u64,
    },
    PrNotification {
        notification: PrNotificationEvent,
    },
    ChatMessage {
        message: ChatMessageRecord,
    },
    Pong {
        ts: u64,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthExchangeResponse {
    pub session_token: String,
    pub expires_at: String,
    pub installation_ids: Vec<u64>,
}

#[derive(Debug, Deserialize)]
pub struct WorkspacesResponse {
    pub workspaces: Vec<SharedWorkspaceRecord>,
}

#[derive(Debug, Deserialize)]
pub struct WorkspacePutResponse {
    pub workspace: SharedWorkspaceRecord,
}

#[derive(Debug, Deserialize)]
pub struct NotificationsResponse {
    pub notifications: Vec<PrNotificationEvent>,
}

#[derive(Debug, Deserialize)]
pub struct ChatPostResponse {
    pub message: ChatMessageRecord,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreadCountsResponse {
    pub unread_counts: HashMap<String, u64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deserializes_realtime_server_frames() {
        let pr_json = r#"{
            "type": "pr_notification",
            "notification": {
                "id": "n1",
                "deliveryId": "d1",
                "installationId": 1001,
                "repositoryId": "99",
                "repositoryFullName": "Mockly-Company/alpha-docs",
                "prNumber": 18,
                "action": "opened",
                "title": "docs: pr",
                "url": "https://github.com/Mockly-Company/alpha-docs/pull/18",
                "authorLogin": "donggeun",
                "authorAvatarUrl": "",
                "isDraft": false,
                "createdAt": "2026-11-30T12:00:00Z"
            }
        }"#;
        let frame: RealtimeServerFrame = serde_json::from_str(pr_json).expect("valid frame");
        assert!(matches!(frame, RealtimeServerFrame::PrNotification { .. }));

        let chat_json = r#"{
            "type": "chat_message",
            "message": {
                "id": "m1",
                "workspaceId": "ws-1",
                "installationId": 1001,
                "authorId": 7,
                "authorLogin": "hyeeun",
                "authorAvatarUrl": "",
                "body": "확인했어요",
                "createdAt": "2026-11-30T12:01:00Z"
            }
        }"#;
        let frame: RealtimeServerFrame = serde_json::from_str(chat_json).expect("valid chat");
        assert!(matches!(frame, RealtimeServerFrame::ChatMessage { .. }));
    }
}

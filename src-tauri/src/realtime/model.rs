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
pub struct ChatAttachmentRecord {
    pub id: String,
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name: Option<String>,
    pub width: u32,
    pub height: u32,
    pub size_bytes: u64,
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
    #[serde(default)]
    pub edited_at: Option<String>,
    #[serde(default)]
    pub deleted_at: Option<String>,
    #[serde(default)]
    pub mentions: Vec<String>,
    #[serde(default)]
    pub attachments: Vec<ChatAttachmentRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatHistoryPage {
    pub messages: Vec<ChatMessageRecord>,
    pub next_before: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealtimeUserSummary {
    pub id: u64,
    pub login: String,
    pub avatar_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceUser {
    pub user_id: u64,
    pub login: String,
    pub avatar_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatParticipantRecord {
    pub user_id: u64,
    pub login: String,
    pub avatar_url: String,
    pub last_message_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatTypingEvent {
    pub workspace_id: String,
    pub user_id: u64,
    pub login: String,
    pub is_typing: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageDeletedEvent {
    pub id: String,
    pub workspace_id: String,
    pub deleted_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSyncResult {
    pub messages: Vec<ChatMessageRecord>,
    pub appended_count: usize,
    pub from_cache: bool,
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
    ChatMessageUpdated {
        message: ChatMessageRecord,
    },
    ChatMessageDeleted {
        #[serde(rename = "messageId")]
        message_id: String,
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "deletedAt")]
        deleted_at: String,
    },
    Presence {
        #[serde(rename = "installationId")]
        installation_id: u64,
        #[serde(rename = "onlineUsers", default)]
        online_users: Vec<PresenceUser>,
    },
    Typing {
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(rename = "userId")]
        user_id: u64,
        login: String,
        #[serde(rename = "isTyping")]
        is_typing: bool,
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
    #[serde(default)]
    pub user: Option<RealtimeUserSummary>,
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
pub struct ChatAttachmentUploadResponse {
    pub attachment: ChatAttachmentRecord,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatReactionRecord {
    pub emoji: String,
    pub count: u64,
    pub reacted_by_me: bool,
}

pub type ChatReactionsByMessage = HashMap<String, Vec<ChatReactionRecord>>;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatReactionsResponse {
    pub reactions_by_message: ChatReactionsByMessage,
}

#[derive(Debug, Deserialize)]
pub struct ChatReactionUpdateResponse {
    pub reactions: Vec<ChatReactionRecord>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatDeleteResponse {
    pub message_id: String,
    pub workspace_id: String,
    pub deleted_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceResponse {
    pub online_users: Vec<PresenceUser>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParticipantsResponse {
    pub participants: Vec<ChatParticipantRecord>,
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
    fn round_trips_the_file_name_on_chat_attachments() {
        let payload = serde_json::json!({
            "id": "attachment-1",
            "mimeType": "application/octet-stream",
            "fileName": "회의록 + 참고.pdf",
            "width": 0,
            "height": 0,
            "sizeBytes": 257
        });
        let attachment: ChatAttachmentRecord = serde_json::from_value(payload.clone()).unwrap();
        assert_eq!(serde_json::to_value(&attachment).unwrap(), payload);
    }

    #[test]
    fn still_round_trips_legacy_images_without_file_names() {
        let payload = serde_json::json!({
            "id": "attachment-1",
            "mimeType": "image/webp",
            "width": 64,
            "height": 48,
            "sizeBytes": 256
        });
        let attachment: ChatAttachmentRecord = serde_json::from_value(payload.clone()).unwrap();
        assert_eq!(serde_json::to_value(&attachment).unwrap(), payload);
    }

    #[test]
    fn preserves_viewer_reaction_state_for_ipc() {
        let reactions = serde_json::json!([{"emoji": "👍", "count": 2, "reactedByMe": true}]);
        let list: ChatReactionsResponse = serde_json::from_value(serde_json::json!({
            "reactionsByMessage": {"message-1": reactions.clone()}
        }))
        .unwrap();
        let update: ChatReactionUpdateResponse = serde_json::from_value(serde_json::json!({
            "reactions": reactions.clone()
        }))
        .unwrap();
        assert_eq!(list.reactions_by_message["message-1"], update.reactions);
        assert_eq!(serde_json::to_value(update.reactions).unwrap(), reactions);
    }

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
                "body": "확인했어요 @donggeun",
                "createdAt": "2026-11-30T12:01:00Z",
                "mentions": ["donggeun"]
            }
        }"#;
        let frame: RealtimeServerFrame = serde_json::from_str(chat_json).expect("valid chat");
        assert!(matches!(frame, RealtimeServerFrame::ChatMessage { .. }));

        let presence_json = r#"{
            "type": "presence",
            "installationId": 1001,
            "onlineUsers": [
                { "userId": 7, "login": "hyeeun", "avatarUrl": "" }
            ]
        }"#;
        let frame: RealtimeServerFrame =
            serde_json::from_str(presence_json).expect("valid presence");
        assert!(matches!(frame, RealtimeServerFrame::Presence { .. }));

        let typing_json = r#"{
            "type": "typing",
            "workspaceId": "ws-1",
            "userId": 7,
            "login": "hyeeun",
            "isTyping": true
        }"#;
        let frame: RealtimeServerFrame = serde_json::from_str(typing_json).expect("valid typing");
        assert!(matches!(frame, RealtimeServerFrame::Typing { .. }));

        let updated_json = r#"{
            "type": "chat_message_updated",
            "message": {
                "id": "m1",
                "workspaceId": "ws-1",
                "installationId": 1001,
                "authorId": 7,
                "authorLogin": "hyeeun",
                "authorAvatarUrl": "",
                "body": "수정된 내용 @donggeun",
                "createdAt": "2026-11-30T12:01:00Z",
                "editedAt": "2026-11-30T12:02:00Z",
                "mentions": ["donggeun"]
            }
        }"#;
        let frame: RealtimeServerFrame = serde_json::from_str(updated_json).expect("valid updated");
        assert!(matches!(
            frame,
            RealtimeServerFrame::ChatMessageUpdated { .. }
        ));

        let deleted_json = r#"{
            "type": "chat_message_deleted",
            "workspaceId": "ws-1",
            "messageId": "m1",
            "deletedAt": "2026-11-30T12:03:00Z"
        }"#;
        let frame: RealtimeServerFrame = serde_json::from_str(deleted_json).expect("valid deleted");
        assert!(matches!(
            frame,
            RealtimeServerFrame::ChatMessageDeleted { .. }
        ));
    }
}

use std::collections::HashMap;
use std::path::PathBuf;

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::error::{AppError, CommandResult, ErrorCode};
use crate::realtime::model::{
    ChatAttachmentRecord, ChatHistoryPage, ChatMessageDeletedEvent, ChatMessageRecord,
    ChatParticipantRecord, ChatSyncResult, PrNotificationEvent, PresenceUser,
    PublishSharedWorkspaceInput, RealtimeStatus, SharedWorkspaceRecord,
};
use crate::state::AppServices;

#[tauri::command]
pub async fn get_realtime_status(state: State<'_, AppServices>) -> CommandResult<RealtimeStatus> {
    Ok(state.realtime.status().await)
}

#[tauri::command]
pub async fn set_realtime_hub_url(
    state: State<'_, AppServices>,
    url: Option<String>,
) -> CommandResult<RealtimeStatus> {
    state.realtime.set_hub_url(url.as_deref()).await
}

#[tauri::command]
pub async fn reconnect_realtime_hub(
    state: State<'_, AppServices>,
) -> CommandResult<RealtimeStatus> {
    state.realtime.reconnect().await
}

#[tauri::command]
pub async fn list_shared_workspaces(
    state: State<'_, AppServices>,
) -> CommandResult<Vec<SharedWorkspaceRecord>> {
    state.realtime.list_shared_workspaces().await
}

#[tauri::command]
pub async fn publish_shared_workspace(
    state: State<'_, AppServices>,
    input: PublishSharedWorkspaceInput,
) -> CommandResult<SharedWorkspaceRecord> {
    state.realtime.publish_shared_workspace(input).await
}

#[tauri::command]
pub async fn delete_shared_workspace(
    state: State<'_, AppServices>,
    workspace_id: String,
) -> CommandResult<()> {
    state.realtime.delete_shared_workspace(&workspace_id).await
}

#[tauri::command]
pub async fn list_realtime_notifications(
    state: State<'_, AppServices>,
    since: Option<String>,
    limit: Option<u32>,
) -> CommandResult<Vec<PrNotificationEvent>> {
    state
        .realtime
        .list_notifications(since.as_deref(), limit)
        .await
}

#[tauri::command]
pub async fn list_workspace_chat_messages(
    state: State<'_, AppServices>,
    workspace_id: String,
    before: Option<String>,
    limit: Option<u32>,
) -> CommandResult<ChatHistoryPage> {
    state
        .realtime
        .list_chat_messages(&workspace_id, before.as_deref(), limit)
        .await
}

#[tauri::command]
pub async fn send_workspace_chat_message(
    state: State<'_, AppServices>,
    workspace_id: String,
    body: String,
    attachments: Option<Vec<ChatAttachmentRecord>>,
) -> CommandResult<ChatMessageRecord> {
    state
        .realtime
        .send_chat_message(&workspace_id, &body, attachments.unwrap_or_default())
        .await
}

#[tauri::command]
pub async fn upload_workspace_chat_image(
    state: State<'_, AppServices>,
    workspace_id: String,
    bytes_base64: String,
    width: u32,
    height: u32,
) -> CommandResult<ChatAttachmentRecord> {
    state
        .realtime
        .upload_chat_image(&workspace_id, &bytes_base64, width, height)
        .await
}

#[tauri::command]
pub async fn get_workspace_chat_image_data_url(
    state: State<'_, AppServices>,
    workspace_id: String,
    attachment_id: String,
) -> CommandResult<String> {
    state
        .realtime
        .get_chat_image_data_url(&workspace_id, &attachment_id)
        .await
}

#[tauri::command]
pub async fn mark_workspace_chat_read(
    state: State<'_, AppServices>,
    workspace_id: String,
    last_read_message_id: String,
    last_read_at: Option<String>,
) -> CommandResult<()> {
    state
        .realtime
        .mark_chat_read(
            &workspace_id,
            &last_read_message_id,
            last_read_at.as_deref(),
        )
        .await
}

#[tauri::command]
pub async fn list_workspace_chat_unread_counts(
    state: State<'_, AppServices>,
) -> CommandResult<HashMap<String, u64>> {
    state.realtime.list_unread_counts().await
}

#[tauri::command]
pub async fn list_cached_workspace_chat_messages(
    state: State<'_, AppServices>,
    workspace_id: String,
) -> CommandResult<Vec<ChatMessageRecord>> {
    state
        .realtime
        .list_cached_chat_messages(&workspace_id)
        .await
}

#[tauri::command]
pub async fn sync_workspace_chat_messages(
    state: State<'_, AppServices>,
    workspace_id: String,
) -> CommandResult<ChatSyncResult> {
    state.realtime.sync_chat_messages(&workspace_id).await
}

#[tauri::command]
pub async fn edit_workspace_chat_message(
    state: State<'_, AppServices>,
    workspace_id: String,
    message_id: String,
    body: String,
) -> CommandResult<ChatMessageRecord> {
    state
        .realtime
        .edit_chat_message(&workspace_id, &message_id, &body)
        .await
}

#[tauri::command]
pub async fn delete_workspace_chat_message(
    state: State<'_, AppServices>,
    workspace_id: String,
    message_id: String,
) -> CommandResult<ChatMessageDeletedEvent> {
    state
        .realtime
        .delete_chat_message(&workspace_id, &message_id)
        .await
}

#[tauri::command]
pub async fn send_workspace_chat_typing(
    state: State<'_, AppServices>,
    workspace_id: String,
    is_typing: bool,
) -> CommandResult<()> {
    state
        .realtime
        .send_typing_indicator(&workspace_id, is_typing)
        .await
}

#[tauri::command]
pub async fn list_realtime_presence(
    state: State<'_, AppServices>,
) -> CommandResult<Vec<PresenceUser>> {
    state.realtime.list_presence().await
}

#[tauri::command]
pub async fn list_workspace_chat_participants(
    state: State<'_, AppServices>,
    workspace_id: String,
) -> CommandResult<Vec<ChatParticipantRecord>> {
    state.realtime.list_chat_participants(&workspace_id).await
}

fn chat_window_label(workspace_id: &str) -> String {
    let digest = Sha256::digest(workspace_id.as_bytes());
    let suffix: String = digest[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("chat-window-{suffix}")
}

#[tauri::command]
pub async fn open_chat_window(
    app: AppHandle,
    workspace_id: String,
    title: Option<String>,
) -> CommandResult<()> {
    let trimmed_ws = workspace_id.trim();
    if trimmed_ws.is_empty() {
        return Err(AppError::new(
            ErrorCode::WorkspaceInvalid,
            "워크스페이스 ID가 비어 있습니다.",
        ));
    }

    let label = chat_window_label(trimmed_ws);
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let trimmed_title = title
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned);

    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    serializer.append_pair("workspaceId", trimmed_ws);
    if let Some(title_value) = trimmed_title.as_deref() {
        serializer.append_pair("title", title_value);
    }
    let route = format!("index.html#/chat-window?{}", serializer.finish());
    let window_title = trimmed_title
        .as_deref()
        .map(|name| format!("{name} — 팀 채팅"))
        .unwrap_or_else(|| "팀 채팅 — OkHub".to_owned());

    WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(PathBuf::from(route)))
        .title(&window_title)
        .inner_size(540.0, 740.0)
        .min_inner_size(380.0, 480.0)
        .build()
        .map_err(|error| {
            AppError::new(
                ErrorCode::LocalSettingsUnavailable,
                "새 채팅 창을 열지 못했습니다.",
            )
            .with_detail("reason", error.to_string())
        })?;

    Ok(())
}

#[tauri::command]
pub async fn set_chat_window_always_on_top(
    window: WebviewWindow,
    always_on_top: bool,
) -> CommandResult<()> {
    window.set_always_on_top(always_on_top).map_err(|error| {
        AppError::new(
            ErrorCode::LocalSettingsUnavailable,
            "항상 위 고정 상태를 변경하지 못했습니다.",
        )
        .with_detail("reason", error.to_string())
    })
}

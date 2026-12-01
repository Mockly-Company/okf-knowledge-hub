use std::collections::HashMap;

use tauri::State;

use crate::error::CommandResult;
use crate::realtime::model::{
    ChatHistoryPage, ChatMessageRecord, PrNotificationEvent, PublishSharedWorkspaceInput,
    RealtimeStatus, SharedWorkspaceRecord,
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
) -> CommandResult<ChatMessageRecord> {
    state.realtime.send_chat_message(&workspace_id, &body).await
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

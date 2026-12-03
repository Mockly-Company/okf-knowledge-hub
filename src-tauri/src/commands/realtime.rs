use std::collections::HashMap;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;

use crate::error::{AppError, CommandResult, ErrorCode};
use crate::realtime::chat_window_draft::{ChatWindowDrafts, DraftOperation};
use crate::realtime::model::{
    ChatAttachmentRecord, ChatHistoryPage, ChatMessageDeletedEvent, ChatMessageRecord,
    ChatParticipantRecord, ChatReactionRecord, ChatReactionsByMessage, ChatSyncResult,
    PrNotificationEvent, PresenceUser, PublishSharedWorkspaceInput, RealtimeStatus,
    SharedWorkspaceRecord,
};
use crate::realtime::service::valid_chat_file_name;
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
pub async fn realtime_upload_chat_file(
    state: State<'_, AppServices>,
    workspace_id: String,
    file_name: String,
    data_base64: String,
) -> CommandResult<ChatAttachmentRecord> {
    state
        .realtime
        .upload_chat_file(&workspace_id, &file_name, &data_base64)
        .await
}

#[tauri::command]
pub async fn realtime_save_chat_file(
    window: WebviewWindow,
    state: State<'_, AppServices>,
    workspace_id: String,
    attachment_id: String,
    file_name: String,
) -> CommandResult<bool> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let dialog = window
        .dialog()
        .file()
        .set_file_name(save_file_suggestion(&file_name));
    #[cfg(desktop)]
    let dialog = dialog.set_parent(&window);
    dialog.save_file(move |selection| {
        let destination = selection.map(|file| {
            ChatFileDestination::capture(file.into_path().map_err(|_| chat_file_save_error())?)
        });
        let _ = send.send(destination.transpose());
    });
    let Some(destination) = receive.await.map_err(|_| chat_file_save_error())?? else {
        return Ok(false);
    };
    let bytes = state
        .realtime
        .download_chat_file(&workspace_id, &attachment_id)
        .await?;
    tokio::task::spawn_blocking(move || destination.write(&bytes))
        .await
        .map_err(|_| chat_file_save_error())??;
    Ok(true)
}

fn chat_file_save_error() -> AppError {
    AppError::new(
        ErrorCode::LocalSettingsUnavailable,
        "첨부파일을 저장하지 못했습니다.",
    )
}

fn save_file_suggestion(name: &str) -> &str {
    valid_chat_file_name(name)
        .filter(|name| {
            let stem = name
                .split('.')
                .next()
                .unwrap_or_default()
                .trim_end()
                .to_ascii_uppercase();
            let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
                || stem
                    .strip_prefix("COM")
                    .or_else(|| stem.strip_prefix("LPT"))
                    .is_some_and(|suffix| {
                        matches!(
                            suffix,
                            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                        )
                    });
            !reserved && !name.ends_with('.') && !name.contains(['<', '>', ':', '"', '|', '?', '*'])
        })
        .unwrap_or("attachment")
}

struct ChatFileDestination {
    path: PathBuf,
    existing: Option<ExistingChatFile>,
}

#[derive(PartialEq, Eq)]
struct ExistingChatFile {
    identity: same_file::Handle,
    modified: std::time::SystemTime,
    len: u64,
}

impl ChatFileDestination {
    fn capture(path: PathBuf) -> CommandResult<Self> {
        if !path.is_absolute() || path.file_name().is_none() {
            return Err(chat_file_save_error());
        }
        let existing = Self::existing_file(&path).map_err(|_| chat_file_save_error())?;
        Ok(Self { path, existing })
    }

    fn existing_file(path: &Path) -> io::Result<Option<ExistingChatFile>> {
        let metadata = match std::fs::symlink_metadata(path) {
            Ok(metadata) if metadata.is_file() => metadata,
            Ok(_) => return Err(io::Error::other("destination is not a regular file")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        Ok(Some(ExistingChatFile {
            identity: same_file::Handle::from_path(path)?,
            modified: metadata.modified()?,
            len: metadata.len(),
        }))
    }

    fn write(self, bytes: &[u8]) -> CommandResult<()> {
        let parent = self.path.parent().ok_or_else(chat_file_save_error)?;
        let mut staged =
            tempfile::NamedTempFile::new_in(parent).map_err(|_| chat_file_save_error())?;
        staged
            .write_all(bytes)
            .map_err(|_| chat_file_save_error())?;
        let changed = || {
            AppError::new(
                ErrorCode::LocalSettingsUnavailable,
                "저장 위치의 파일이 변경되었습니다. 저장 위치를 다시 선택해 주세요.",
            )
        };
        if let Some(existing) = self.existing {
            let current = Self::existing_file(&self.path).map_err(|_| changed())?;
            if current.as_ref() != Some(&existing) {
                return Err(changed());
            }
            drop((existing, current));
            staged
                .persist(&self.path)
                .map_err(|_| chat_file_save_error())?;
        } else {
            staged.persist_noclobber(&self.path).map_err(|err| {
                if err.error.kind() == io::ErrorKind::AlreadyExists {
                    changed()
                } else {
                    chat_file_save_error()
                }
            })?;
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn realtime_list_chat_reactions(
    state: State<'_, AppServices>,
    workspace_id: String,
    message_ids: Vec<String>,
) -> CommandResult<ChatReactionsByMessage> {
    state
        .realtime
        .list_chat_reactions(&workspace_id, &message_ids)
        .await
}

#[tauri::command]
pub async fn realtime_set_chat_reaction(
    state: State<'_, AppServices>,
    workspace_id: String,
    message_id: String,
    emoji: String,
    active: bool,
) -> CommandResult<Vec<ChatReactionRecord>> {
    state
        .realtime
        .set_chat_reaction(&workspace_id, &message_id, &emoji, active)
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
pub async fn chat_window_draft(
    window: WebviewWindow,
    services: State<'_, AppServices>,
    drafts: State<'_, ChatWindowDrafts>,
    workspace_id: String,
    user_id: u64,
    operation: DraftOperation,
) -> CommandResult<serde_json::Value> {
    let workspace = workspace_id.trim();
    let label = chat_window_label(workspace);
    if workspace.is_empty()
        || workspace.len() > 512
        || (window.label() != "main" && window.label() != label)
    {
        return Err(AppError::new(
            ErrorCode::WorkspaceInvalid,
            "채팅 창에 연결된 워크스페이스를 확인할 수 없어요.",
        ));
    }
    let auth = services.auth.as_ref().ok_or_else(|| {
        AppError::new(
            ErrorCode::ReauthenticationRequired,
            "GitHub 로그인이 필요해요.",
        )
    })?;
    if auth.authenticated_principal().await?.id != user_id {
        return Err(AppError::new(
            ErrorCode::ReauthenticationRequired,
            "GitHub 계정이 변경됐어요.",
        ));
    }
    if window.label() == "main"
        && window.get_webview_window(&label).is_some()
        && matches!(
            operation,
            DraftOperation::Info { .. } | DraftOperation::Chunk { .. }
        )
    {
        return Ok(serde_json::Value::Null);
    }
    drafts.apply((user_id, workspace.to_owned()), operation)
}

#[tauri::command]
pub fn focus_chat_window(app: AppHandle, workspace_id: String) -> CommandResult<bool> {
    let Some(window) = app.get_webview_window(&chat_window_label(workspace_id.trim())) else {
        return Ok(false);
    };
    let _ = window.unminimize();
    window
        .show()
        .and_then(|()| window.set_focus())
        .map_err(|_| {
            AppError::new(
                ErrorCode::LocalSettingsUnavailable,
                "채팅 창을 앞으로 가져오지 못했습니다.",
            )
        })?;
    Ok(true)
}

#[tauri::command]
pub fn abort_chat_window(
    window: WebviewWindow,
    workspace_id: String,
    transfer_id: uuid::Uuid,
) -> CommandResult<()> {
    if window.label() != "main" {
        return Ok(());
    }
    let Some(detached) = window.get_webview_window(&chat_window_label(workspace_id.trim())) else {
        return Ok(());
    };
    let expected = transfer_id.to_string();
    let matches = detached
        .url()
        .ok()
        .and_then(|url| {
            let (route, query) = url.fragment()?.split_once('?')?;
            (route == "/chat-window").then(|| {
                url::form_urlencoded::parse(query.as_bytes())
                    .any(|(key, val)| key == "draftTransfer" && val == expected)
            })
        })
        .unwrap_or(false);
    if matches {
        detached.destroy().map_err(|_| {
            AppError::new(
                ErrorCode::LocalSettingsUnavailable,
                "채팅 창을 닫지 못했어요.",
            )
        })?;
    }
    Ok(())
}

fn chat_window_title(workspace_name: Option<&str>) -> String {
    workspace_name
        .map(|name| format!("팀 채팅 · {name}"))
        .unwrap_or_else(|| "팀 채팅".to_owned())
}

#[tauri::command]
pub async fn open_chat_window(
    app: AppHandle,
    workspace_id: String,
    title: Option<String>,
    transfer_id: Option<uuid::Uuid>,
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
        if transfer_id.is_some() {
            return Err(AppError::new(
                ErrorCode::LocalSettingsUnavailable,
                "이미 열린 채팅 창에 초안을 옮기지 못했습니다.",
            ));
        }
        return Ok(());
    }

    let trimmed_title = title
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned);

    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    serializer.append_pair("workspaceId", trimmed_ws);
    if let Some(id) = transfer_id {
        serializer.append_pair("draftTransfer", &id.to_string());
    }
    if let Some(title_value) = trimmed_title.as_deref() {
        serializer.append_pair("title", title_value);
    }
    let route = format!("index.html#/chat-window?{}", serializer.finish());
    let window_title = chat_window_title(trimmed_title.as_deref());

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detached_window_title_identifies_chat_and_its_workspace() {
        assert_eq!(chat_window_title(Some("OkHub")), "팀 채팅 · OkHub");
        assert_eq!(chat_window_title(Some("디자인 팀")), "팀 채팅 · 디자인 팀");
        assert_eq!(chat_window_title(None), "팀 채팅");
    }

    #[test]
    fn save_file_suggestion_handles_nonportable_basenames() {
        assert_eq!(save_file_suggestion("회의록 + Q&A.pdf"), "회의록 + Q&A.pdf");
        assert_eq!(save_file_suggestion("COM2.txt"), "attachment");
        assert_eq!(save_file_suggestion("D:notes.txt"), "attachment");
    }

    #[test]
    fn saving_does_not_replace_a_file_created_after_selection() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("download.bin");
        let selection = ChatFileDestination::capture(path.clone()).unwrap();
        std::fs::write(&path, b"another file").unwrap();

        assert!(selection.write(b"chat file").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"another file");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn saving_replaces_the_confirmed_file_only_if_it_is_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("download.bin");
        std::fs::write(&path, b"original").unwrap();
        let selection = ChatFileDestination::capture(path.clone()).unwrap();
        std::fs::write(&path, b"updated during download").unwrap();
        assert!(selection.write(b"chat file").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"updated during download");

        ChatFileDestination::capture(path.clone())
            .unwrap()
            .write(b"chat file")
            .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"chat file");
    }
}

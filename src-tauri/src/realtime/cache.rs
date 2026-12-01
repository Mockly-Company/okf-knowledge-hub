use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use crate::error::{AppError, ErrorCode};

use super::model::ChatMessageRecord;

pub const CHAT_LOCAL_CACHE_MAX_MESSAGES: usize = 500;

/// Per-workspace persistent chat history & WebP media cache backed by `tokio::fs` under `app_data_dir/realtime-chat-cache`.
pub struct ChatLocalCache {
    cache_dir: Option<PathBuf>,
    workspace_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl ChatLocalCache {
    pub fn new(cache_dir: Option<PathBuf>) -> Self {
        Self {
            cache_dir,
            workspace_locks: Mutex::new(HashMap::new()),
        }
    }

    pub fn cache_dir(&self) -> Option<&Path> {
        self.cache_dir.as_deref()
    }

    async fn workspace_lock(&self, workspace_id: &str) -> Arc<Mutex<()>> {
        let mut locks = self.workspace_locks.lock().await;
        locks
            .entry(workspace_id.trim().to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub async fn load_messages(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<ChatMessageRecord>, AppError> {
        let ws_lock = self.workspace_lock(workspace_id).await;
        let _guard = ws_lock.lock().await;
        let Some(path) = self.file_path(workspace_id) else {
            return Ok(Vec::new());
        };
        Self::read_file(&path).await
    }

    pub async fn last_cursor(&self, workspace_id: &str) -> Result<Option<String>, AppError> {
        let messages = self.load_messages(workspace_id).await?;
        Ok(messages
            .last()
            .map(|msg| format!("{}|{}", msg.created_at, msg.id)))
    }

    pub async fn merge_messages(
        &self,
        workspace_id: &str,
        incoming: Vec<ChatMessageRecord>,
    ) -> Result<(Vec<ChatMessageRecord>, usize), AppError> {
        let ws_lock = self.workspace_lock(workspace_id).await;
        let _guard = ws_lock.lock().await;
        let Some(path) = self.file_path(workspace_id) else {
            let mut deduped = HashMap::<String, ChatMessageRecord>::new();
            for msg in incoming {
                deduped.insert(msg.id.clone(), msg);
            }
            let mut merged: Vec<ChatMessageRecord> = deduped.into_values().collect();
            sort_messages(&mut merged);
            trim_to_max(&mut merged);
            let count = merged.len();
            return Ok((merged, count));
        };

        let existing = Self::read_file(&path).await?;
        let mut by_id = HashMap::<String, ChatMessageRecord>::new();
        for msg in existing {
            by_id.insert(msg.id.clone(), msg);
        }
        let mut appended = 0usize;
        for msg in incoming {
            if !by_id.contains_key(&msg.id) {
                appended += 1;
            }
            by_id.insert(msg.id.clone(), msg);
        }

        let mut merged: Vec<ChatMessageRecord> = by_id.into_values().collect();
        sort_messages(&mut merged);
        trim_to_max(&mut merged);
        Self::write_file(&path, &merged).await?;
        Ok((merged, appended))
    }

    pub async fn upsert_message(
        &self,
        workspace_id: &str,
        message: ChatMessageRecord,
    ) -> Result<Vec<ChatMessageRecord>, AppError> {
        let (merged, _) = self.merge_messages(workspace_id, vec![message]).await?;
        Ok(merged)
    }

    pub async fn mark_deleted(
        &self,
        workspace_id: &str,
        message_id: &str,
        deleted_at: &str,
    ) -> Result<Option<ChatMessageRecord>, AppError> {
        let ws_lock = self.workspace_lock(workspace_id).await;
        let _guard = ws_lock.lock().await;
        let Some(path) = self.file_path(workspace_id) else {
            return Ok(None);
        };
        let mut messages = Self::read_file(&path).await?;
        let Some(target) = messages.iter_mut().find(|msg| msg.id == message_id) else {
            return Ok(None);
        };
        target.body = "삭제된 메시지입니다.".to_owned();
        target.deleted_at = Some(deleted_at.to_owned());
        target.mentions.clear();
        target.attachments.clear();
        let updated = target.clone();
        Self::write_file(&path, &messages).await?;
        Ok(Some(updated))
    }

    pub async fn load_media(
        &self,
        workspace_id: &str,
        attachment_id: &str,
    ) -> Result<Option<Vec<u8>>, AppError> {
        let Some(path) = self.media_path(workspace_id, attachment_id) else {
            return Ok(None);
        };
        if !tokio::fs::try_exists(&path)
            .await
            .map_err(|err| cache_io_error(format!("이미지 캐시 확인 실패: {err}")))?
        {
            return Ok(None);
        }
        let bytes = tokio::fs::read(&path)
            .await
            .map_err(|err| cache_io_error(format!("이미지 캐시를 읽지 못했습니다: {err}")))?;
        Ok(Some(bytes))
    }

    pub async fn save_media(
        &self,
        workspace_id: &str,
        attachment_id: &str,
        bytes: &[u8],
    ) -> Result<(), AppError> {
        let Some(path) = self.media_path(workspace_id, attachment_id) else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|err| cache_io_error(format!("이미지 캐시 폴더 생성 실패: {err}")))?;
        }
        tokio::fs::write(&path, bytes)
            .await
            .map_err(|err| cache_io_error(format!("이미지 캐시 저장 실패: {err}")))
    }

    fn media_path(&self, workspace_id: &str, attachment_id: &str) -> Option<PathBuf> {
        let dir = self.cache_dir.as_ref()?;
        let ws = workspace_id.trim();
        let att = attachment_id.trim();
        if ws.is_empty() || att.is_empty() {
            return None;
        }
        let digest = Sha256::digest(format!("{ws}::{att}").as_bytes());
        let name: String = digest[..16]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        Some(dir.join("media").join(format!("{name}.webp")))
    }

    fn file_path(&self, workspace_id: &str) -> Option<PathBuf> {
        let dir = self.cache_dir.as_ref()?;
        let trimmed = workspace_id.trim();
        if trimmed.is_empty() {
            return None;
        }
        let digest = Sha256::digest(trimmed.as_bytes());
        let name: String = digest[..16]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        Some(dir.join(format!("{name}.json")))
    }

    async fn read_file(path: &Path) -> Result<Vec<ChatMessageRecord>, AppError> {
        if !tokio::fs::try_exists(path)
            .await
            .map_err(|err| cache_io_error(format!("채팅 캐시 확인 실패: {err}")))?
        {
            return Ok(Vec::new());
        }
        let content = tokio::fs::read_to_string(path)
            .await
            .map_err(|err| cache_io_error(format!("채팅 캐시를 읽지 못했습니다: {err}")))?;
        let mut parsed: Vec<ChatMessageRecord> = serde_json::from_str(&content).unwrap_or_default();
        sort_messages(&mut parsed);
        trim_to_max(&mut parsed);
        Ok(parsed)
    }

    async fn write_file(path: &Path, messages: &[ChatMessageRecord]) -> Result<(), AppError> {
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|err| cache_io_error(format!("채팅 캐시 폴더 생성 실패: {err}")))?;
        }
        let json = serde_json::to_string(messages)
            .map_err(|err| cache_io_error(format!("채팅 캐시 직렬화 실패: {err}")))?;
        let temp_path = path.with_extension("json.tmp");
        tokio::fs::write(&temp_path, json)
            .await
            .map_err(|err| cache_io_error(format!("채팅 캐시 쓰기 실패: {err}")))?;
        if let Err(err) = tokio::fs::rename(&temp_path, path).await {
            let _ = tokio::fs::remove_file(&temp_path).await;
            return Err(cache_io_error(format!("채팅 캐시 교체 실패: {err}")));
        }
        Ok(())
    }
}

fn sort_messages(messages: &mut [ChatMessageRecord]) {
    messages.sort_by(|a, b| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.id.cmp(&b.id))
    });
}

fn trim_to_max(messages: &mut Vec<ChatMessageRecord>) {
    if messages.len() > CHAT_LOCAL_CACHE_MAX_MESSAGES {
        let drop_count = messages.len() - CHAT_LOCAL_CACHE_MAX_MESSAGES;
        messages.drain(0..drop_count);
    }
}

fn cache_io_error(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::LocalSettingsUnavailable, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_msg(id: &str, created_at: &str, body: &str) -> ChatMessageRecord {
        ChatMessageRecord {
            id: id.to_owned(),
            workspace_id: "ws-1".to_owned(),
            installation_id: 1001,
            author_id: 7,
            author_login: "hyeeun".to_owned(),
            author_avatar_url: String::new(),
            body: body.to_owned(),
            created_at: created_at.to_owned(),
            edited_at: None,
            deleted_at: None,
            mentions: Vec::new(),
            attachments: Vec::new(),
        }
    }

    #[tokio::test]
    async fn merges_updates_tombstones_and_caps_at_500() {
        let temp = tempfile::tempdir().expect("tempdir");
        let cache = ChatLocalCache::new(Some(temp.path().to_path_buf()));

        assert!(cache.load_messages("ws-1").await.expect("empty").is_empty());
        assert_eq!(cache.last_cursor("ws-1").await.expect("cursor"), None);

        let initial = (0..505)
            .map(|idx| {
                sample_msg(
                    &format!("m-{idx:04}"),
                    &format!("2026-12-01T00:{:02}:{:02}Z", idx / 60, idx % 60),
                    &format!("msg {idx}"),
                )
            })
            .collect();
        let (merged, added) = cache.merge_messages("ws-1", initial).await.expect("merge");
        assert_eq!(added, 505);
        assert_eq!(merged.len(), CHAT_LOCAL_CACHE_MAX_MESSAGES);
        assert_eq!(merged.first().expect("first").id, "m-0005");
        assert_eq!(merged.last().expect("last").id, "m-0504");
        assert_eq!(
            cache.last_cursor("ws-1").await.expect("cursor"),
            Some("2026-12-01T00:08:24Z|m-0504".to_owned())
        );

        let mut edited = sample_msg("m-0504", "2026-12-01T00:08:24Z", "edited");
        edited.edited_at = Some("2026-12-01T00:09:00Z".to_owned());
        edited.mentions = vec!["donggeun".to_owned()];
        let after_edit = cache.upsert_message("ws-1", edited).await.expect("upsert");
        assert_eq!(after_edit.last().expect("last").body, "edited");
        assert_eq!(after_edit.last().expect("last").mentions, vec!["donggeun"]);

        let tombstoned = cache
            .mark_deleted("ws-1", "m-0504", "2026-12-01T00:10:00Z")
            .await
            .expect("delete")
            .expect("found");
        assert_eq!(tombstoned.body, "삭제된 메시지입니다.");
        assert!(tombstoned.mentions.is_empty());
        assert_eq!(
            tombstoned.deleted_at.as_deref(),
            Some("2026-12-01T00:10:00Z")
        );

        cache
            .save_media("ws-1", "att-1", b"RIFF\x00\x00\x00\x00WEBPdata")
            .await
            .expect("save media");
        let loaded = cache
            .load_media("ws-1", "att-1")
            .await
            .expect("load media")
            .expect("present");
        assert!(loaded.starts_with(b"RIFF"));
    }
}

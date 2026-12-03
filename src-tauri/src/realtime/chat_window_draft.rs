use std::collections::HashMap;
use std::sync::Mutex;

use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::error::{AppError, CommandResult, ErrorCode};

// Ten 10 MiB files plus base64/JSON overhead, split into bounded IPC messages.
const MAX_DRAFT_BYTES: usize = 144 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 2 * MAX_DRAFT_BYTES;
const MAX_SCOPES: usize = 32;

#[derive(Default)]
pub struct ChatWindowDrafts(Mutex<HashMap<(u64, String), Slot>>);

#[derive(Default)]
struct Slot {
    draft: Option<Draft>,
    staging: Option<Draft>,
    accepted: Option<Uuid>,
}

struct Draft {
    id: Uuid,
    chunks: Vec<String>,
    bytes: usize,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DraftOperation {
    Start { id: Uuid },
    Append { id: Uuid, chunk: String },
    Seal { id: Uuid },
    Info { id: Option<Uuid> },
    Chunk { id: Uuid, index: usize },
    Accept { id: Uuid },
    Accepted { id: Uuid },
    Finish { id: Uuid },
    Cancel { id: Uuid },
    Clear { id: Uuid },
}

fn draft_error() -> AppError {
    AppError::new(
        ErrorCode::LocalSettingsUnavailable,
        "채팅 초안을 옮기지 못했어요.",
    )
}

impl ChatWindowDrafts {
    pub fn apply(&self, scope: (u64, String), operation: DraftOperation) -> CommandResult<Value> {
        let mut all = self.0.lock().map_err(|_| draft_error())?;
        let total = all
            .values()
            .flat_map(|slot| [&slot.draft, &slot.staging])
            .filter_map(Option::as_ref)
            .map(|draft| draft.bytes)
            .sum::<usize>();
        if !all.contains_key(&scope) && !matches!(&operation, DraftOperation::Start { .. }) {
            return Ok(match operation {
                DraftOperation::Accept { .. }
                | DraftOperation::Accepted { .. }
                | DraftOperation::Cancel { .. } => json!(false),
                DraftOperation::Chunk { .. } => return Err(draft_error()),
                _ => Value::Null,
            });
        }
        if !all.contains_key(&scope) && all.len() >= MAX_SCOPES {
            return Err(draft_error());
        }
        let slot = all.entry(scope.clone()).or_default();
        let result = match operation {
            DraftOperation::Start { id } => {
                slot.staging = Some(Draft {
                    id,
                    chunks: Vec::new(),
                    bytes: 0,
                });
                Value::Null
            }
            DraftOperation::Append { id, chunk } => {
                let draft = slot
                    .staging
                    .as_mut()
                    .filter(|draft| draft.id == id)
                    .ok_or_else(draft_error)?;
                if chunk.len() > 4 * 1024 * 1024
                    || draft.bytes + chunk.len() > MAX_DRAFT_BYTES
                    || total + chunk.len() > MAX_TOTAL_BYTES
                    || draft.chunks.len() >= 160
                {
                    return Err(draft_error());
                }
                draft.bytes += chunk.len();
                draft.chunks.push(chunk);
                Value::Null
            }
            DraftOperation::Seal { id } => {
                if !slot
                    .staging
                    .as_ref()
                    .is_some_and(|draft| draft.id == id && !draft.chunks.is_empty())
                {
                    return Err(draft_error());
                }
                slot.draft = slot.staging.take();
                Value::Null
            }
            DraftOperation::Info { id } => match slot
                .draft
                .as_ref()
                .filter(|draft| id.is_none_or(|id| id == draft.id))
            {
                Some(draft) => json!({ "id": draft.id, "count": draft.chunks.len() }),
                None => Value::Null,
            },
            DraftOperation::Chunk { id, index } => json!(slot
                .draft
                .as_ref()
                .filter(|draft| draft.id == id)
                .and_then(|draft| draft.chunks.get(index))
                .ok_or_else(draft_error)?),
            DraftOperation::Accept { id } => {
                let exists = slot.draft.as_ref().is_some_and(|draft| draft.id == id);
                if exists {
                    slot.accepted = Some(id);
                }
                json!(exists)
            }
            DraftOperation::Accepted { id } => json!(slot.accepted == Some(id)),
            DraftOperation::Finish { id } => {
                if slot.accepted == Some(id) {
                    slot.accepted = None;
                }
                Value::Null
            }
            DraftOperation::Cancel { id } => {
                if slot.staging.as_ref().is_some_and(|draft| draft.id == id) {
                    slot.staging = None;
                }
                let accepted = slot.accepted == Some(id);
                if !accepted && slot.draft.as_ref().is_some_and(|draft| draft.id == id) {
                    slot.draft = None;
                }
                json!(accepted)
            }
            DraftOperation::Clear { id } => {
                if slot.draft.as_ref().is_some_and(|draft| draft.id == id) {
                    slot.draft = None;
                }
                Value::Null
            }
        };
        if slot.draft.is_none() && slot.staging.is_none() && slot.accepted.is_none() {
            all.remove(&scope);
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stash(relay: &ChatWindowDrafts, scope: &(u64, String), id: Uuid) {
        relay
            .apply(scope.clone(), DraftOperation::Start { id })
            .unwrap();
        relay
            .apply(
                scope.clone(),
                DraftOperation::Append {
                    id,
                    chunk: "초안".into(),
                },
            )
            .unwrap();
        relay
            .apply(scope.clone(), DraftOperation::Seal { id })
            .unwrap();
    }

    #[test]
    fn acceptance_wins_cancellation_only_for_the_current_account_and_workspace() {
        let relay = ChatWindowDrafts::default();
        let scope = (7, "workspace".into());
        let id = Uuid::new_v4();
        stash(&relay, &scope, id);
        assert!(relay
            .apply((8, scope.1.clone()), DraftOperation::Info { id: Some(id) })
            .unwrap()
            .is_null());
        assert_eq!(
            relay
                .apply((7, "another".into()), DraftOperation::Accept { id })
                .unwrap(),
            false
        );
        assert_eq!(
            relay
                .apply(scope.clone(), DraftOperation::Accept { id })
                .unwrap(),
            true
        );
        assert_eq!(
            relay
                .apply(scope.clone(), DraftOperation::Cancel { id })
                .unwrap(),
            true
        );
        assert_eq!(
            relay
                .apply(scope, DraftOperation::Chunk { id, index: 0 })
                .unwrap(),
            "초안"
        );
    }

    #[test]
    fn cancellation_before_acceptance_removes_the_transfer() {
        let relay = ChatWindowDrafts::default();
        let scope = (7, "workspace".into());
        let id = Uuid::new_v4();
        stash(&relay, &scope, id);
        assert_eq!(
            relay
                .apply(scope.clone(), DraftOperation::Cancel { id })
                .unwrap(),
            false
        );
        assert_eq!(
            relay.apply(scope, DraftOperation::Accept { id }).unwrap(),
            false
        );
    }

    #[test]
    fn a_quick_close_can_replace_the_draft_without_losing_the_original_receipt() {
        let relay = ChatWindowDrafts::default();
        let scope = (7, "workspace".into());
        let transfer = Uuid::new_v4();
        let returned = Uuid::new_v4();
        stash(&relay, &scope, transfer);
        relay
            .apply(scope.clone(), DraftOperation::Accept { id: transfer })
            .unwrap();
        stash(&relay, &scope, returned);
        assert_eq!(
            relay
                .apply(scope.clone(), DraftOperation::Accepted { id: transfer })
                .unwrap(),
            true
        );
        relay
            .apply(scope.clone(), DraftOperation::Finish { id: transfer })
            .unwrap();
        assert_eq!(
            relay
                .apply(scope, DraftOperation::Info { id: None })
                .unwrap()["id"],
            returned.to_string()
        );
    }
}

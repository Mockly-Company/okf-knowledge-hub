//! Private durable request identity. Never stores YAML, credentials or selection.
use super::shared::WorkspaceSourceRef;
use crate::error::{AppError, ErrorCode};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use uuid::Uuid;
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum RegistrationBase {
    #[default]
    Unknown,
    Missing,
    Existing {
        registration: Box<crate::settings::workspace_registry::WorkspaceRegistration>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangeBinding {
    #[serde(default)]
    pub registration_base: RegistrationBase,
    pub preview_id: Uuid,
    pub workspace_id: Uuid,
    pub source: WorkspaceSourceRef,
    pub base_commit: String,
    pub base_branch: String,
    pub digest: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ChangeStatus {
    Claimed,
    Unknown,
    Saved { commit: String },
    Failed { kind: String, message: String },
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangeRecord {
    #[serde(default)]
    pub registration_superseded: bool,
    pub binding: ChangeBinding,
    pub status: ChangeStatus,
    #[serde(default)]
    pub local_registration_complete: bool,
}
#[derive(Debug)]
pub enum Claim {
    Fresh,
    Existing(Box<ChangeRecord>),
}
pub struct SaveJournal {
    pub path: PathBuf,
}
impl SaveJournal {
    fn open(&self, create: bool) -> Result<Connection, AppError> {
        if create {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            match options.open(&self.path) {
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(unavailable()),
            }
        }
        let metadata = std::fs::symlink_metadata(&self.path).map_err(|_| unavailable())?;
        if !metadata.is_file() || metadata.file_type().is_symlink() {
            return Err(unavailable());
        }
        let flags = if create {
            OpenFlags::SQLITE_OPEN_READ_WRITE
        } else {
            OpenFlags::SQLITE_OPEN_READ_ONLY
        } | OpenFlags::SQLITE_OPEN_NOFOLLOW;
        // macOS /var and /tmp are aliases. Resolve the trusted storage parent,
        // but keep NOFOLLOW on the final database entry (including races).
        let parent = self
            .path
            .parent()
            .ok_or_else(unavailable)?
            .canonicalize()
            .map_err(|_| unavailable())?;
        let file = self.path.file_name().ok_or_else(unavailable)?;
        let db = Connection::open_with_flags(parent.join(file), flags).map_err(|error| {
            unavailable()
                .with_detail("journalStage", "open")
                .with_detail("sqliteCode", format!("{:?}", error.sqlite_error_code()))
        })?;
        db.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(|_| unavailable())?;
        has_table(&db)?;
        if create {
            db.execute_batch("PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS workspace_changes(account TEXT NOT NULL, request TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(account,request));").map_err(|error| unavailable().with_detail("journalStage", "schema").with_detail("sqliteCode", format!("{:?}", error.sqlite_error_code())))?;
        }
        Ok(db)
    }
    pub fn claim(
        &self,
        account: u64,
        request_id: Uuid,
        binding: &ChangeBinding,
    ) -> Result<Claim, AppError> {
        if account == 0
            || request_id.is_nil()
            || binding.preview_id.is_nil()
            || binding.workspace_id.is_nil()
        {
            return Err(unavailable());
        }
        let mut db = self.open(true)?;
        let transaction = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| unavailable())?;
        if let Some(record) = read_record(&transaction, account, request_id)? {
            if record.binding != *binding {
                return Err(AppError::new(
                    ErrorCode::WorkspaceChangedSincePreview,
                    "같은 요청 번호로 다른 변경을 저장할 수 없어요.",
                ));
            }
            transaction.commit().map_err(|_| unavailable())?;
            return Ok(Claim::Existing(Box::new(record)));
        }
        let count: i64 = transaction
            .query_row("SELECT COUNT(*) FROM workspace_changes", [], |row| {
                row.get(0)
            })
            .map_err(|_| unavailable())?;
        if count >= 10_000 {
            return Err(unavailable());
        }
        let record = ChangeRecord {
            registration_superseded: false,
            binding: binding.clone(),
            status: ChangeStatus::Claimed,
            local_registration_complete: false,
        };
        transaction
            .execute(
                "INSERT INTO workspace_changes(account,request,record) VALUES(?1,?2,?3)",
                params![
                    account.to_string(),
                    request_id.to_string(),
                    serde_json::to_string(&record).map_err(|_| unavailable())?
                ],
            )
            .map_err(|_| unavailable())?;
        transaction.commit().map_err(|_| unavailable())?;
        Ok(Claim::Fresh)
    }
    pub fn record(&self, account: u64, request_id: Uuid) -> Result<Option<ChangeRecord>, AppError> {
        if !self.path.try_exists().map_err(|_| unavailable())? {
            return Ok(None);
        }
        let db = self.open(false)?;
        read_record(&db, account, request_id)
    }
    pub fn finish(
        &self,
        account: u64,
        request_id: Uuid,
        status: ChangeStatus,
    ) -> Result<(), AppError> {
        let mut db = self.open(true)?;
        let transaction = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| unavailable())?;
        let mut record = read_record(&transaction, account, request_id)?.ok_or_else(unavailable)?;
        let allowed = record.status == status
            || matches!(
                (&record.status, &status),
                (
                    ChangeStatus::Claimed,
                    ChangeStatus::Unknown
                        | ChangeStatus::Saved { .. }
                        | ChangeStatus::Failed { .. }
                ) | (ChangeStatus::Unknown, ChangeStatus::Saved { .. })
            );
        if !allowed
            || matches!(&status, ChangeStatus::Saved { commit } if commit.len() != 40 || !commit.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err(unavailable());
        }
        record.status = status;
        transaction
            .execute(
                "UPDATE workspace_changes SET record=?3 WHERE account=?1 AND request=?2",
                params![
                    account.to_string(),
                    request_id.to_string(),
                    serde_json::to_string(&record).map_err(|_| unavailable())?
                ],
            )
            .map_err(|_| unavailable())?;
        transaction.commit().map_err(|_| unavailable())
    }
    #[cfg(test)]
    pub fn mark_registered(&self, account: u64, request_id: Uuid) -> Result<(), AppError> {
        self.mark_registration_complete(account, request_id, false)
    }
    pub fn mark_registration_complete(
        &self,
        account: u64,
        request_id: Uuid,
        superseded: bool,
    ) -> Result<(), AppError> {
        let mut db = self.open(true)?;
        let transaction = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| unavailable())?;
        let mut record = read_record(&transaction, account, request_id)?.ok_or_else(unavailable)?;
        if !matches!(record.status, ChangeStatus::Saved { .. }) {
            return Err(unavailable());
        }
        if record.local_registration_complete && record.registration_superseded != superseded {
            return Err(unavailable());
        }
        record.local_registration_complete = true;
        record.registration_superseded = superseded;
        transaction
            .execute(
                "UPDATE workspace_changes SET record=?3 WHERE account=?1 AND request=?2",
                params![
                    account.to_string(),
                    request_id.to_string(),
                    serde_json::to_string(&record).map_err(|_| unavailable())?
                ],
            )
            .map_err(|_| unavailable())?;
        transaction.commit().map_err(|_| unavailable())
    }
    pub fn pending(&self, account: u64) -> Result<Vec<(Uuid, ChangeRecord)>, AppError> {
        if !self.path.try_exists().map_err(|_| unavailable())? {
            return Ok(vec![]);
        }
        let db = self.open(false)?;
        if !has_table(&db)? {
            return Ok(vec![]);
        }
        let mut query = db
            .prepare(
                "SELECT request,record FROM workspace_changes WHERE account=?1 ORDER BY request",
            )
            .map_err(|_| unavailable())?;
        let rows = query
            .query_map([account.to_string()], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|_| unavailable())?;
        let mut pending = vec![];
        for row in rows {
            let (id, text) = row.map_err(|_| unavailable())?;
            let record: ChangeRecord = serde_json::from_str(&text).map_err(|_| unavailable())?;
            if matches!(record.status, ChangeStatus::Claimed | ChangeStatus::Unknown)
                || (matches!(record.status, ChangeStatus::Saved { .. })
                    && !record.local_registration_complete)
            {
                pending.push((Uuid::parse_str(&id).map_err(|_| unavailable())?, record));
            }
        }
        Ok(pending)
    }
}
fn read_record(
    db: &Connection,
    account: u64,
    request_id: Uuid,
) -> Result<Option<ChangeRecord>, AppError> {
    if !has_table(db)? {
        return Ok(None);
    }
    let text: Option<String> = db
        .query_row(
            "SELECT record FROM workspace_changes WHERE account=?1 AND request=?2",
            params![account.to_string(), request_id.to_string()],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| unavailable())?;
    text.map(|text| serde_json::from_str(&text).map_err(|_| unavailable()))
        .transpose()
}
fn has_table(db: &Connection) -> Result<bool, AppError> {
    let mut statement = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .map_err(|_| unavailable())?;
    let names = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|_| unavailable())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| unavailable())?;
    if names.iter().any(|name| name != "workspace_changes") {
        return Err(unavailable());
    }
    Ok(!names.is_empty())
}
fn unavailable() -> AppError {
    AppError::new(
        ErrorCode::LocalSettingsUnavailable,
        "저장 작업 기록을 확인하지 못했어요. 반영 여부를 확인해 주세요.",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn binding() -> ChangeBinding {
        ChangeBinding {
            registration_base: RegistrationBase::Missing,
            preview_id: Uuid::new_v4(),
            workspace_id: Uuid::new_v4(),
            source: WorkspaceSourceRef {
                repository_id: "R_SOURCE".into(),
                full_name: "team/source".into(),
            },
            base_commit: "a".repeat(40),
            base_branch: "main".into(),
            digest: "d".repeat(64),
        }
    }
    #[test]
    fn pending_recovery_is_account_scoped_and_hides_completed_or_failed_requests() {
        let root = tempfile::tempdir().unwrap();
        let journal = SaveJournal {
            path: root.path().join("operations.sqlite3"),
        };
        assert!(journal.pending(7).unwrap().is_empty());
        assert!(!journal.path.exists());
        let request = Uuid::new_v4();
        journal.claim(7, request, &binding()).unwrap();
        assert_eq!(journal.pending(7).unwrap().len(), 1);
        assert!(journal.pending(8).unwrap().is_empty());
        journal
            .finish(
                7,
                request,
                ChangeStatus::Saved {
                    commit: "c".repeat(40),
                },
            )
            .unwrap();
        assert_eq!(journal.pending(7).unwrap().len(), 1);
        journal.mark_registered(7, request).unwrap();
        assert!(journal.pending(7).unwrap().is_empty());
        let request = Uuid::new_v4();
        journal.claim(7, request, &binding()).unwrap();
        journal
            .finish(
                7,
                request,
                ChangeStatus::Failed {
                    kind: "denied".into(),
                    message: "denied".into(),
                },
            )
            .unwrap();
        assert!(journal.pending(7).unwrap().is_empty());
    }
    #[test]
    fn empty_database_left_before_first_claim_can_be_initialized_safely() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("operations.sqlite3");
        std::fs::File::create(&path).unwrap();
        let journal = SaveJournal { path };
        assert!(journal.record(7, Uuid::new_v4()).unwrap().is_none());
        assert!(journal.pending(7).unwrap().is_empty());
        assert!(matches!(
            journal.claim(7, Uuid::new_v4(), &binding()).unwrap(),
            Claim::Fresh
        ));
    }
    #[test]
    fn independent_connections_cannot_claim_the_same_write_twice() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("operations.sqlite3");
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let request = Uuid::new_v4();
        let binding = binding();
        let threads: Vec<_> = (0..2)
            .map(|_| {
                let path = path.clone();
                let barrier = barrier.clone();
                let binding = binding.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    matches!(
                        SaveJournal { path }.claim(7, request, &binding).unwrap(),
                        Claim::Fresh
                    )
                })
            })
            .collect();
        assert_eq!(
            threads
                .into_iter()
                .map(|thread| usize::from(thread.join().unwrap()))
                .sum::<usize>(),
            1
        );
    }
    #[cfg(unix)]
    #[test]
    fn never_follows_a_database_symlink() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("must-not-create.sqlite3");
        let path = root.path().join("operations.sqlite3");
        std::os::unix::fs::symlink(&target, &path).unwrap();
        assert!(SaveJournal { path }
            .claim(7, Uuid::new_v4(), &binding())
            .is_err());
        assert!(!target.exists());
    }
    #[test]
    fn duplicate_request_survives_restart_and_cannot_change_payload() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("operations.sqlite3");
        let journal = SaveJournal { path: path.clone() };
        let request = Uuid::new_v4();
        let binding = binding();
        assert!(journal.record(7, request).unwrap().is_none());
        assert!(!path.exists());
        assert!(matches!(
            journal.claim(7, request, &binding).unwrap(),
            Claim::Fresh
        ));
        let journal = SaveJournal { path };
        assert!(matches!(
            journal.claim(7, request, &binding).unwrap(),
            Claim::Existing(_)
        ));
        let mut changed = binding.clone();
        changed.digest = "e".repeat(64);
        assert!(journal.claim(7, request, &changed).is_err());
        assert!(journal.record(8, request).unwrap().is_none());
    }
    #[test]
    fn lost_response_never_becomes_an_automatic_retry() {
        let root = tempfile::tempdir().unwrap();
        let journal = SaveJournal {
            path: root.path().join("operations.sqlite3"),
        };
        let request = Uuid::new_v4();
        let binding = binding();
        journal.claim(7, request, &binding).unwrap();
        journal.finish(7, request, ChangeStatus::Unknown).unwrap();
        let Claim::Existing(record) = journal.claim(7, request, &binding).unwrap() else {
            panic!("must not claim another write");
        };
        assert_eq!(record.status, ChangeStatus::Unknown);
    }
    #[test]
    fn completed_request_returns_the_same_commit_and_cannot_be_replaced() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("operations.sqlite3");
        let journal = SaveJournal { path: path.clone() };
        let request = Uuid::new_v4();
        let binding = binding();
        journal.claim(7, request, &binding).unwrap();
        journal
            .finish(
                7,
                request,
                ChangeStatus::Saved {
                    commit: "c".repeat(40),
                },
            )
            .unwrap();
        let journal = SaveJournal { path };
        let Claim::Existing(record) = journal.claim(7, request, &binding).unwrap() else {
            panic!("must replay");
        };
        assert_eq!(
            record.status,
            ChangeStatus::Saved {
                commit: "c".repeat(40)
            }
        );
        assert!(journal
            .finish(
                7,
                request,
                ChangeStatus::Saved {
                    commit: "e".repeat(40)
                }
            )
            .is_err());
        assert!(journal.finish(7, request, ChangeStatus::Unknown).is_err());
    }
}

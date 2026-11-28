//! Device-local registration only. These records neither grant GitHub access nor
//! replace the shared definition; callers must revalidate the remote preview.
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::service::LocalSettingsStore;
use crate::error::{AppError, ErrorCode};
use crate::workspace::shared::WorkspaceSourceRef;

pub const WORKSPACE_REGISTRY_KEY: &str = "shared-workspace-registry";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceRegistration {
    pub workspace_id: Uuid,
    pub source: WorkspaceSourceRef,
    pub accepted_commit: String,
    pub accepted_config_fingerprint: String,
    pub accepted_target_fingerprint: String,
    #[serde(default)]
    pub legacy_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceRegistrySnapshot {
    pub schema_version: u32,
    pub registrations: Vec<WorkspaceRegistration>,
    pub active_workspace_id: Option<Uuid>,
    pub removed_legacy_ids: Vec<String>,
}

impl Default for WorkspaceRegistrySnapshot {
    fn default() -> Self {
        Self {
            schema_version: 1,
            registrations: Vec::new(),
            active_workspace_id: None,
            removed_legacy_ids: Vec::new(),
        }
    }
}

pub struct WorkspaceRegistry {
    store: Arc<dyn LocalSettingsStore>,
    transaction: Mutex<()>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RegistrationLookup {
    Registered(WorkspaceRegistration),
    Removed,
    Unregistered,
}

impl WorkspaceRegistry {
    pub fn new(store: Arc<dyn LocalSettingsStore>) -> Self {
        Self {
            store,
            transaction: Mutex::new(()),
        }
    }

    pub fn snapshot(&self) -> Result<WorkspaceRegistrySnapshot, AppError> {
        let Some(raw) = self.store.read(WORKSPACE_REGISTRY_KEY)? else {
            return Ok(WorkspaceRegistrySnapshot::default());
        };
        let snapshot: WorkspaceRegistrySnapshot = serde_json::from_str(&raw).map_err(|_| {
            registry_error("등록 정보를 읽지 못했어요. 기존 설정은 변경하지 않았어요.")
        })?;
        validate_snapshot(&snapshot)?;
        Ok(snapshot)
    }

    /// Accept only a server-revalidated, explicitly confirmed preview. This is
    /// local persistence, not the remote confirmation or authorization boundary.
    pub fn confirm_registration(&self, mut entry: WorkspaceRegistration) -> Result<(), AppError> {
        self.update(|snapshot| {
            if let Some(existing) = snapshot
                .registrations
                .iter_mut()
                .find(|existing| existing.workspace_id == entry.workspace_id)
            {
                if existing.source.repository_id != entry.source.repository_id {
                    return Err(registry_error(
                        "같은 워크스페이스 ID를 다른 저장소가 사용하고 있어요.",
                    ));
                }
                entry.legacy_ids.extend(existing.legacy_ids.iter().cloned());
                entry.legacy_ids.sort();
                entry.legacy_ids.dedup();
                *existing = entry.clone();
            } else {
                snapshot.registrations.push(entry.clone());
            }
            snapshot.removed_legacy_ids.retain(|id| {
                id != &entry.workspace_id.to_string() && !entry.legacy_ids.contains(id)
            });
            Ok(())
        })
    }
    /// A completed remote write may finish locally only against its captured
    /// registration. Return false when another explicit registration superseded it.
    pub(crate) fn confirm_saved_registration(
        &self,
        expected: Option<&WorkspaceRegistration>,
        mut next: WorkspaceRegistration,
    ) -> Result<bool, AppError> {
        let mut applied = false;
        self.update(|snapshot| {
            let current = snapshot
                .registrations
                .iter_mut()
                .find(|entry| entry.workspace_id == next.workspace_id);
            if let Some(current) = current {
                if current.source == next.source
                    && current.accepted_commit == next.accepted_commit
                    && current.accepted_config_fingerprint == next.accepted_config_fingerprint
                    && current.accepted_target_fingerprint == next.accepted_target_fingerprint
                {
                    applied = true;
                    return Ok(());
                }
                if expected != Some(current) {
                    return Ok(());
                }
                next.legacy_ids = current.legacy_ids.clone();
                *current = next.clone();
                applied = true;
            } else if expected.is_none()
                && !snapshot
                    .removed_legacy_ids
                    .contains(&next.workspace_id.to_string())
            {
                snapshot.registrations.push(next.clone());
                applied = true;
            }
            Ok(())
        })?;
        Ok(applied)
    }

    pub(crate) fn replace_source(
        &self,
        expected: &WorkspaceRegistration,
        mut next: WorkspaceRegistration,
    ) -> Result<(), AppError> {
        self.update(|snapshot| {
            if next.workspace_id != expected.workspace_id {
                return Err(registry_error("다른 워크스페이스는 별도로 가져와 주세요."));
            }
            let current = snapshot
                .registrations
                .iter_mut()
                .find(|entry| entry.workspace_id == expected.workspace_id)
                .filter(|entry| *entry == expected)
                .ok_or_else(|| registry_error("연결 정보가 변경됐어요. 다시 확인해 주세요."))?;
            next.legacy_ids = current.legacy_ids.clone();
            *current = next.clone();
            Ok(())
        })
    }
    pub(crate) fn remove_if(&self, expected: &WorkspaceRegistration) -> Result<(), AppError> {
        self.update(|snapshot| {
            let index = snapshot
                .registrations
                .iter()
                .position(|entry| entry == expected)
                .ok_or_else(|| registry_error("연결 정보가 변경됐어요. 다시 확인해 주세요."))?;
            let entry = snapshot.registrations.remove(index);
            snapshot.removed_legacy_ids.extend(entry.legacy_ids);
            snapshot
                .removed_legacy_ids
                .push(entry.workspace_id.to_string());
            snapshot.removed_legacy_ids.sort();
            snapshot.removed_legacy_ids.dedup();
            if snapshot.active_workspace_id == Some(entry.workspace_id) {
                snapshot.active_workspace_id = None;
            }
            Ok(())
        })
    }
    pub fn select(&self, id: Uuid) -> Result<(), AppError> {
        self.update(|snapshot| {
            if !snapshot
                .registrations
                .iter()
                .any(|entry| entry.workspace_id == id)
            {
                return Err(registry_error("등록된 워크스페이스를 선택해 주세요."));
            }
            snapshot.active_workspace_id = Some(id);
            Ok(())
        })
    }

    pub fn clear_selection(&self) -> Result<(), AppError> {
        self.update(|snapshot| {
            snapshot.active_workspace_id = None;
            Ok(())
        })
    }

    pub fn remove(&self, id: Uuid) -> Result<(), AppError> {
        self.update(|snapshot| {
            if let Some(index) = snapshot
                .registrations
                .iter()
                .position(|entry| entry.workspace_id == id)
            {
                let entry = snapshot.registrations.remove(index);
                snapshot.removed_legacy_ids.extend(entry.legacy_ids);
                snapshot.removed_legacy_ids.push(id.to_string());
                snapshot.removed_legacy_ids.sort();
                snapshot.removed_legacy_ids.dedup();
                if snapshot.active_workspace_id == Some(id) {
                    snapshot.active_workspace_id = None;
                }
            }
            Ok(())
        })
    }

    pub fn resolve_id(&self, id: &str) -> Result<Option<Uuid>, AppError> {
        Ok(match self.lookup_id(id)? {
            RegistrationLookup::Registered(entry) => Some(entry.workspace_id),
            RegistrationLookup::Removed | RegistrationLookup::Unregistered => None,
        })
    }

    pub fn lookup_id(&self, id: &str) -> Result<RegistrationLookup, AppError> {
        let snapshot = self.snapshot()?;
        let uuid = Uuid::parse_str(id).ok();
        if let Some(entry) = snapshot.registrations.into_iter().find(|entry| {
            uuid == Some(entry.workspace_id) || entry.legacy_ids.iter().any(|alias| alias == id)
        }) {
            return Ok(RegistrationLookup::Registered(entry));
        }
        if snapshot.removed_legacy_ids.iter().any(|removed| {
            removed == id || uuid.is_some_and(|uuid| Uuid::parse_str(removed).ok() == Some(uuid))
        }) {
            return Ok(RegistrationLookup::Removed);
        }
        Ok(RegistrationLookup::Unregistered)
    }

    fn update(
        &self,
        change: impl FnOnce(&mut WorkspaceRegistrySnapshot) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        let _transaction = self
            .transaction
            .lock()
            .map_err(|_| registry_error("워크스페이스 등록을 다시 시도해 주세요."))?;
        let mut snapshot = self.snapshot()?;
        let before = snapshot.clone();
        change(&mut snapshot)?;
        validate_snapshot(&snapshot)?;
        if snapshot == before {
            return Ok(());
        }
        let raw = serde_json::to_string(&snapshot)
            .map_err(|_| registry_error("워크스페이스 등록 정보를 저장하지 못했어요."))?;
        // State, selection and tombstones commit together. No legacy keys,
        // clones, credentials, or operation journals are changed here.
        self.store.write(WORKSPACE_REGISTRY_KEY, &raw)
    }
}

fn registry_error(message: &str) -> AppError {
    AppError::new(ErrorCode::LocalSettingsUnavailable, message)
}

fn validate_snapshot(snapshot: &WorkspaceRegistrySnapshot) -> Result<(), AppError> {
    if snapshot.schema_version != 1 {
        return Err(registry_error(
            "이 버전의 등록 정보는 지원하지 않아요. 앱을 업데이트해 주세요.",
        ));
    }
    let mut ids = BTreeSet::new();
    let mut sources = BTreeSet::new();
    let mut aliases = BTreeSet::new();
    for entry in &snapshot.registrations {
        let parts: Vec<_> = entry.source.full_name.split('/').collect();
        let valid_name = parts.len() == 2
            && parts.iter().all(|part| {
                !part.is_empty()
                    && *part != "."
                    && *part != ".."
                    && part
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
            });
        let hex = |value: &str, lengths: &[usize]| {
            lengths.contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
        };
        if entry.workspace_id.get_version_num() != 4
            || entry.workspace_id.get_variant() != uuid::Variant::RFC4122
            || entry.source.repository_id.trim().is_empty()
            || entry.source.repository_id.trim() != entry.source.repository_id
            || !valid_name
            || !hex(&entry.accepted_commit, &[40, 64])
            || !hex(&entry.accepted_config_fingerprint, &[64])
            || !hex(&entry.accepted_target_fingerprint, &[64])
            || !ids.insert(entry.workspace_id)
            || !sources.insert(&entry.source.repository_id)
        {
            return Err(registry_error(
                "워크스페이스 등록 정보가 올바르지 않거나 중복돼요.",
            ));
        }
        for alias in &entry.legacy_ids {
            if alias.trim().is_empty()
                || alias.trim() != alias
                || Uuid::parse_str(alias).is_ok()
                || !aliases.insert(alias)
                || snapshot.removed_legacy_ids.contains(alias)
            {
                return Err(registry_error(
                    "이전 워크스페이스 ID가 중복되거나 올바르지 않아요.",
                ));
            }
        }
        if snapshot
            .removed_legacy_ids
            .contains(&entry.workspace_id.to_string())
        {
            return Err(registry_error(
                "해제된 워크스페이스의 등록 정보를 확인해 주세요.",
            ));
        }
    }
    if snapshot
        .active_workspace_id
        .is_some_and(|id| !ids.contains(&id))
    {
        return Err(registry_error(
            "선택된 워크스페이스가 등록되어 있지 않아요.",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[derive(Default)]
    struct MemoryStore {
        values: Mutex<BTreeMap<String, String>>,
        fail_write: AtomicBool,
    }

    impl LocalSettingsStore for MemoryStore {
        fn read(&self, key: &str) -> Result<Option<String>, AppError> {
            Ok(self.values.lock().unwrap().get(key).cloned())
        }
        fn write(&self, key: &str, value: &str) -> Result<(), AppError> {
            if self.fail_write.load(Ordering::SeqCst) {
                return Err(AppError::new(
                    ErrorCode::LocalSettingsUnavailable,
                    "fixture write failure",
                ));
            }
            self.values.lock().unwrap().insert(key.into(), value.into());
            Ok(())
        }
        fn remove(&self, key: &str) -> Result<(), AppError> {
            self.values.lock().unwrap().remove(key);
            Ok(())
        }
    }

    fn registration(id: Uuid, repo_id: &str, alias: &str) -> WorkspaceRegistration {
        WorkspaceRegistration {
            workspace_id: id,
            source: WorkspaceSourceRef {
                repository_id: repo_id.into(),
                full_name: "acme/docs".into(),
            },
            accepted_commit: "a".repeat(40),
            accepted_config_fingerprint: "b".repeat(64),
            accepted_target_fingerprint: "c".repeat(64),
            legacy_ids: vec![alias.into()],
        }
    }

    #[test]
    fn confirmation_persists_one_registry_record_without_rewriting_legacy_settings() {
        let store = Arc::new(MemoryStore::default());
        store.write("hub-workspaces", "legacy bytes").unwrap();
        store
            .write("current-workspace-path", "/personal/clone")
            .unwrap();
        let registry = WorkspaceRegistry::new(store.clone());
        assert!(registry.snapshot().unwrap().registrations.is_empty());
        assert!(store.read(WORKSPACE_REGISTRY_KEY).unwrap().is_none());
        let id = Uuid::new_v4();
        let entry = registration(id, "R_docs", "PVT_old");
        registry.confirm_registration(entry.clone()).unwrap();
        registry.confirm_registration(entry.clone()).unwrap();
        registry.select(id).unwrap();
        let reopened = WorkspaceRegistry::new(store.clone());
        assert_eq!(reopened.snapshot().unwrap().registrations, vec![entry]);
        assert_eq!(reopened.snapshot().unwrap().active_workspace_id, Some(id));
        assert_eq!(reopened.resolve_id("PVT_old").unwrap(), Some(id));
        assert_eq!(
            store.read("hub-workspaces").unwrap().as_deref(),
            Some("legacy bytes")
        );
        assert_eq!(
            store.read("current-workspace-path").unwrap().as_deref(),
            Some("/personal/clone")
        );
    }

    #[test]
    fn explicit_source_replacement_preserves_identity_aliases_and_selection_but_rejects_stale_state(
    ) {
        let registry = WorkspaceRegistry::new(Arc::new(MemoryStore::default()));
        let id = Uuid::new_v4();
        let old = registration(id, "R_old", "legacy");
        registry.confirm_registration(old.clone()).unwrap();
        registry.select(id).unwrap();
        let mut next = old.clone();
        next.source.repository_id = "R_new".into();
        next.source.full_name = "acme/new".into();
        next.legacy_ids.clear();
        registry.replace_source(&old, next).unwrap();
        let current = registry.snapshot().unwrap();
        assert_eq!(current.active_workspace_id, Some(id));
        assert_eq!(current.registrations[0].legacy_ids, ["legacy"]);
        assert!(registry.replace_source(&old, old.clone()).is_err());
        assert_eq!(registry.snapshot().unwrap(), current);
        let mut different = current.registrations[0].clone();
        different.workspace_id = Uuid::new_v4();
        assert!(registry
            .replace_source(&current.registrations[0], different)
            .is_err());
        registry.remove_if(&current.registrations[0]).unwrap();
        assert!(matches!(
            registry.lookup_id("legacy").unwrap(),
            RegistrationLookup::Removed
        ));
        assert!(registry
            .replace_source(&current.registrations[0], old)
            .is_err());
    }

    #[test]
    fn conflicts_cannot_replace_identity_or_steal_an_alias() {
        let store = Arc::new(MemoryStore::default());
        let registry = WorkspaceRegistry::new(store);
        let id = Uuid::new_v4();
        let entry = registration(id, "R_docs", "PVT_old");
        registry.confirm_registration(entry.clone()).unwrap();
        let before = registry.snapshot().unwrap();
        assert!(registry
            .confirm_registration(registration(id, "R_fork", "PVT_other"))
            .is_err());
        assert!(registry
            .confirm_registration(registration(Uuid::new_v4(), "R_other", "PVT_old"))
            .is_err());
        assert!(registry
            .confirm_registration(registration(Uuid::new_v4(), "R_docs", "PVT_other"))
            .is_err());
        assert_eq!(registry.snapshot().unwrap(), before);
    }

    #[test]
    fn unregister_preserves_other_entries_and_prevents_legacy_resurrection_after_restart() {
        let store = Arc::new(MemoryStore::default());
        store.write("hub-workspaces", "legacy bytes").unwrap();
        let registry = WorkspaceRegistry::new(store.clone());
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        registry
            .confirm_registration(registration(first, "R_one", "repo:acme/one"))
            .unwrap();
        registry
            .confirm_registration(registration(second, "R_two", "PVT_two"))
            .unwrap();
        registry.select(first).unwrap();
        registry.remove(first).unwrap();
        let reopened = WorkspaceRegistry::new(store.clone());
        let snapshot = reopened.snapshot().unwrap();
        assert_eq!(snapshot.registrations.len(), 1);
        assert_eq!(snapshot.registrations[0].workspace_id, second);
        assert_eq!(snapshot.active_workspace_id, None);
        assert!(snapshot
            .removed_legacy_ids
            .contains(&"repo:acme/one".into()));
        assert_eq!(reopened.resolve_id("repo:acme/one").unwrap(), None);
        assert_eq!(reopened.resolve_id("PVT_two").unwrap(), Some(second));
        assert_eq!(
            store.read("hub-workspaces").unwrap().as_deref(),
            Some("legacy bytes")
        );
    }

    #[test]
    fn failed_save_preserves_both_selection_and_registrations() {
        let store = Arc::new(MemoryStore::default());
        let registry = WorkspaceRegistry::new(store.clone());
        let id = Uuid::new_v4();
        registry
            .confirm_registration(registration(id, "R_docs", "PVT_old"))
            .unwrap();
        registry.select(id).unwrap();
        let before = registry.snapshot().unwrap();
        store.fail_write.store(true, Ordering::SeqCst);
        assert!(registry.remove(id).is_err());
        assert_eq!(registry.snapshot().unwrap(), before);
    }

    #[test]
    fn corrupted_or_future_registry_is_not_replaced_with_empty_state() {
        let store = Arc::new(MemoryStore::default());
        let registry = WorkspaceRegistry::new(store.clone());
        for raw in [
            "broken",
            r#"{"schemaVersion":2,"registrations":[],"activeWorkspaceId":null,"removedLegacyIds":[]}"#,
        ] {
            store.write(WORKSPACE_REGISTRY_KEY, raw).unwrap();
            assert!(registry.snapshot().is_err());
            assert!(registry
                .confirm_registration(registration(Uuid::new_v4(), "R_docs", "PVT_old"))
                .is_err());
            assert_eq!(
                store.read(WORKSPACE_REGISTRY_KEY).unwrap().as_deref(),
                Some(raw)
            );
        }
    }

    #[test]
    fn a_confirmed_rename_preserves_identity_and_old_aliases() {
        let store = Arc::new(MemoryStore::default());
        let registry = WorkspaceRegistry::new(store);
        let id = Uuid::new_v4();
        registry
            .confirm_registration(registration(id, "R_docs", "PVT_old"))
            .unwrap();
        registry.select(id).unwrap();
        let mut renamed = registration(id, "R_docs", "repo:new-org/new-docs");
        renamed.source.full_name = "new-org/new-docs".into();
        registry.confirm_registration(renamed).unwrap();
        assert_eq!(registry.snapshot().unwrap().registrations.len(), 1);
        assert_eq!(registry.snapshot().unwrap().active_workspace_id, Some(id));
        assert_eq!(registry.resolve_id("PVT_old").unwrap(), Some(id));
        assert_eq!(
            registry.resolve_id("repo:new-org/new-docs").unwrap(),
            Some(id)
        );
    }

    #[test]
    fn invalid_registration_or_selection_never_creates_a_registry() {
        let store = Arc::new(MemoryStore::default());
        let registry = WorkspaceRegistry::new(store.clone());
        assert!(registry.select(Uuid::new_v4()).is_err());
        for field in ["uuid", "source", "commit", "fingerprint", "alias"] {
            let mut entry = registration(Uuid::new_v4(), "R_docs", "PVT_old");
            match field {
                "uuid" => entry.workspace_id = Uuid::nil(),
                "source" => entry.source.full_name = "../outside".into(),
                "commit" => entry.accepted_commit = "main".into(),
                "fingerprint" => entry.accepted_target_fingerprint.clear(),
                _ => entry.legacy_ids = vec![Uuid::new_v4().to_string()],
            }
            assert!(registry.confirm_registration(entry).is_err(), "{field}");
        }
        assert!(store.read(WORKSPACE_REGISTRY_KEY).unwrap().is_none());
    }

    #[test]
    fn removing_an_inactive_registration_does_not_change_the_active_one() {
        let store = Arc::new(MemoryStore::default());
        let registry = WorkspaceRegistry::new(store);
        let active = Uuid::new_v4();
        let other = Uuid::new_v4();
        registry
            .confirm_registration(registration(active, "R_active", "PVT_active"))
            .unwrap();
        registry
            .confirm_registration(registration(other, "R_other", "PVT_other"))
            .unwrap();
        registry.select(active).unwrap();
        registry.remove(other).unwrap();
        assert_eq!(
            registry.snapshot().unwrap().active_workspace_id,
            Some(active)
        );
    }

    #[test]
    fn saved_registration_is_compare_and_swap_and_never_resurrects_removals() {
        let registry = WorkspaceRegistry::new(Arc::new(MemoryStore::default()));
        let id = Uuid::new_v4();
        let base = registration(id, "R_docs", "PVT_old");
        registry.confirm_registration(base.clone()).unwrap();
        registry.select(id).unwrap();
        let mut saved = base.clone();
        saved.accepted_commit = "c".repeat(40);
        assert!(registry
            .confirm_saved_registration(Some(&base), saved.clone())
            .unwrap());
        assert!(registry
            .confirm_saved_registration(Some(&base), saved.clone())
            .unwrap());
        let mut newer = saved.clone();
        newer.accepted_commit = "d".repeat(40);
        registry.confirm_registration(newer.clone()).unwrap();
        assert!(!registry
            .confirm_saved_registration(Some(&base), saved.clone())
            .unwrap());
        assert_eq!(registry.snapshot().unwrap().registrations, [newer]);
        assert_eq!(registry.snapshot().unwrap().active_workspace_id, Some(id));
        registry.remove(id).unwrap();
        assert!(!registry.confirm_saved_registration(None, saved).unwrap());
        assert!(registry.snapshot().unwrap().registrations.is_empty());
    }
    #[test]
    fn explicit_removal_blocks_legacy_alias_resolution() {
        let store = Arc::new(MemoryStore::default());
        let registry = WorkspaceRegistry::new(store.clone());
        let id = Uuid::new_v4();
        registry
            .confirm_registration(registration(id, "R_docs", "PVT_old"))
            .unwrap();
        assert!(matches!(
            registry.lookup_id("PVT_old").unwrap(),
            RegistrationLookup::Registered(_)
        ));
        registry.remove(id).unwrap();
        let reopened = WorkspaceRegistry::new(store);
        for removed in [
            "PVT_old".into(),
            id.to_string(),
            id.to_string().to_uppercase(),
        ] {
            assert_eq!(
                reopened.lookup_id(&removed).unwrap(),
                RegistrationLookup::Removed
            );
        }
        assert_eq!(
            reopened.lookup_id("PVT_never_registered").unwrap(),
            RegistrationLookup::Unregistered
        );
    }
}

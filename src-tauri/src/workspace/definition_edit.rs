//! In-memory editing only. This module has no settings, credentials or GitHub writer.

use super::{
    management::RegistrationAuthority,
    model::*,
    shared::{ResolvedSharedWorkspace, WorkspaceSourceRef},
};
use crate::{
    auth::ports::{Clock, SystemClock},
    error::{AppError, ErrorCode},
};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_yaml_ng::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};
use uuid::Uuid;

const TTL_SECONDS: i64 = 600;
const MAX_SESSIONS: usize = 128;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum RepositoryUse {
    Document,
    Code,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RepositorySelection {
    pub repository: GithubRepositoryRef,
    pub uses: Vec<RepositoryUse>,
    pub folder_rules: Vec<FolderScopeRule>,
    pub code_entries: Vec<LinkedRepository>,
    pub document_extra: IndexMap<String, Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceEditDraft {
    pub repositories: Vec<RepositorySelection>,
    pub projects: Vec<GithubProjectRef>,
    pub default_project_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEditSession {
    pub reconfirmation_required: bool,
    pub draft_id: Uuid,
    pub workspace_id: Uuid,
    pub workspace_name: String,
    pub mode: &'static str,
    pub source: WorkspaceSourceRef,
    pub base_commit: String,
    pub base_config_fingerprint: Option<String>,
    pub expires_at_unix: i64,
    pub revision: u64,
    pub initial_draft: WorkspaceEditDraft,
    pub draft: WorkspaceEditDraft,
}

#[derive(Debug, Clone, Serialize)]
pub struct SchemaVersionChange {
    pub from: u32,
    pub to: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceChangePreview {
    pub reconfirmation_required: bool,
    pub preview_id: Uuid,
    pub draft_id: Uuid,
    pub revision: u64,
    pub workspace_id: Uuid,
    pub mode: &'static str,
    pub source: WorkspaceSourceRef,
    pub base_commit: String,
    pub expires_at_unix: i64,
    pub base_branch: String,
    pub proposed_digest: String,
    pub schema_version_change: Option<SchemaVersionChange>,
    pub initial_draft: WorkspaceEditDraft,
    pub draft: WorkspaceEditDraft,
}
pub(crate) struct WriteReservation {
    pub preview: WorkspaceChangePreview,
    pub payload: String,
    pub base_config_fingerprint: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkspaceEditTarget {
    #[serde(rename_all = "camelCase")]
    Existing { workspace_id: String },
    #[serde(rename_all = "camelCase")]
    Latest {
        workspace_id: String,
        commit: String,
    },
    New {
        source: WorkspaceSourceRef,
        name: String,
    },
}

struct PendingEdit {
    authority: RegistrationAuthority,
    session: WorkspaceEditSession,
    // Unsanitized source never crosses the public DTO boundary. The later save
    // service must patch this original, not reconstruct YAML from display rows.
    _baseline_yaml: Option<String>,
    preview: Option<(WorkspaceChangePreview, String)>,
    base_branch: String,
    saving: Option<Uuid>,
}
pub struct WorkspaceEditSessions {
    clock: Arc<dyn Clock>,
    sessions: Mutex<HashMap<Uuid, PendingEdit>>,
}
impl Default for WorkspaceEditSessions {
    fn default() -> Self {
        Self::new(Arc::new(SystemClock))
    }
}
fn invalid(message: &str) -> AppError {
    AppError::new(ErrorCode::WorkspaceInvalid, message)
}
fn stale() -> AppError {
    AppError::new(
        ErrorCode::WorkspaceChangedSincePreview,
        "편집 초안이 만료되었거나 변경됐어요. 다시 열어 주세요.",
    )
}

impl WorkspaceEditDraft {
    fn from_workspace(
        workspace: &ResolvedSharedWorkspace,
        original: &WorkspaceDocument,
    ) -> Result<Self, AppError> {
        // Convert only the in-memory editing view; never migrate the source file here.
        let source = GithubRepositoryRef {
            id: workspace.source_repository.repository_id.clone(),
            full_name: workspace.source_repository.full_name.clone(),
            extra: Default::default(),
        };
        let document = original.to_v2_for_editing(&source)?;
        let mut repositories: Vec<RepositorySelection> = document
            .config
            .documents
            .repositories
            .into_iter()
            .map(|mut scope| -> Result<RepositorySelection, AppError> {
                scope.repository.extra.clear();
                let mut rules = scope.rules.unwrap_or_default();
                for rule in &mut rules {
                    rule.path = document_scopes::normalized_path(&rule.path)
                        .ok_or_else(|| invalid("문서 폴더 경로를 확인해 주세요."))?;
                    rule.extra.clear();
                }
                Ok(RepositorySelection {
                    repository: scope.repository,
                    uses: vec![RepositoryUse::Document],
                    folder_rules: rules,
                    code_entries: vec![],
                    document_extra: Default::default(),
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        for mut code in original.config.repositories.clone() {
            code.extra.clear();
            code.github.extra.clear();
            if let Some(row) = repositories
                .iter_mut()
                .find(|r| r.repository.id == code.github.id)
            {
                if !row.uses.contains(&RepositoryUse::Code) {
                    row.uses.push(RepositoryUse::Code);
                }
                row.code_entries.push(code.clone());
            } else {
                repositories.push(RepositorySelection {
                    repository: code.github.clone(),
                    uses: vec![RepositoryUse::Code],
                    folder_rules: vec![FolderScopeRule {
                        path: ".".into(),
                        action: FolderScopeAction::Include,
                        extra: Default::default(),
                    }],
                    code_entries: vec![code.clone()],
                    document_extra: Default::default(),
                });
            }
        }
        let mut projects = original
            .config
            .github
            .as_ref()
            .map(|github| github.all_projects())
            .unwrap_or_default();
        for project in &mut projects {
            project.extra.clear();
        }
        Ok(Self {
            repositories,
            projects,
            default_project_id: workspace.default_project_id.clone(),
        })
    }

    fn normalize(&mut self, initial: &Self) -> Result<(), AppError> {
        if self.repositories.len() > 500 || self.projects.len() > 500 {
            return Err(invalid("선택 항목이 너무 많아요."));
        }
        let mut ids = HashSet::new();
        for row in &mut self.repositories {
            if row.repository.id.trim().is_empty()
                || row.repository.full_name.trim().is_empty()
                || !ids.insert(row.repository.id.clone())
            {
                return Err(invalid("저장소 식별자가 없거나 중복돼요."));
            }
            let mut uses = HashSet::new();
            row.uses.retain(|r| uses.insert(*r));
            if let Some(old) = initial
                .repositories
                .iter()
                .find(|r| r.repository.id == row.repository.id)
            {
                if row.repository != old.repository
                    || row.code_entries != old.code_entries
                    || row.document_extra != old.document_extra
                {
                    return Err(invalid(
                        "기존 저장소의 식별 정보와 추가 설정은 초안에서 바꿀 수 없어요.",
                    ));
                }
            } else if !row.code_entries.is_empty()
                || !row.document_extra.is_empty()
                || !row.repository.extra.is_empty()
            {
                return Err(invalid("새 저장소의 추가 설정을 임의로 지정할 수 없어요."));
            }
            if row.folder_rules.len() > 1000 {
                return Err(invalid("문서 폴더 규칙이 너무 많아요."));
            }
            let mut paths = HashSet::new();
            for rule in &mut row.folder_rules {
                if !rule.extra.is_empty() {
                    return Err(invalid("폴더 규칙의 추가 설정은 초안에서 바꿀 수 없어요."));
                }
                rule.path = document_scopes::normalized_path(&rule.path)
                    .ok_or_else(|| invalid("문서 폴더 경로를 확인해 주세요."))?;
                if !paths.insert(rule.path.clone()) {
                    return Err(invalid("같은 폴더의 규칙이 중복돼요."));
                }
            }
        }
        let mut ids = HashSet::new();
        for project in &self.projects {
            if project.id.trim().is_empty()
                || project.owner.trim().is_empty()
                || project.number == 0
                || !ids.insert(project.id.clone())
            {
                return Err(invalid("보드 식별자가 없거나 중복돼요."));
            }
            if let Some(old) = initial.projects.iter().find(|p| p.id == project.id) {
                if old != project {
                    return Err(invalid(
                        "기존 보드의 식별 정보와 추가 설정은 초안에서 바꿀 수 없어요.",
                    ));
                }
            } else if !project.extra.is_empty() {
                return Err(invalid("새 보드의 추가 설정을 임의로 지정할 수 없어요."));
            }
        }
        if self
            .default_project_id
            .as_ref()
            .is_some_and(|id| !ids.contains(id))
        {
            return Err(invalid("기본 보드는 선택한 보드 중에서 골라 주세요."));
        }
        // Incomplete choices are permitted while moving between steps. Saving will
        // require validation and re-verification in a later, separate operation.
        Ok(())
    }
}

impl WorkspaceEditSessions {
    pub(crate) fn reserve_write(
        &self,
        id: Uuid,
        authority: RegistrationAuthority,
        request: Uuid,
    ) -> Result<WriteReservation, AppError> {
        let payload = self.prepared_payload(id, authority)?;
        let mut sessions = self.sessions.lock().map_err(|_| stale())?;
        let pending = sessions
            .values_mut()
            .find(|pending| {
                pending.authority == authority
                    && pending
                        .preview
                        .as_ref()
                        .is_some_and(|(preview, _)| preview.preview_id == id)
            })
            .ok_or_else(stale)?;
        if pending.saving.is_some() || request.is_nil() {
            return Err(stale());
        }
        let preview = pending.preview.as_ref().ok_or_else(stale)?.0.clone();
        if self.clock.now_unix() >= preview.expires_at_unix {
            return Err(stale());
        }
        pending.saving = Some(request);
        Ok(WriteReservation {
            preview,
            payload,
            base_config_fingerprint: pending.session.base_config_fingerprint.clone(),
        })
    }
    pub(crate) fn check_reserved(
        &self,
        id: Uuid,
        authority: RegistrationAuthority,
        request: Uuid,
    ) -> Result<(), AppError> {
        self.prepared_payload(id, authority)?;
        let sessions = self.sessions.lock().map_err(|_| stale())?;
        if !sessions.values().any(|pending| {
            pending.authority == authority
                && pending.saving == Some(request)
                && pending
                    .preview
                    .as_ref()
                    .is_some_and(|(preview, _)| preview.preview_id == id)
        }) {
            return Err(stale());
        }
        Ok(())
    }
    pub(crate) fn release_request(
        &self,
        authority: RegistrationAuthority,
        request: Uuid,
    ) -> Result<(), AppError> {
        for pending in self.sessions.lock().map_err(|_| stale())?.values_mut() {
            if pending.authority == authority && pending.saving == Some(request) {
                pending.saving = None;
                pending.preview = None;
            }
        }
        Ok(())
    }
    pub(crate) fn prepare(
        &self,
        id: Uuid,
        authority: RegistrationAuthority,
        revision: u64,
    ) -> Result<WorkspaceChangePreview, AppError> {
        let mut sessions = self.sessions.lock().map_err(|_| stale())?;
        let pending = sessions.get_mut(&id).ok_or_else(stale)?;
        let now = self.clock.now_unix();
        if pending.saving.is_some()
            || pending.authority != authority
            || now < 0
            || now >= pending.session.expires_at_unix
            || pending.session.revision != revision
        {
            return Err(stale());
        }
        pending.preview = None;
        if pending
            .session
            .draft
            .repositories
            .iter()
            .any(|row| row.uses.is_empty())
        {
            return Err(invalid("모든 저장소의 용도를 선택해 주세요."));
        }
        if pending.session.mode == "existing"
            && pending.session.draft == pending.session.initial_draft
        {
            return Err(invalid("변경한 내용이 없어요."));
        }
        let candidate = super::definition_payload::build_yaml(
            &pending.session,
            pending._baseline_yaml.as_deref(),
        )?;
        let preview = WorkspaceChangePreview {
            reconfirmation_required: pending.session.reconfirmation_required,
            preview_id: Uuid::new_v4(),
            draft_id: id,
            revision,
            workspace_id: pending.session.workspace_id,
            mode: pending.session.mode,
            source: pending.session.source.clone(),
            base_commit: pending.session.base_commit.clone(),
            base_branch: pending.base_branch.clone(),
            expires_at_unix: pending
                .session
                .expires_at_unix
                .min(now.saturating_add(TTL_SECONDS)),
            proposed_digest: format!("{:x}", Sha256::digest(candidate.as_bytes())),
            schema_version_change: pending
                ._baseline_yaml
                .as_deref()
                .map(WorkspaceDocument::parse_for_editing)
                .transpose()?
                .filter(|document| document.config.schema_version != 2)
                .map(|document| SchemaVersionChange {
                    from: document.config.schema_version,
                    to: 2,
                }),
            initial_draft: pending.session.initial_draft.clone(),
            draft: pending.session.draft.clone(),
        };
        pending.preview = Some((preview.clone(), candidate));
        drop(sessions);
        self.prepared_payload(preview.preview_id, authority)?;
        Ok(preview)
    }
    /// Server-side save input; never exposed through a Tauri/MCP DTO.
    pub(crate) fn prepared_payload(
        &self,
        id: Uuid,
        authority: RegistrationAuthority,
    ) -> Result<String, AppError> {
        let sessions = self.sessions.lock().map_err(|_| stale())?;
        let now = self.clock.now_unix();
        let pending = sessions
            .values()
            .find(|pending| {
                pending.authority == authority
                    && pending
                        .preview
                        .as_ref()
                        .is_some_and(|(preview, _)| preview.preview_id == id)
            })
            .ok_or_else(stale)?;
        let (preview, payload) = pending.preview.as_ref().ok_or_else(stale)?;
        if now < 0
            || now >= preview.expires_at_unix
            || now >= pending.session.expires_at_unix
            || preview.revision != pending.session.revision
            || preview.draft != pending.session.draft
            || preview.proposed_digest != format!("{:x}", Sha256::digest(payload.as_bytes()))
        {
            return Err(stale());
        }
        Ok(payload.clone())
    }
    pub(crate) fn new(clock: Arc<dyn Clock>) -> Self {
        Self {
            clock,
            sessions: Mutex::new(HashMap::new()),
        }
    }
    pub(crate) fn begin_existing(
        &self,
        authority: RegistrationAuthority,
        workspace: &ResolvedSharedWorkspace,
        baseline_yaml: String,
    ) -> Result<WorkspaceEditSession, AppError> {
        if workspace.provenance.freshness != "live" {
            return Err(stale());
        }
        let original = WorkspaceDocument::parse_for_editing(&baseline_yaml)?;
        if original.config.workspace.id != workspace.id
            || super::shared_source::configuration_fingerprint(
                &baseline_yaml,
                workspace.rules.as_ref(),
            )? != workspace.config_fingerprint
        {
            return Err(stale());
        }
        let draft = WorkspaceEditDraft::from_workspace(workspace, &original)?;
        self.insert(
            authority,
            WorkspaceEditSession {
                reconfirmation_required: false,
                draft_id: Uuid::new_v4(),
                workspace_id: workspace.id,
                workspace_name: workspace.name.clone(),
                mode: "existing",
                source: workspace.source_repository.clone(),
                base_commit: workspace.provenance.commit.clone(),
                base_config_fingerprint: Some(workspace.config_fingerprint.clone()),
                expires_at_unix: 0,
                revision: 0,
                initial_draft: draft.clone(),
                draft,
            },
            Some(baseline_yaml),
            workspace.provenance.branch.clone(),
        )
    }
    pub(crate) fn begin_latest(
        &self,
        authority: RegistrationAuthority,
        workspace: &ResolvedSharedWorkspace,
        baseline_yaml: String,
        accepted_fingerprint: String,
    ) -> Result<WorkspaceEditSession, AppError> {
        let session = self.begin_existing(authority, workspace, baseline_yaml)?;
        let mut sessions = self.sessions.lock().map_err(|_| stale())?;
        let pending = sessions.get_mut(&session.draft_id).ok_or_else(stale)?;
        pending.session.base_config_fingerprint = Some(accepted_fingerprint);
        pending.session.reconfirmation_required = true;
        Ok(pending.session.clone())
    }
    pub(crate) fn begin_new(
        &self,
        authority: RegistrationAuthority,
        source: WorkspaceSourceRef,
        name: String,
        base_commit: String,
        base_branch: String,
    ) -> Result<WorkspaceEditSession, AppError> {
        if name.trim().is_empty() || name.len() > 200 {
            return Err(invalid("워크스페이스 이름을 확인해 주세요."));
        }
        self.insert(
            authority,
            WorkspaceEditSession {
                reconfirmation_required: false,
                draft_id: Uuid::new_v4(),
                workspace_id: Uuid::new_v4(),
                workspace_name: name.trim().into(),
                mode: "new",
                source,
                base_commit,
                base_config_fingerprint: None,
                expires_at_unix: 0,
                revision: 0,
                initial_draft: Default::default(),
                draft: Default::default(),
            },
            None,
            base_branch,
        )
    }
    fn insert(
        &self,
        authority: RegistrationAuthority,
        mut session: WorkspaceEditSession,
        baseline_yaml: Option<String>,
        base_branch: String,
    ) -> Result<WorkspaceEditSession, AppError> {
        let now = self.clock.now_unix();
        session.expires_at_unix = now
            .checked_add(TTL_SECONDS)
            .filter(|_| now >= 0)
            .ok_or_else(stale)?;
        if base_branch.is_empty()
            || base_branch.chars().any(char::is_control)
            || session.base_commit.len() != 40
            || !session.base_commit.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(invalid("기준 커밋을 확인해 주세요."));
        }
        let mut sessions = self.sessions.lock().map_err(|_| stale())?;
        sessions.retain(|_, s| s.session.expires_at_unix > now);
        if sessions.len() >= MAX_SESSIONS {
            return Err(invalid(
                "열린 편집 초안이 너무 많아요. 기존 초안을 닫아 주세요.",
            ));
        }
        sessions.insert(
            session.draft_id,
            PendingEdit {
                authority,
                session: session.clone(),
                _baseline_yaml: baseline_yaml,
                preview: None,
                base_branch,
                saving: None,
            },
        );
        Ok(session)
    }
    fn access<T>(
        &self,
        id: Uuid,
        authority: RegistrationAuthority,
        apply: impl FnOnce(&mut WorkspaceEditSession) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        let mut sessions = self.sessions.lock().map_err(|_| stale())?;
        let now = self.clock.now_unix();
        if !sessions.get(&id).is_some_and(|p| {
            p.authority == authority && now >= 0 && now < p.session.expires_at_unix
        }) {
            sessions.remove(&id);
            return Err(stale());
        }
        apply(&mut sessions.get_mut(&id).ok_or_else(stale)?.session)
    }
    pub(crate) fn read(
        &self,
        id: Uuid,
        authority: RegistrationAuthority,
    ) -> Result<WorkspaceEditSession, AppError> {
        self.access(id, authority, |session| Ok(session.clone()))
    }
    pub(crate) fn update(
        &self,
        id: Uuid,
        authority: RegistrationAuthority,
        revision: u64,
        mut draft: WorkspaceEditDraft,
    ) -> Result<WorkspaceEditSession, AppError> {
        let mut sessions = self.sessions.lock().map_err(|_| stale())?;
        let pending = sessions.get_mut(&id).ok_or_else(stale)?;
        if pending.authority != authority
            || pending.saving.is_some()
            || self.clock.now_unix() < 0
            || self.clock.now_unix() >= pending.session.expires_at_unix
        {
            return Err(stale());
        }
        let session = &mut pending.session;
        if session.revision != revision {
            return Err(stale());
        }
        draft.normalize(&session.initial_draft)?;
        let next = session.revision.checked_add(1).ok_or_else(stale)?;
        session.draft = draft;
        session.revision = next;
        let result = session.clone();
        pending.preview = None;
        Ok(result)
    }
    pub(crate) fn cancel(
        &self,
        id: Uuid,
        authority: RegistrationAuthority,
    ) -> Result<bool, AppError> {
        let mut sessions = self.sessions.lock().map_err(|_| stale())?;
        let pending = sessions.get(&id).ok_or_else(stale)?;
        let now = self.clock.now_unix();
        if pending.authority != authority
            || pending.saving.is_some()
            || now < 0
            || now >= pending.session.expires_at_unix
        {
            return Err(stale());
        }
        Ok(sessions.remove(&id).is_some())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicI64, Ordering};
    struct TestClock(AtomicI64);
    impl Clock for TestClock {
        fn now_unix(&self) -> i64 {
            self.0.load(Ordering::SeqCst)
        }
    }
    fn source() -> WorkspaceSourceRef {
        WorkspaceSourceRef {
            repository_id: "R_SOURCE".into(),
            full_name: "team/source".into(),
        }
    }
    fn authority() -> RegistrationAuthority {
        RegistrationAuthority {
            account_id: 7,
            auth_generation: 4,
        }
    }
    fn setup() -> (WorkspaceEditSessions, Arc<TestClock>, WorkspaceEditSession) {
        let clock = Arc::new(TestClock(AtomicI64::new(1000)));
        let store = WorkspaceEditSessions::new(clock.clone());
        let session = store
            .begin_new(
                authority(),
                source(),
                "Team".into(),
                "a".repeat(40),
                "main".into(),
            )
            .unwrap();
        (store, clock, session)
    }
    #[test]
    fn new_draft_does_not_infer_purpose_or_change_registration() {
        let (store, _, session) = setup();
        assert!(session.draft.repositories.is_empty());
        assert!(session.draft.projects.is_empty());
        assert_eq!(session.base_config_fingerprint, None);
        assert_eq!(session.expires_at_unix, 1600);
        assert_eq!(
            store.read(session.draft_id, authority()).unwrap().draft,
            session.initial_draft
        );
    }
    #[test]
    fn latest_edit_pins_the_new_source_but_keeps_the_original_registration_guard() {
        let store = WorkspaceEditSessions::default();
        let accepted = "e".repeat(64);
        let session = store
            .begin_latest(
                authority(),
                &resolved(),
                original_yaml().into(),
                accepted.clone(),
            )
            .unwrap();
        assert!(session.reconfirmation_required);
        assert_eq!(
            session.base_config_fingerprint.as_deref(),
            Some(accepted.as_str())
        );
        let mut draft = session.draft.clone();
        draft.repositories[0].folder_rules.push(FolderScopeRule {
            path: "docs/archive".into(),
            action: FolderScopeAction::Exclude,
            extra: Default::default(),
        });
        store
            .update(session.draft_id, authority(), 0, draft)
            .unwrap();
        let preview = store.prepare(session.draft_id, authority(), 1).unwrap();
        assert!(preview.reconfirmation_required);
        let reservation = store
            .reserve_write(preview.preview_id, authority(), Uuid::new_v4())
            .unwrap();
        assert_eq!(reservation.base_config_fingerprint, Some(accepted));
    }
    #[test]
    fn review_matches_exact_payload_and_editing_invalidates_preview() {
        use sha2::{Digest, Sha256};
        let store = WorkspaceEditSessions::default();
        let mut session = store
            .begin_existing(authority(), &resolved(), original_yaml().into())
            .unwrap();
        session.draft.repositories[0]
            .folder_rules
            .push(FolderScopeRule {
                path: "docs/new".into(),
                action: FolderScopeAction::Exclude,
                extra: Default::default(),
            });
        session = store
            .update(session.draft_id, authority(), 0, session.draft)
            .unwrap();
        let preview = store
            .prepare(session.draft_id, authority(), session.revision)
            .unwrap();
        let payload = store
            .prepared_payload(preview.preview_id, authority())
            .unwrap();
        assert_eq!(
            preview.proposed_digest,
            format!("{:x}", Sha256::digest(payload.as_bytes()))
        );
        assert_eq!(preview.base_commit, session.base_commit);
        assert_eq!(preview.draft, session.draft);
        assert_eq!(preview.initial_draft, session.initial_draft);
        let public = serde_json::to_value(&preview).unwrap();
        assert_eq!(public["baseBranch"], "main");
        assert_eq!(
            public["schemaVersionChange"],
            serde_json::json!({"from": 1, "to": 2})
        );
        assert!(public.get("candidateYaml").is_none());
        assert!(!public.to_string().contains("custom"));
        store
            .update(
                session.draft_id,
                authority(),
                session.revision,
                session.initial_draft,
            )
            .unwrap();
        assert!(store
            .prepared_payload(preview.preview_id, authority())
            .is_err());
    }
    #[test]
    fn write_reservation_freezes_changes_until_a_known_result() {
        let store = WorkspaceEditSessions::default();
        let mut session = store
            .begin_existing(authority(), &resolved(), original_yaml().into())
            .unwrap();
        session.draft.repositories[0]
            .folder_rules
            .push(FolderScopeRule {
                path: "docs/new".into(),
                action: FolderScopeAction::Exclude,
                extra: Default::default(),
            });
        session = store
            .update(session.draft_id, authority(), 0, session.draft)
            .unwrap();
        let preview = store
            .prepare(session.draft_id, authority(), session.revision)
            .unwrap();
        let request = Uuid::new_v4();
        let lease = store
            .reserve_write(preview.preview_id, authority(), request)
            .unwrap();
        assert_eq!(lease.preview.preview_id, preview.preview_id);
        assert_eq!(
            lease.payload,
            store
                .prepared_payload(preview.preview_id, authority())
                .unwrap()
        );
        assert!(store
            .update(
                session.draft_id,
                authority(),
                session.revision,
                session.draft.clone()
            )
            .is_err());
        assert!(store
            .prepare(session.draft_id, authority(), session.revision)
            .is_err());
        assert!(store.cancel(session.draft_id, authority()).is_err());
        store
            .check_reserved(preview.preview_id, authority(), request)
            .unwrap();
        assert!(store
            .check_reserved(preview.preview_id, authority(), Uuid::new_v4())
            .is_err());
        store.release_request(authority(), request).unwrap();
        assert!(store
            .prepared_payload(preview.preview_id, authority())
            .is_err());
        assert!(store
            .update(
                session.draft_id,
                authority(),
                session.revision,
                session.draft
            )
            .is_ok());
    }
    #[test]
    fn preview_rejects_incomplete_choices_and_is_account_expiry_cancel_bound() {
        let (store, clock, mut session) = setup();
        assert!(store.prepare(session.draft_id, authority(), 0).is_err());
        session.draft.repositories.push(serde_json::from_value(serde_json::json!({"repository":{"id":"R_DOCS","full_name":"team/docs"},"uses":["document"],"folderRules":[{"path":".","action":"include"}],"codeEntries":[],"documentExtra":{}})).unwrap());
        session = store
            .update(session.draft_id, authority(), 0, session.draft)
            .unwrap();
        let preview = store.prepare(session.draft_id, authority(), 1).unwrap();
        assert!(store
            .prepared_payload(
                preview.preview_id,
                RegistrationAuthority {
                    account_id: 8,
                    ..authority()
                }
            )
            .is_err());
        assert!(store
            .prepared_payload(preview.preview_id, authority())
            .is_ok());
        clock.0.store(1600, Ordering::SeqCst);
        assert!(store
            .prepared_payload(preview.preview_id, authority())
            .is_err());
        clock.0.store(1000, Ordering::SeqCst);
        let preview = store.prepare(session.draft_id, authority(), 1).unwrap();
        store.cancel(session.draft_id, authority()).unwrap();
        assert!(store
            .prepared_payload(preview.preview_id, authority())
            .is_err());
    }
    #[test]
    fn preview_cannot_silently_discard_unselected_purpose_or_untrusted_rule_metadata() {
        let store = WorkspaceEditSessions::default();
        let session = store
            .begin_existing(authority(), &resolved(), original_yaml().into())
            .unwrap();
        let mut draft = session.draft.clone();
        draft.repositories.push(RepositorySelection {
            repository: GithubRepositoryRef {
                id: "R_UNKNOWN".into(),
                full_name: "team/unknown".into(),
                extra: Default::default(),
            },
            uses: vec![],
            folder_rules: vec![],
            code_entries: vec![],
            document_extra: Default::default(),
        });
        let updated = store
            .update(session.draft_id, authority(), 0, draft)
            .unwrap();
        assert!(store
            .prepare(session.draft_id, authority(), updated.revision)
            .is_err());
        let mut draft = session.draft.clone();
        draft.repositories[0].folder_rules[0]
            .extra
            .insert("untrusted".into(), Value::Bool(true));
        assert!(store
            .update(session.draft_id, authority(), updated.revision, draft)
            .is_err());
    }
    #[test]
    fn shared_draft_keeps_all_changes_and_revision_blocks_late_updates() {
        let (store, _, session) = setup();
        let mut draft = session.draft.clone();
        draft.repositories.push(serde_json::from_value(serde_json::json!({
            "repository":{"id":"R_DOCS","full_name":"team/docs"}, "uses":["document"],
            "folderRules":[{"path":"docs","action":"include"},{"path":"docs/private","action":"exclude"},{"path":"docs/private/public","action":"include"}],
            "codeEntries":[],"documentExtra":{}
        })).unwrap());
        draft.projects.push(
            serde_json::from_value(serde_json::json!({"id":"P1","owner":"team","number":3}))
                .unwrap(),
        );
        draft.default_project_id = Some("P1".into());
        let updated = store
            .update(session.draft_id, authority(), 0, draft.clone())
            .unwrap();
        assert_eq!(updated.draft, draft);
        assert_eq!(updated.revision, 1);
        assert!(updated.initial_draft.repositories.is_empty());
        assert_eq!(
            store
                .update(session.draft_id, authority(), 0, session.draft)
                .unwrap_err()
                .code,
            ErrorCode::WorkspaceChangedSincePreview
        );
    }
    #[test]
    fn account_change_expiry_and_cancel_invalidate_sessions() {
        let (store, clock, session) = setup();
        let changed = RegistrationAuthority {
            auth_generation: 5,
            ..authority()
        };
        assert!(store.read(session.draft_id, changed).is_err());
        assert!(store.read(session.draft_id, authority()).is_err());
        let next = store
            .begin_new(
                authority(),
                source(),
                "Team".into(),
                "a".repeat(40),
                "main".into(),
            )
            .unwrap();
        clock.0.store(1600, Ordering::SeqCst);
        assert!(store.read(next.draft_id, authority()).is_err());
        clock.0.store(1700, Ordering::SeqCst);
        let next = store
            .begin_new(
                authority(),
                source(),
                "Team".into(),
                "a".repeat(40),
                "main".into(),
            )
            .unwrap();
        assert!(store.cancel(next.draft_id, authority()).unwrap());
        assert!(store.read(next.draft_id, authority()).is_err());
    }
    fn original_yaml() -> &'static str {
        "# Preserve this comment\nschema_version: 1\nworkspace: {id: d5b90530-6041-47e3-a348-2bff3642d5fb, name: Team}\ndocuments:\n  roots: [{path: docs, exclude: [docs/private]}, {path: docs/private/public}]\nrepositories:\n  - key: original-key\n    label: Application\n    github: {id: R_SOURCE, full_name: team/source}\n    roles: [frontend, backend]\n    custom: preserve\n"
    }
    fn resolved() -> ResolvedSharedWorkspace {
        let config = WorkspaceDocument::parse_for_editing(original_yaml())
            .unwrap()
            .config;
        let reference = GithubRepositoryRef {
            id: "R_SOURCE".into(),
            full_name: "team/source".into(),
            extra: Default::default(),
        };
        ResolvedSharedWorkspace {
            id: config.workspace.id,
            name: config.workspace.name,
            source_repository: source(),
            docs_repository: reference.clone(),
            docs_repository_inferred: true,
            document_roots: vec!["docs".into()],
            document_repositories: config.documents.resolved_repositories(&reference),
            code_repositories: config.repositories,
            assignees: None,
            projects: vec![],
            project_titles: Default::default(),
            default_project_id: None,
            provenance: super::super::shared::WorkspaceProvenance {
                source: source(),
                branch: "main".into(),
                commit: "a".repeat(40),
                path: ".okf/workspace.yml".into(),
                fetched_at_unix: 1000,
                freshness: "live",
                source_is_fork: false,
            },
            config_fingerprint: super::super::shared_source::configuration_fingerprint(
                original_yaml(),
                None,
            )
            .unwrap(),
            target_fingerprint: "base-target".into(),
            rules: None,
            target_access: vec![],
            warnings: vec![],
            registration_required: false,
        }
    }
    #[test]
    fn existing_draft_merges_roles_by_id_and_preserves_v1_exclusion_semantics() {
        let (store, _, _) = setup();
        let workspace = resolved();
        let before = serde_json::to_value(&workspace).unwrap();
        let session = store
            .begin_existing(authority(), &workspace, original_yaml().into())
            .unwrap();
        assert_eq!(session.draft.repositories.len(), 1);
        let row = &session.draft.repositories[0];
        assert_eq!(row.uses, vec![RepositoryUse::Document, RepositoryUse::Code]);
        assert_eq!(row.code_entries[0].key, "original-key");
        assert_eq!(
            row.code_entries[0].roles,
            vec![
                WorkspaceRepositoryRole::Frontend,
                WorkspaceRepositoryRole::Backend
            ]
        );
        assert!(row.code_entries[0].extra.is_empty());
        assert_eq!(
            store.sessions.lock().unwrap()[&session.draft_id]
                ._baseline_yaml
                .as_deref(),
            Some(original_yaml())
        );
        let policy = DocumentScopePolicy::new(&DocumentRepository {
            repository: row.repository.clone(),
            roots: vec![],
            rules: Some(row.folder_rules.clone()),
            extra: Default::default(),
        });
        assert!(policy.allows_path("docs/spec.md"));
        assert!(!policy.allows_path("docs/private/public/spec.md"));
        assert_eq!(serde_json::to_value(&workspace).unwrap(), before);
        assert_eq!(session.base_commit, "a".repeat(40));
        assert_eq!(
            session.base_config_fingerprint.as_deref(),
            Some(workspace.config_fingerprint.as_str())
        );
    }
    #[test]
    fn updates_preserve_metadata_and_reject_duplicate_or_escaping_rules_without_advancing_revision()
    {
        let (store, _, _) = setup();
        let session = store
            .begin_existing(authority(), &resolved(), original_yaml().into())
            .unwrap();
        let mut forged = session.draft.clone();
        forged.repositories[0].code_entries[0].roles.clear();
        assert!(store
            .update(session.draft_id, authority(), 0, forged)
            .is_err());
        let mut invalid = session.draft.clone();
        invalid.repositories[0].folder_rules[0].path = "../secret".into();
        assert!(store
            .update(session.draft_id, authority(), 0, invalid)
            .is_err());
        let mut duplicate = session.draft.clone();
        duplicate
            .repositories
            .push(duplicate.repositories[0].clone());
        assert!(store
            .update(session.draft_id, authority(), 0, duplicate)
            .is_err());
        assert_eq!(
            store.read(session.draft_id, authority()).unwrap().revision,
            0
        );
        let mut incomplete = session.draft.clone();
        incomplete.repositories[0].uses.clear();
        assert!(store
            .update(session.draft_id, authority(), 0, incomplete)
            .is_ok());
        let restored = store
            .update(
                session.draft_id,
                authority(),
                1,
                session.initial_draft.clone(),
            )
            .unwrap();
        assert_eq!(restored.draft, session.initial_draft);
    }
    #[test]
    fn wire_contract_uses_camel_case_and_rejects_hidden_target_overrides() {
        let target: WorkspaceEditTarget =
            serde_json::from_value(serde_json::json!({"mode":"existing","workspaceId":"W1"}))
                .unwrap();
        assert!(
            matches!(target, WorkspaceEditTarget::Existing { workspace_id } if workspace_id == "W1")
        );
        assert!(serde_json::from_value::<WorkspaceEditTarget>(serde_json::json!({"mode":"existing","workspaceId":"W1","source":{"repositoryId":"R_OTHER","fullName":"other/repo"}})).is_err());
        let (_, _, session) = setup();
        let value = serde_json::to_value(session).unwrap();
        assert_eq!(value["workspaceName"], "Team");
        assert!(value.get("draftId").is_some());
        assert!(value.get("baseCommit").is_some());
    }
    #[test]
    fn duplicate_code_references_keep_all_original_keys_and_roles() {
        let (store, _, _) = setup();
        let mut workspace = resolved();
        let yaml = format!("{}  - key: another-key\n    label: Another role\n    github: {{id: R_SOURCE, full_name: team/source}}\n    roles: [design]\n", original_yaml());
        workspace.config_fingerprint =
            super::super::shared_source::configuration_fingerprint(&yaml, None).unwrap();
        let session = store.begin_existing(authority(), &workspace, yaml).unwrap();
        assert_eq!(session.draft.repositories.len(), 1);
        assert_eq!(session.draft.repositories[0].code_entries.len(), 2);
        assert_eq!(
            session.draft.repositories[0].uses,
            vec![RepositoryUse::Document, RepositoryUse::Code]
        );
        assert_eq!(
            session.draft.repositories[0].code_entries[1].roles,
            vec![WorkspaceRepositoryRole::Design]
        );
    }
    #[test]
    fn editing_requires_matching_original_and_rejects_unmappable_legacy_metadata() {
        let (store, _, _) = setup();
        let mut workspace = resolved();
        assert!(store
            .begin_existing(
                authority(),
                &workspace,
                original_yaml().replace("Team", "Other")
            )
            .is_err());
        let yaml = original_yaml().replace(
            "path: docs, exclude:",
            "path: docs, custom: preserve, exclude:",
        );
        workspace.config_fingerprint =
            super::super::shared_source::configuration_fingerprint(&yaml, None).unwrap();
        assert!(store.begin_existing(authority(), &workspace, yaml).is_err());
    }
}

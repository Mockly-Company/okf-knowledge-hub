//! Session-local, remotely verified activation. Shared YAML is never copied into
//! legacy settings or a document clone. A guard expires on switch/reconfirmation.
use super::{ConnectedDocumentWorkspace, LocalSettingsService};
use crate::{
    error::{AppError, ErrorCode},
    settings::model::{
        CurrentWorkspace, DocsRepository, HubWorkspace, KnowledgeRepository, LinkedProject,
    },
    workspace::{registered_context::RegisteredWorkspaceContext, service::WorkspaceSummary},
};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use uuid::Uuid;

#[derive(Clone, Debug)]
pub(crate) struct RegisteredActivation {
    pub context: Arc<RegisteredWorkspaceContext>,
    pub primary_root: PathBuf,
    pub generation: Uuid,
}
impl RegisteredActivation {
    pub fn hub_workspace(&self) -> HubWorkspace {
        hub_workspace(&self.context)
    }
    pub fn current(&self) -> CurrentWorkspace {
        let workspace = &self.context.workspace;
        CurrentWorkspace::connected_to_repository(
            self.primary_root.clone(),
            WorkspaceSummary {
                id: workspace.id,
                name: workspace.name.clone(),
                schema_version: 1,
                document_roots: workspace.document_roots.clone(),
                repository_count: workspace.code_repositories.len(),
            },
            KnowledgeRepository {
                id: workspace.docs_repository.id.clone(),
                full_name: workspace.docs_repository.full_name.clone(),
            },
        )
    }
}
pub(crate) fn hub_workspace(context: &RegisteredWorkspaceContext) -> HubWorkspace {
    let workspace = &context.workspace;
    HubWorkspace {
        id: workspace.id.to_string(),
        title: workspace.name.clone(),
        docs_repository: Some(DocsRepository {
            repository_id: workspace.docs_repository.id.clone(),
            full_name: workspace.docs_repository.full_name.clone(),
        }),
        project: workspace
            .default_project_id
            .as_ref()
            .and_then(|id| workspace.projects.iter().find(|project| &project.id == id))
            .map(|project| LinkedProject {
                id: project.id.clone(),
                owner: project.owner.clone(),
                number: project.number,
                title: workspace
                    .project_titles
                    .get(&project.id)
                    .cloned()
                    .unwrap_or_default(),
                scope: project
                    .scope
                    .unwrap_or(crate::project_board::ProjectOwnerScope::Organization),
            }),
    }
}

#[derive(Clone)]
pub(crate) struct RegisteredDocumentGuard {
    settings: LocalSettingsService,
    generation: Uuid,
    fingerprint: String,
}
impl std::fmt::Debug for RegisteredDocumentGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RegisteredDocumentGuard")
            .field("generation", &self.generation)
            .field("fingerprint", &self.fingerprint)
            .finish()
    }
}
impl RegisteredDocumentGuard {
    pub fn ensure_current(&self) -> Result<(), AppError> {
        if self
            .settings
            .registered_activation()
            .ok()
            .flatten()
            .is_some_and(|active| active.generation == self.generation)
        {
            Ok(())
        } else {
            Err(AppError::new(
                ErrorCode::DocumentSessionStale,
                "워크스페이스 연결이 변경됐어요. 문서를 다시 여세요.",
            ))
        }
    }
}
impl LocalSettingsService {
    pub(crate) fn require_legacy_workspace(&self, id: &str) -> Result<(), AppError> {
        if matches!(
            self.workspace_registry().lookup_id(id)?,
            crate::settings::workspace_registry::RegistrationLookup::Unregistered
        ) {
            Ok(())
        } else {
            Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                "등록된 워크스페이스는 Workspaces 설정에서 관리해 주세요.",
            ))
        }
    }
    pub(crate) fn registered_activation(&self) -> Result<Option<RegisteredActivation>, AppError> {
        let Some(id) = self.workspace_registry().snapshot()?.active_workspace_id else {
            return Ok(None);
        };
        let active = self
            .registered_activation
            .lock()
            .map_err(|_| unavailable())?
            .clone()
            .ok_or_else(unavailable)?;
        if active.context.workspace.id != id
            || !matches!(self.workspace_registry().lookup_id(&id.to_string())?,crate::settings::workspace_registry::RegistrationLookup::Registered(ref entry) if entry == &active.context.registration)
        {
            return Err(unavailable());
        }
        verify_root(
            &active.primary_root,
            &active.context.workspace.docs_repository.full_name,
        )?;
        Ok(Some(active))
    }
    pub(crate) fn cache_registered_activation(
        &self,
        context: RegisteredWorkspaceContext,
        primary_root: PathBuf,
        select: bool,
    ) -> Result<RegisteredActivation, AppError> {
        context.require_writable()?;
        verify_root(&primary_root, &context.workspace.docs_repository.full_name)?;
        let mut cache = self
            .registered_activation
            .lock()
            .map_err(|_| unavailable())?;
        if !matches!(self.workspace_registry().lookup_id(&context.workspace.id.to_string())?,crate::settings::workspace_registry::RegistrationLookup::Registered(ref entry) if entry == &context.registration)
        {
            return Err(unavailable());
        }
        if select {
            self.workspace_registry().select(context.workspace.id)?;
        } else if self.workspace_registry().snapshot()?.active_workspace_id
            != Some(context.workspace.id)
        {
            return Err(unavailable());
        }
        let generation = cache
            .as_ref()
            .filter(|old| {
                old.context.registration == context.registration
                    && old.context.workspace.config_fingerprint
                        == context.workspace.config_fingerprint
                    && old.context.workspace.target_fingerprint
                        == context.workspace.target_fingerprint
                    && old
                        .context
                        .workspace
                        .rules
                        .as_ref()
                        .map(|rules| (&rules.path, &rules.text))
                        == context
                            .workspace
                            .rules
                            .as_ref()
                            .map(|rules| (&rules.path, &rules.text))
                    && old.primary_root == primary_root
            })
            .map(|old| old.generation)
            .unwrap_or_else(Uuid::new_v4);
        let active = RegisteredActivation {
            context: Arc::new(context),
            primary_root,
            generation,
        };
        *cache = Some(active.clone());
        Ok(active)
    }
    pub(crate) fn invalidate_registered_activation(&self) {
        if let Ok(mut cache) = self.registered_activation.lock() {
            *cache = None;
        }
    }

    pub(crate) fn invalidate_registered_activation_for(&self, id: Uuid) {
        if let Ok(mut cache) = self.registered_activation.lock() {
            if cache
                .as_ref()
                .is_some_and(|active| active.context.workspace.id == id)
            {
                *cache = None;
            }
        }
    }
    pub(crate) fn registered_document_guard(
        &self,
    ) -> Result<Option<RegisteredDocumentGuard>, AppError> {
        Ok(self
            .registered_activation()?
            .map(|active| RegisteredDocumentGuard {
                settings: self.clone(),
                generation: active.generation,
                fingerprint: format!(
                    "{}:{}:{}",
                    active.context.workspace.id,
                    active.context.workspace.config_fingerprint,
                    active.context.workspace.target_fingerprint
                ),
            }))
    }
    pub(crate) fn connected_registered_workspace(
        &self,
    ) -> Result<Option<ConnectedDocumentWorkspace>, AppError> {
        Ok(self
            .registered_activation()?
            .map(|active| ConnectedDocumentWorkspace {
                repository_root: active.primary_root,
                workspace_id: active.context.workspace.id,
                document_roots: active.context.workspace.document_roots.clone(),
                repository_full_name: active.context.workspace.docs_repository.full_name.clone(),
            }))
    }
}
fn unavailable() -> AppError {
    AppError::new(
        ErrorCode::WorkspaceInvalid,
        "워크스페이스 연결 정보를 다시 확인해 주세요.",
    )
}
pub(crate) fn verify_root(root: &Path, full_name: &str) -> Result<(), AppError> {
    let canonical = root.canonicalize().map_err(|_| unavailable())?;
    if canonical != root {
        return Err(unavailable());
    }
    let repo = git2::Repository::open(root).map_err(|_| unavailable())?;
    if repo
        .workdir()
        .and_then(|path| path.canonicalize().ok())
        .as_ref()
        != Some(&canonical)
    {
        return Err(unavailable());
    }
    let remote = repo.find_remote("origin").map_err(|_| unavailable())?;
    let origin = remote.url().ok_or_else(unavailable)?;
    let name = origin
        .strip_prefix("https://github.com/")
        .or_else(|| origin.strip_prefix("git@github.com:"))
        .or_else(|| origin.strip_prefix("ssh://git@github.com/"))
        .ok_or_else(unavailable)?;
    if !name
        .strip_suffix(".git")
        .unwrap_or(name)
        .eq_ignore_ascii_case(full_name)
    {
        return Err(unavailable());
    }
    Ok(())
}

//! Server-owned registration previews. Registration never changes GitHub data.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::shared::{ResolvedSharedWorkspace, SharedWorkspaceLookup, WorkspaceSourceRef};
use crate::auth::ports::{Clock, SystemClock};
use crate::error::{AppError, ErrorCode};
use crate::github::GithubService;
use crate::settings::workspace_registry::{
    RegistrationLookup, WorkspaceRegistration, WorkspaceRegistry,
};

const REGISTRATION_TTL_SECONDS: i64 = 600;
const MAX_REGISTRATION_PREVIEWS: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct RegistrationAuthority {
    pub account_id: u64,
    pub auth_generation: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistrationPreview {
    pub preview_id: Option<Uuid>,
    pub expires_at_unix: Option<i64>,
    pub requires_fork_confirmation: bool,
    pub lookup: SharedWorkspaceLookup,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegistrationConfirmation {
    pub accept: bool,
    #[serde(default)]
    pub acknowledge_fork: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedWorkspaceDetail {
    pub workspace: Box<ResolvedSharedWorkspace>,
    pub registration: WorkspaceRegistration,
}

pub struct WorkspaceManagementService {
    clock: Arc<dyn Clock>,
    previews: Mutex<HashMap<Uuid, Arc<PendingRegistration>>>,
    recent: Mutex<HashMap<(RegistrationAuthority, Uuid), ManagedWorkspaceDetail>>,
}

struct PendingRegistration {
    replaces: Option<WorkspaceRegistration>,
    expected: Box<ResolvedSharedWorkspace>,
    authority: RegistrationAuthority,
    created_at_unix: i64,
    expires_at_unix: i64,
    cancellation: CancellationToken,
    completion: tokio::sync::Mutex<Option<ManagedWorkspaceDetail>>,
}

impl Default for WorkspaceManagementService {
    fn default() -> Self {
        Self::new(Arc::new(SystemClock))
    }
}

impl WorkspaceManagementService {
    pub(crate) fn new(clock: Arc<dyn Clock>) -> Self {
        Self {
            clock,
            previews: Mutex::new(HashMap::new()),
            recent: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) async fn preview_registration(
        &self,
        github: &GithubService,
        source: &WorkspaceSourceRef,
        authority: RegistrationAuthority,
    ) -> Result<RegistrationPreview, AppError> {
        self.preview_registration_for(github, source, authority, None)
            .await
    }
    pub(crate) async fn preview_source_replacement(
        &self,
        github: &GithubService,
        registry: &WorkspaceRegistry,
        workspace_id: &str,
        source: &WorkspaceSourceRef,
        authority: RegistrationAuthority,
    ) -> Result<RegistrationPreview, AppError> {
        let RegistrationLookup::Registered(expected) = registry.lookup_id(workspace_id)? else {
            return Err(stale_preview());
        };
        self.preview_registration_for(github, source, authority, Some(expected))
            .await
    }
    async fn preview_registration_for(
        &self,
        github: &GithubService,
        source: &WorkspaceSourceRef,
        authority: RegistrationAuthority,
        replaces: Option<WorkspaceRegistration>,
    ) -> Result<RegistrationPreview, AppError> {
        let lookup = super::shared_read::read_shared_workspace(github, source, None).await?;
        let SharedWorkspaceLookup::Found { workspace } = &lookup else {
            return Ok(RegistrationPreview {
                preview_id: None,
                expires_at_unix: None,
                requires_fork_confirmation: false,
                lookup,
            });
        };
        if replaces
            .as_ref()
            .is_some_and(|expected| expected.workspace_id != workspace.id)
        {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                "다른 워크스페이스예요. 별도로 가져와 주세요.",
            ));
        }
        let now = self.clock.now_unix();
        let expires = now
            .checked_add(REGISTRATION_TTL_SECONDS)
            .filter(|_| now >= 0)
            .ok_or_else(stale_preview)?;
        let id = Uuid::new_v4();
        let mut previews = self.previews.lock().map_err(|_| stale_preview())?;
        previews
            .retain(|_, preview| preview.created_at_unix <= now && now < preview.expires_at_unix);
        if previews.len() >= MAX_REGISTRATION_PREVIEWS {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                "열려 있는 연결 확인을 닫고 다시 시도해 주세요.",
            ));
        }
        let fork = workspace.provenance.source_is_fork;
        previews.insert(
            id,
            Arc::new(PendingRegistration {
                replaces,
                expected: workspace.clone(),
                authority,
                created_at_unix: now,
                expires_at_unix: expires,
                cancellation: CancellationToken::new(),
                completion: tokio::sync::Mutex::new(None),
            }),
        );
        Ok(RegistrationPreview {
            preview_id: Some(id),
            expires_at_unix: Some(expires),
            requires_fork_confirmation: fork,
            lookup,
        })
    }

    pub(crate) async fn confirm_registration(
        &self,
        github: &GithubService,
        registry: &WorkspaceRegistry,
        id: Uuid,
        confirmation: RegistrationConfirmation,
        authority: RegistrationAuthority,
    ) -> Result<ManagedWorkspaceDetail, AppError> {
        if !confirmation.accept {
            self.cancel_registration(id, authority)?;
            return Err(stale_preview());
        }
        let pending = self
            .previews
            .lock()
            .map_err(|_| stale_preview())?
            .get(&id)
            .cloned()
            .ok_or_else(stale_preview)?;
        let mut completion = pending.completion.lock().await;
        self.check_pending(&pending, authority)?;
        if pending.expected.provenance.source_is_fork && !confirmation.acknowledge_fork {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                "fork된 저장소의 연결 대상을 확인해 주세요.",
            ));
        }
        if let Some(detail) = completion.as_ref() {
            return match registry.lookup_id(&detail.workspace.id.to_string())? {
                RegistrationLookup::Registered(current) if current == detail.registration => {
                    Ok(detail.clone())
                }
                _ => Err(stale_preview()),
            };
        }
        let lookup = super::shared_read::read_shared_workspace(
            github,
            &pending.expected.source_repository,
            None,
        )
        .await?;
        let mut workspace = match lookup {
            SharedWorkspaceLookup::Found { workspace } => workspace,
            SharedWorkspaceLookup::Unavailable { error, .. } => return Err(error),
            _ => return Err(stale_preview()),
        };
        let expected = &pending.expected;
        if workspace.id != expected.id
            || workspace.source_repository != expected.source_repository
            || workspace.provenance.commit != expected.provenance.commit
            || workspace.provenance.branch != expected.provenance.branch
            || workspace.provenance.source_is_fork != expected.provenance.source_is_fork
            || workspace.config_fingerprint != expected.config_fingerprint
            || workspace.target_fingerprint != expected.target_fingerprint
        {
            return Err(stale_preview());
        }
        // Cancellation and final persistence are linearized by the map lock.
        // No network request or await occurs while holding this lock.
        let previews = self.previews.lock().map_err(|_| stale_preview())?;
        if !previews
            .get(&id)
            .is_some_and(|current| Arc::ptr_eq(current, &pending))
        {
            return Err(stale_preview());
        }
        self.check_pending(&pending, authority)?;
        let next = WorkspaceRegistration {
            workspace_id: workspace.id,
            source: workspace.source_repository.clone(),
            accepted_commit: workspace.provenance.commit.clone(),
            accepted_config_fingerprint: workspace.config_fingerprint.clone(),
            accepted_target_fingerprint: workspace.target_fingerprint.clone(),
            legacy_ids: Vec::new(),
        };
        if let Some(expected) = &pending.replaces {
            registry.replace_source(expected, next)?;
        } else {
            registry.confirm_registration(next)?;
        }
        let registration = match registry.lookup_id(&workspace.id.to_string())? {
            RegistrationLookup::Registered(current)
                if current.accepted_config_fingerprint == workspace.config_fingerprint =>
            {
                current
            }
            _ => return Err(stale_preview()),
        };
        workspace.registration_required = false;
        let detail = ManagedWorkspaceDetail {
            workspace,
            registration,
        };
        *completion = Some(detail.clone());
        Ok(detail)
    }

    pub(crate) fn cancel_registration(
        &self,
        id: Uuid,
        authority: RegistrationAuthority,
    ) -> Result<bool, AppError> {
        let mut previews = self.previews.lock().map_err(|_| stale_preview())?;
        if !previews
            .get(&id)
            .is_some_and(|preview| preview.authority == authority)
        {
            return Ok(false);
        }
        if let Some(preview) = previews.remove(&id) {
            preview.cancellation.cancel();
        }
        Ok(true)
    }

    fn check_pending(
        &self,
        pending: &PendingRegistration,
        authority: RegistrationAuthority,
    ) -> Result<(), AppError> {
        let now = self.clock.now_unix();
        if pending.authority != authority
            || pending.cancellation.is_cancelled()
            || now < pending.created_at_unix
            || now >= pending.expires_at_unix
        {
            return Err(stale_preview());
        }
        Ok(())
    }
}

fn stale_preview() -> AppError {
    AppError::new(
        ErrorCode::WorkspaceChangedSincePreview,
        "연결 정보를 다시 확인해 주세요.",
    )
}

pub(crate) async fn resolve_registration_source(
    github: &GithubService,
    reference: &str,
) -> Result<WorkspaceSourceRef, AppError> {
    let (owner, name) = repository_reference_parts(reference)?;
    let detail = github
        .automation_get(&["repos", &owner, &name], &[])
        .await?;
    let repository_id = detail["node_id"]
        .as_str()
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(invalid_repository_reference)?;
    let full_name = detail["full_name"]
        .as_str()
        .ok_or_else(invalid_repository_reference)?;
    repository_reference_parts(full_name)?;
    Ok(WorkspaceSourceRef {
        repository_id: repository_id.into(),
        full_name: full_name.into(),
    })
}

fn repository_reference_parts(reference: &str) -> Result<(String, String), AppError> {
    let reference = reference.trim();
    if reference.contains('\\') || reference.split('/').any(|part| matches!(part, "." | "..")) {
        return Err(invalid_repository_reference());
    }
    let path = if reference.contains("://") {
        let url = url::Url::parse(reference).map_err(|_| invalid_repository_reference())?;
        if url.scheme() != "https"
            || url.host_str() != Some("github.com")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.port().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(invalid_repository_reference());
        }
        url.path().trim_matches('/').to_owned()
    } else {
        reference.trim_end_matches('/').to_owned()
    };
    let path = path.strip_suffix(".git").unwrap_or(&path);
    let parts: Vec<_> = path.split('/').collect();
    if parts.len() != 2
        || parts.iter().any(|part| {
            part.is_empty()
                || matches!(*part, "." | "..")
                || !part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
        })
    {
        return Err(invalid_repository_reference());
    }
    Ok((parts[0].into(), parts[1].into()))
}

fn invalid_repository_reference() -> AppError {
    AppError::new(
        ErrorCode::WorkspaceInvalid,
        "GitHub 저장소 주소를 확인해 주세요.",
    )
}

#[cfg(test)]
#[path = "management_tests.rs"]
mod tests;

#[path = "management_read.rs"]
mod read;
pub use read::{
    ManagedWorkspaceList, ManagedWorkspaceRead, ManagedWorkspaceStatus, ManagedWorkspaceSummary,
};

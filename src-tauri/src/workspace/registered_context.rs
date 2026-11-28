//! The registration selects the source; only a fresh, identity-checked remote
//! definition supplies operational targets. Neither adapter may hydrate from a clone.
use super::shared::{ResolvedSharedWorkspace, SharedWorkspaceLookup};
use crate::{
    error::{AppError, ErrorCode},
    github::GithubService,
    settings::{
        service::LocalSettingsService,
        workspace_registry::{RegistrationLookup, WorkspaceRegistration},
    },
};

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredWorkspaceContext {
    pub registration: WorkspaceRegistration,
    pub workspace: Box<ResolvedSharedWorkspace>,
}

impl RegisteredWorkspaceContext {
    pub fn require_writable(&self) -> Result<(), AppError> {
        if self.workspace.registration_required {
            return Err(invalid(
                "연결 대상이 변경됐어요. 앱에서 새 연결을 확인해 주세요.",
            ));
        }
        if self
            .workspace
            .target_access
            .iter()
            .any(|target| !target.available)
        {
            return Err(invalid(
                "연결 대상의 접근 권한을 확인하지 못해 변경할 수 없어요.",
            ));
        }
        Ok(())
    }
}

pub async fn resolve_registered_workspace(
    github: &GithubService,
    settings: &LocalSettingsService,
    id: &str,
) -> Result<Option<RegisteredWorkspaceContext>, AppError> {
    let registration = match settings.workspace_registry().lookup_id(id)? {
        RegistrationLookup::Registered(entry) => entry,
        RegistrationLookup::Removed => {
            return Err(AppError::new(
                ErrorCode::WorkspaceMissing,
                "해제된 워크스페이스입니다.",
            ))
        }
        RegistrationLookup::Unregistered => return Ok(None),
    };
    let lookup =
        super::shared_read::read_shared_workspace(github, &registration.source, None).await?;
    if !matches!(settings.workspace_registry().lookup_id(id)?, RegistrationLookup::Registered(ref current) if current == &registration)
    {
        return Err(invalid(
            "조회 중 워크스페이스 등록이 변경됐어요. 다시 확인해 주세요.",
        ));
    }
    let mut workspace = match lookup {
        SharedWorkspaceLookup::Found { workspace } => workspace,
        SharedWorkspaceLookup::Unavailable { error, .. } => return Err(error),
        SharedWorkspaceLookup::Missing { .. } => {
            return Err(AppError::new(
                ErrorCode::WorkspaceMissing,
                "설정 파일을 찾지 못했어요.",
            ))
        }
        SharedWorkspaceLookup::Invalid { diagnostics, .. } => {
            return Err(invalid(
                diagnostics
                    .first()
                    .map(|d| d.message.as_str())
                    .unwrap_or("설정 형식을 확인해 주세요."),
            ))
        }
        SharedWorkspaceLookup::EmptyRepository { .. } => {
            return Err(invalid("설정 저장소가 비어 있어요."))
        }
    };
    if workspace.id != registration.workspace_id {
        return Err(invalid("등록한 워크스페이스와 원격 설정의 ID가 달라요."));
    }
    workspace.registration_required =
        workspace.target_fingerprint != registration.accepted_target_fingerprint;
    Ok(Some(RegisteredWorkspaceContext {
        registration,
        workspace,
    }))
}

fn invalid(message: &str) -> AppError {
    AppError::new(ErrorCode::WorkspaceInvalid, message)
}

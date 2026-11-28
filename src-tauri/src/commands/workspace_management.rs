use crate::error::{AppError, CommandResult, ErrorCode};
use crate::state::AppServices;
use crate::workspace::management::{
    ManagedWorkspaceDetail, ManagedWorkspaceList, ManagedWorkspaceRead, RegistrationAuthority,
    RegistrationConfirmation, RegistrationPreview,
};
use crate::workspace::shared::WorkspaceSourceRef;
use tauri::State;
use uuid::Uuid;

pub(crate) async fn preview_workspace_registration_inner(
    services: &AppServices,
    source: WorkspaceSourceRef,
) -> CommandResult<RegistrationPreview> {
    let _access = services.acquire_authenticated_command().await?;
    let _transition = services.initialization_contexts.lock_mutation().await;
    let authority = registration_authority(services).await?;
    let github = services
        .github
        .as_ref()
        .ok_or_else(authentication_required)?;
    services
        .workspace_management
        .preview_registration(github, &source, authority)
        .await
}

pub(crate) async fn confirm_workspace_registration_inner(
    services: &AppServices,
    preview_id: Uuid,
    confirmation: RegistrationConfirmation,
) -> CommandResult<ManagedWorkspaceDetail> {
    let _access = services.acquire_authenticated_command().await?;
    let _transition = services.initialization_contexts.lock_mutation().await;
    let authority = registration_authority(services).await?;
    let github = services
        .github
        .as_ref()
        .ok_or_else(authentication_required)?;
    services
        .workspace_management
        .confirm_registration(
            github,
            services.local_settings.workspace_registry(),
            preview_id,
            confirmation,
            authority,
        )
        .await
}

pub(crate) async fn cancel_workspace_registration_inner(
    services: &AppServices,
    preview_id: Uuid,
) -> CommandResult<bool> {
    // Cancellation does not wait for an in-flight confirmation's transition lock.
    let _access = services.acquire_authenticated_command().await?;
    let authority = registration_authority(services).await?;
    services
        .workspace_management
        .cancel_registration(preview_id, authority)
}

async fn registration_authority(services: &AppServices) -> CommandResult<RegistrationAuthority> {
    let auth = services.auth.as_ref().ok_or_else(authentication_required)?;
    let auth_generation = auth
        .lifecycle_generation()
        .await
        .ok_or_else(authentication_required)?;
    let account = auth.authenticated_principal().await?;
    Ok(RegistrationAuthority {
        account_id: account.id,
        auth_generation,
    })
}

fn authentication_required() -> AppError {
    AppError::new(
        ErrorCode::ReauthenticationRequired,
        "GitHub에 다시 로그인해 주세요.",
    )
}

pub(crate) async fn list_managed_workspaces_inner(
    services: &AppServices,
) -> CommandResult<ManagedWorkspaceList> {
    let _access = services.acquire_authenticated_command().await?;
    let _transition = services.initialization_contexts.lock_mutation().await;
    let authority = registration_authority(services).await?;
    let github = services
        .github
        .as_ref()
        .ok_or_else(authentication_required)?;
    services
        .workspace_management
        .list_workspaces(github, &services.local_settings, authority)
        .await
}

pub(crate) async fn read_managed_workspace_inner(
    services: &AppServices,
    workspace_id: &str,
) -> CommandResult<ManagedWorkspaceRead> {
    let _access = services.acquire_authenticated_command().await?;
    let _transition = services.initialization_contexts.lock_mutation().await;
    let authority = registration_authority(services).await?;
    let github = services
        .github
        .as_ref()
        .ok_or_else(authentication_required)?;
    services
        .workspace_management
        .read_workspace(github, &services.local_settings, workspace_id, authority)
        .await
}

#[tauri::command]
pub async fn list_managed_workspaces(
    state: State<'_, AppServices>,
) -> CommandResult<ManagedWorkspaceList> {
    list_managed_workspaces_inner(&state).await
}

#[tauri::command]
pub async fn read_managed_workspace(
    state: State<'_, AppServices>,
    workspace_id: String,
) -> CommandResult<ManagedWorkspaceRead> {
    read_managed_workspace_inner(&state, &workspace_id).await
}

#[tauri::command]
pub async fn resolve_workspace_registration_source(
    state: State<'_, AppServices>,
    reference: String,
) -> CommandResult<WorkspaceSourceRef> {
    let _access = state.acquire_authenticated_command().await?;
    let github = state.github.as_ref().ok_or_else(authentication_required)?;
    crate::workspace::management::resolve_registration_source(github, &reference).await
}

#[tauri::command]
pub async fn preview_workspace_registration(
    state: State<'_, AppServices>,
    source: WorkspaceSourceRef,
) -> CommandResult<RegistrationPreview> {
    preview_workspace_registration_inner(&state, source).await
}

#[tauri::command]
pub async fn confirm_workspace_registration(
    state: State<'_, AppServices>,
    preview_id: Uuid,
    confirmation: RegistrationConfirmation,
) -> CommandResult<ManagedWorkspaceDetail> {
    confirm_workspace_registration_inner(&state, preview_id, confirmation).await
}

#[tauri::command]
pub async fn cancel_workspace_registration(
    state: State<'_, AppServices>,
    preview_id: Uuid,
) -> CommandResult<bool> {
    cancel_workspace_registration_inner(&state, preview_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::service::{LocalSettingsService, LocalSettingsStore};

    struct RejectWrites;
    impl LocalSettingsStore for RejectWrites {
        fn read(&self, _key: &str) -> CommandResult<Option<String>> {
            Ok(None)
        }
        fn write(&self, _key: &str, _value: &str) -> CommandResult<()> {
            panic!("unauthenticated settings write")
        }
        fn remove(&self, _key: &str) -> CommandResult<()> {
            panic!("unauthenticated settings removal")
        }
    }

    #[tokio::test]
    async fn unauthenticated_registration_commands_do_not_lookup_or_persist() {
        let services = AppServices::new(LocalSettingsService::new(RejectWrites));
        let source = WorkspaceSourceRef {
            repository_id: "R_SOURCE".into(),
            full_name: "team/source".into(),
        };
        assert_eq!(
            preview_workspace_registration_inner(&services, source)
                .await
                .unwrap_err()
                .code,
            ErrorCode::ReauthenticationRequired
        );
        assert_eq!(
            confirm_workspace_registration_inner(
                &services,
                Uuid::new_v4(),
                RegistrationConfirmation {
                    accept: true,
                    acknowledge_fork: false
                }
            )
            .await
            .unwrap_err()
            .code,
            ErrorCode::ReauthenticationRequired
        );
        assert_eq!(
            cancel_workspace_registration_inner(&services, Uuid::new_v4())
                .await
                .unwrap_err()
                .code,
            ErrorCode::ReauthenticationRequired
        );
        assert!(services
            .local_settings
            .workspace_registry()
            .snapshot()
            .unwrap()
            .registrations
            .is_empty());
        assert_eq!(
            list_managed_workspaces_inner(&services)
                .await
                .unwrap_err()
                .code,
            ErrorCode::ReauthenticationRequired
        );
        assert_eq!(
            read_managed_workspace_inner(&services, "workspace")
                .await
                .unwrap_err()
                .code,
            ErrorCode::ReauthenticationRequired
        );
    }
}

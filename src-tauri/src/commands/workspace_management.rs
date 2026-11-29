use crate::error::{AppError, CommandResult, ErrorCode};
use crate::project_board::ResolvedGithubProject;
use crate::state::AppServices;
use crate::workspace::definition_edit::{
    WorkspaceChangePreview, WorkspaceEditDraft, WorkspaceEditSession, WorkspaceEditTarget,
};
use crate::workspace::management::{
    ManagedWorkspaceDetail, ManagedWorkspaceList, ManagedWorkspaceRead, RegistrationAuthority,
    RegistrationConfirmation, RegistrationPreview,
};
use crate::workspace::project_catalog::{ProjectCandidatePage, ProjectCandidateRequest};
use crate::workspace::repository_catalog::{FolderPage, FolderRequest};
use crate::workspace::shared::WorkspaceSourceRef;
use crate::workspace::{
    definition_apply::{SaveContext, SaveOutcome},
    management_journal::SaveJournal,
};
use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;

fn save_journal(services: &AppServices) -> CommandResult<SaveJournal> {
    let path = services
        .workspace_save_journal_path
        .clone()
        .ok_or_else(|| {
            AppError::new(
                ErrorCode::LocalSettingsUnavailable,
                "저장 작업을 안전하게 기록할 위치를 확인하지 못했어요.",
            )
        })?;
    Ok(SaveJournal { path })
}
pub(crate) async fn apply_workspace_change_inner(
    services: &AppServices,
    preview_id: Uuid,
    request_id: Uuid,
    confirmed: bool,
) -> CommandResult<SaveOutcome> {
    let _access = services.acquire_authenticated_command().await?;
    let _transition = services.initialization_contexts.lock_mutation().await;
    let authority = registration_authority(services).await?;
    let journal = save_journal(services)?;
    let github = services
        .github
        .as_ref()
        .ok_or_else(authentication_required)?;
    let before = services.local_settings.workspace_registry().snapshot()?;
    let result = crate::workspace::definition_apply::apply(
        &SaveContext {
            github,
            edits: &services.workspace_edits,
            journal: &journal,
            registry: services.local_settings.workspace_registry(),
        },
        authority,
        preview_id,
        request_id,
        confirmed,
    )
    .await;
    super::workspace_refresh::invalidate_changed_registration(services, &before).await;
    result
}
pub(crate) async fn resolve_workspace_change_inner(
    services: &AppServices,
    request_id: Uuid,
) -> CommandResult<SaveOutcome> {
    let _access = services.acquire_authenticated_command().await?;
    let _transition = services.initialization_contexts.lock_mutation().await;
    let authority = registration_authority(services).await?;
    let journal = save_journal(services)?;
    let github = services
        .github
        .as_ref()
        .ok_or_else(authentication_required)?;
    let before = services.local_settings.workspace_registry().snapshot()?;
    let result = crate::workspace::definition_apply::resolve(
        &SaveContext {
            github,
            edits: &services.workspace_edits,
            journal: &journal,
            registry: services.local_settings.workspace_registry(),
        },
        authority,
        request_id,
    )
    .await;
    super::workspace_refresh::invalidate_changed_registration(services, &before).await;
    result
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingWorkspaceChange {
    request_id: Uuid,
    workspace_id: Uuid,
    source: WorkspaceSourceRef,
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingWorkspaceChanges {
    items: Vec<PendingWorkspaceChange>,
    has_more: bool,
}
pub(crate) async fn list_pending_workspace_changes_inner(
    services: &AppServices,
) -> CommandResult<PendingWorkspaceChanges> {
    let _access = services.acquire_authenticated_command().await?;
    let authority = registration_authority(services).await?;
    let records = save_journal(services)?.pending(authority.account_id)?;
    Ok(PendingWorkspaceChanges {
        has_more: false,
        items: records
            .into_iter()
            .map(|(request_id, record)| PendingWorkspaceChange {
                request_id,
                workspace_id: record.binding.workspace_id,
                source: record.binding.source,
            })
            .collect(),
    })
}
#[tauri::command]
pub async fn apply_workspace_change(
    app: AppHandle,
    state: State<'_, AppServices>,
    preview_id: Uuid,
    request_id: Uuid,
    confirmed: bool,
) -> CommandResult<SaveOutcome> {
    let result = apply_workspace_change_inner(&state, preview_id, request_id, confirmed).await;
    notify_saved(&app, &result);
    result
}
#[tauri::command]
pub async fn resolve_workspace_change(
    app: AppHandle,
    state: State<'_, AppServices>,
    request_id: Uuid,
) -> CommandResult<SaveOutcome> {
    let result = resolve_workspace_change_inner(&state, request_id).await;
    notify_saved(&app, &result);
    result
}
fn notify_saved(app: &AppHandle, result: &CommandResult<SaveOutcome>) {
    if let Ok(SaveOutcome::Saved {
        workspace_id,
        commit,
        local_registration_pending: false,
        registration_superseded: false,
        ..
    }) = result
    {
        let _ = app.emit(
            "workspace-definition-changed",
            serde_json::json!({"workspaceId":workspace_id,"commit":commit}),
        );
    }
}
#[tauri::command]
pub async fn list_pending_workspace_changes(
    state: State<'_, AppServices>,
) -> CommandResult<PendingWorkspaceChanges> {
    list_pending_workspace_changes_inner(&state).await
}

pub(crate) async fn prepare_workspace_change_inner(
    services: &AppServices,
    draft_id: Uuid,
    revision: u64,
) -> CommandResult<WorkspaceChangePreview> {
    let _access = services.acquire_authenticated_command().await?;
    let authority = registration_authority(services).await?;
    services
        .workspace_edits
        .prepare(draft_id, authority, revision)
}
#[tauri::command]
pub async fn prepare_workspace_change(
    state: State<'_, AppServices>,
    draft_id: Uuid,
    revision: u64,
) -> CommandResult<WorkspaceChangePreview> {
    prepare_workspace_change_inner(&state, draft_id, revision).await
}

pub(crate) async fn list_workspace_project_candidates_inner(
    services: &AppServices,
    draft_id: Uuid,
    continuation: Option<String>,
) -> CommandResult<ProjectCandidatePage> {
    let _access = services.acquire_authenticated_command().await?;
    let authority = registration_authority(services).await?;
    let session = services.workspace_edits.read(draft_id, authority)?;
    if continuation.is_some() {
        return Err(AppError::new(
            ErrorCode::WorkspaceInvalid,
            "이 보드 목록은 추가 페이지를 제공하지 않아요. 보드 주소로 추가해 주세요.",
        ));
    }
    let github = services
        .github
        .as_ref()
        .ok_or_else(authentication_required)?;
    let result = crate::workspace::project_catalog::list(github).await?;
    if services.workspace_edits.read(draft_id, authority)?.revision != session.revision {
        return Err(AppError::new(
            ErrorCode::WorkspaceChangedSincePreview,
            "편집 초안이 변경됐어요. 다시 조회해 주세요.",
        ));
    }
    Ok(result)
}
pub(crate) async fn resolve_workspace_project_candidate_inner(
    services: &AppServices,
    draft_id: Uuid,
    request: ProjectCandidateRequest,
) -> CommandResult<ResolvedGithubProject> {
    let _access = services.acquire_authenticated_command().await?;
    let authority = registration_authority(services).await?;
    let session = services.workspace_edits.read(draft_id, authority)?;
    let github = services
        .github
        .as_ref()
        .ok_or_else(authentication_required)?;
    let result = crate::workspace::project_catalog::resolve(github, request).await?;
    if services.workspace_edits.read(draft_id, authority)?.revision != session.revision {
        return Err(AppError::new(
            ErrorCode::WorkspaceChangedSincePreview,
            "편집 초안이 변경됐어요. 다시 확인해 주세요.",
        ));
    }
    Ok(result)
}
#[tauri::command]
pub async fn list_workspace_project_candidates(
    state: State<'_, AppServices>,
    draft_id: Uuid,
    continuation: Option<String>,
) -> CommandResult<ProjectCandidatePage> {
    list_workspace_project_candidates_inner(&state, draft_id, continuation).await
}
#[tauri::command]
pub async fn resolve_workspace_project_candidate(
    state: State<'_, AppServices>,
    draft_id: Uuid,
    request: ProjectCandidateRequest,
) -> CommandResult<ResolvedGithubProject> {
    resolve_workspace_project_candidate_inner(&state, draft_id, request).await
}

pub(crate) async fn list_workspace_repository_folders_inner(
    services: &AppServices,
    draft_id: Uuid,
    request: FolderRequest,
) -> CommandResult<FolderPage> {
    let _access = services.acquire_authenticated_command().await?;
    let authority = registration_authority(services).await?;
    let session = services.workspace_edits.read(draft_id, authority)?;
    let github = services
        .github
        .as_ref()
        .ok_or_else(authentication_required)?;
    let page = services
        .workspace_repository_catalog
        .list(github, &session, request)
        .await?;
    if services.workspace_edits.read(draft_id, authority)?.revision != session.revision {
        return Err(AppError::new(
            ErrorCode::WorkspaceChangedSincePreview,
            "선택이 변경됐어요. 폴더를 다시 열어 주세요.",
        ));
    }
    Ok(page)
}
#[tauri::command]
pub async fn list_workspace_repository_folders(
    state: State<'_, AppServices>,
    draft_id: Uuid,
    request: FolderRequest,
) -> CommandResult<FolderPage> {
    list_workspace_repository_folders_inner(&state, draft_id, request).await
}

pub(crate) async fn begin_workspace_edit_inner(
    services: &AppServices,
    target: WorkspaceEditTarget,
) -> CommandResult<WorkspaceEditSession> {
    let _access = services.acquire_authenticated_command().await?;
    let _transition = services.initialization_contexts.lock_mutation().await;
    let authority = registration_authority(services).await?;
    let github = services
        .github
        .as_ref()
        .ok_or_else(authentication_required)?;
    match target {
        WorkspaceEditTarget::Existing { workspace_id } => {
            match services
                .workspace_management
                .read_workspace(github, &services.local_settings, &workspace_id, authority)
                .await?
            {
                ManagedWorkspaceRead::Live { detail } => {
                    let original = crate::workspace::shared_source::read_edit_source_at(
                        github,
                        &detail.workspace.source_repository,
                        &detail.workspace.provenance.commit,
                    )
                    .await?;
                    services
                        .workspace_edits
                        .begin_existing(authority, &detail.workspace, original)
                }
                _ => Err(AppError::new(
                    ErrorCode::WorkspaceChangedSincePreview,
                    "최신 연결 정보를 조회한 뒤 다시 편집해 주세요.",
                )),
            }
        }
        WorkspaceEditTarget::Latest {
            workspace_id,
            commit,
        } => {
            let context = crate::workspace::registered_context::resolve_registered_workspace(
                github,
                &services.local_settings,
                &workspace_id,
            )
            .await?
            .ok_or_else(authentication_required)?;
            if context.workspace.provenance.commit != commit
                || context
                    .workspace
                    .target_access
                    .iter()
                    .any(|target| !target.available)
            {
                return Err(AppError::new(
                    ErrorCode::WorkspaceChangedSincePreview,
                    "최신 연결 정보가 바뀌었거나 접근할 수 없어요. 다시 확인해 주세요.",
                ));
            }
            let original = crate::workspace::shared_source::read_edit_source_at(
                github,
                &context.workspace.source_repository,
                &commit,
            )
            .await?;
            services.workspace_edits.begin_latest(
                authority,
                &context.workspace,
                original,
                context.registration.accepted_config_fingerprint,
            )
        }
        WorkspaceEditTarget::New { source, name } => {
            crate::workspace::definition_setup::begin(
                github,
                &services.workspace_edits,
                authority,
                source,
                name,
            )
            .await
        }
    }
}

pub(crate) async fn read_workspace_edit_inner(
    services: &AppServices,
    draft_id: Uuid,
) -> CommandResult<WorkspaceEditSession> {
    let _access = services.acquire_authenticated_command().await?;
    services
        .workspace_edits
        .read(draft_id, registration_authority(services).await?)
}
pub(crate) async fn update_workspace_edit_inner(
    services: &AppServices,
    draft_id: Uuid,
    revision: u64,
    draft: WorkspaceEditDraft,
) -> CommandResult<WorkspaceEditSession> {
    let _access = services.acquire_authenticated_command().await?;
    services.workspace_edits.update(
        draft_id,
        registration_authority(services).await?,
        revision,
        draft,
    )
}
pub(crate) async fn cancel_workspace_edit_inner(
    services: &AppServices,
    draft_id: Uuid,
) -> CommandResult<bool> {
    let _access = services.acquire_authenticated_command().await?;
    services
        .workspace_edits
        .cancel(draft_id, registration_authority(services).await?)
}

#[tauri::command]
pub async fn begin_workspace_edit(
    state: State<'_, AppServices>,
    target: WorkspaceEditTarget,
) -> CommandResult<WorkspaceEditSession> {
    begin_workspace_edit_inner(&state, target).await
}
#[tauri::command]
pub async fn read_workspace_edit(
    state: State<'_, AppServices>,
    draft_id: Uuid,
) -> CommandResult<WorkspaceEditSession> {
    read_workspace_edit_inner(&state, draft_id).await
}
#[tauri::command]
pub async fn update_workspace_edit(
    state: State<'_, AppServices>,
    draft_id: Uuid,
    revision: u64,
    draft: WorkspaceEditDraft,
) -> CommandResult<WorkspaceEditSession> {
    update_workspace_edit_inner(&state, draft_id, revision, draft).await
}
#[tauri::command]
pub async fn cancel_workspace_edit(
    state: State<'_, AppServices>,
    draft_id: Uuid,
) -> CommandResult<bool> {
    cancel_workspace_edit_inner(&state, draft_id).await
}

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
    let before = services.local_settings.workspace_registry().snapshot()?;
    let result = services
        .workspace_management
        .confirm_registration(
            github,
            services.local_settings.workspace_registry(),
            preview_id,
            confirmation,
            authority,
        )
        .await;
    super::workspace_refresh::invalidate_changed_registration(services, &before).await;
    result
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
pub async fn preview_workspace_source_replacement(
    state: State<'_, AppServices>,
    workspace_id: String,
    source: WorkspaceSourceRef,
) -> CommandResult<RegistrationPreview> {
    let _access = state.acquire_authenticated_command().await?;
    let _transition = state.initialization_contexts.lock_mutation().await;
    let authority = registration_authority(&state).await?;
    state
        .workspace_management
        .preview_source_replacement(
            state.github.as_ref().ok_or_else(authentication_required)?,
            state.local_settings.workspace_registry(),
            &workspace_id,
            &source,
            authority,
        )
        .await
}
#[tauri::command]
pub async fn disconnect_registered_workspace(
    app: AppHandle,
    state: State<'_, AppServices>,
    workspace_id: String,
    source_repository_id: String,
) -> CommandResult<()> {
    let _access = state.acquire_authenticated_command().await?;
    let _transition = state.initialization_contexts.lock_mutation().await;
    let before = state.local_settings.workspace_registry().snapshot()?;
    let crate::settings::workspace_registry::RegistrationLookup::Registered(expected) = state
        .local_settings
        .workspace_registry()
        .lookup_id(&workspace_id)?
    else {
        return Err(AppError::new(
            ErrorCode::WorkspaceMissing,
            "등록된 연결을 찾지 못했어요.",
        ));
    };
    if expected.source.repository_id != source_repository_id {
        return Err(AppError::new(
            ErrorCode::WorkspaceChangedSincePreview,
            "설정 저장소가 변경됐어요. 다시 확인해 주세요.",
        ));
    }
    state
        .local_settings
        .workspace_registry()
        .remove_if(&expected)?;
    super::workspace_refresh::invalidate_changed_registration(&state, &before).await;
    let _ = app.emit(
        "workspace-definition-changed",
        serde_json::json!({"workspaceId":workspace_id,"commit":"disconnected"}),
    );
    Ok(())
}

#[tauri::command]
pub async fn confirm_workspace_registration(
    app: AppHandle,
    state: State<'_, AppServices>,
    preview_id: Uuid,
    confirmation: RegistrationConfirmation,
) -> CommandResult<ManagedWorkspaceDetail> {
    let result = confirm_workspace_registration_inner(&state, preview_id, confirmation).await;
    if let Ok(detail) = &result {
        let _=app.emit("workspace-definition-changed",serde_json::json!({"workspaceId":detail.workspace.id,"commit":detail.workspace.provenance.commit}));
    }
    result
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
        assert_eq!(
            apply_workspace_change_inner(&services, Uuid::new_v4(), Uuid::new_v4(), true)
                .await
                .unwrap_err()
                .code,
            ErrorCode::ReauthenticationRequired
        );
        assert_eq!(
            resolve_workspace_change_inner(&services, Uuid::new_v4())
                .await
                .unwrap_err()
                .code,
            ErrorCode::ReauthenticationRequired
        );
        assert!(list_pending_workspace_changes_inner(&services)
            .await
            .is_err());
        assert_eq!(
            prepare_workspace_change_inner(&services, Uuid::new_v4(), 0)
                .await
                .unwrap_err()
                .code,
            ErrorCode::ReauthenticationRequired
        );
        assert_eq!(
            list_workspace_project_candidates_inner(&services, Uuid::new_v4(), None)
                .await
                .unwrap_err()
                .code,
            ErrorCode::ReauthenticationRequired
        );
        assert_eq!(
            resolve_workspace_project_candidate_inner(
                &services,
                Uuid::new_v4(),
                ProjectCandidateRequest::Reference {
                    url: "https://github.com/orgs/team/projects/3".into()
                }
            )
            .await
            .unwrap_err()
            .code,
            ErrorCode::ReauthenticationRequired
        );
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
        assert_eq!(
            begin_workspace_edit_inner(
                &services,
                WorkspaceEditTarget::Existing {
                    workspace_id: "workspace".into()
                }
            )
            .await
            .unwrap_err()
            .code,
            ErrorCode::ReauthenticationRequired
        );
        assert_eq!(
            read_workspace_edit_inner(&services, Uuid::new_v4())
                .await
                .unwrap_err()
                .code,
            ErrorCode::ReauthenticationRequired
        );
        assert_eq!(
            update_workspace_edit_inner(
                &services,
                Uuid::new_v4(),
                0,
                WorkspaceEditDraft::default()
            )
            .await
            .unwrap_err()
            .code,
            ErrorCode::ReauthenticationRequired
        );
        assert_eq!(
            cancel_workspace_edit_inner(&services, Uuid::new_v4())
                .await
                .unwrap_err()
                .code,
            ErrorCode::ReauthenticationRequired
        );
        assert_eq!(
            list_workspace_repository_folders_inner(
                &services,
                Uuid::new_v4(),
                FolderRequest {
                    repository_id: "R1".into(),
                    parent: ".".into(),
                    commit: None,
                    continuation: None
                }
            )
            .await
            .unwrap_err()
            .code,
            ErrorCode::ReauthenticationRequired
        );
    }
}

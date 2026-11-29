//! Local document preparation. This command never commits, pushes or selects.
use crate::{
    error::{AppError, CommandResult, ErrorCode},
    repository::{
        model::{CloneProgress, CloneRequest},
        service::{CloneProgressSink, RepositoryService},
    },
    state::{AppServices, JobRegistry},
    workspace::{
        document_preparation::{managed_parent, prepare_documents, DocumentPreparationPort},
        model::GithubRepositoryRef,
        registered_context::{resolve_registered_workspace, RegisteredWorkspaceContext},
    },
};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::{AppHandle, State};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

struct PreparationPort {
    service: Arc<RepositoryService>,
    github: Arc<crate::github::GithubService>,
    settings: crate::settings::service::LocalSettingsService,
    app_data: PathBuf,
    cancellation: CancellationToken,
}
#[async_trait::async_trait]
impl DocumentPreparationPort for PreparationPort {
    async fn ensure(&self, repository: &GithubRepositoryRef) -> CommandResult<()> {
        let repository = repository.clone();
        let service = self.service.clone();
        let app_data = self.app_data.clone();
        let cancellation = self.cancellation.clone();
        super::docs_repository::run_blocking(move || {
            tauri::async_runtime::block_on(async move {
                if cancellation.is_cancelled() {
                    return Err(cancelled());
                }
                let parent = managed_parent(&app_data, &repository.full_name)?;
                let target = crate::repository::managed::managed_clone_dir(
                    &app_data,
                    &repository.full_name,
                )?;
                if clone_target_exists(&target)? {
                    // Read/verify only: dirty clones are never pulled, reset or checked out.
                    service.inspect_existing(&target, &repository.id).await?;
                } else {
                    service
                        .as_ref()
                        .clone(
                            CloneRequest {
                                repository_id: repository.id.clone(),
                                full_name: repository.full_name.clone(),
                                https_url: format!(
                                    "https://github.com/{}.git",
                                    repository.full_name
                                ),
                                parent_directory: parent,
                            },
                            Arc::new(Progress(cancellation.clone())),
                        )
                        .await?;
                }
                if cancellation.is_cancelled() {
                    return Err(cancelled());
                }
                Ok(())
            })
        })
        .await
    }
    async fn recheck(&self, context: &RegisteredWorkspaceContext) -> CommandResult<()> {
        if self.cancellation.is_cancelled() {
            return Err(cancelled());
        }
        let latest = resolve_registered_workspace(
            &self.github,
            &self.settings,
            &context.workspace.id.to_string(),
        )
        .await?
        .ok_or_else(unavailable)?;
        latest.require_writable()?;
        if latest.registration != context.registration
            || latest.workspace.config_fingerprint != context.workspace.config_fingerprint
            || latest.workspace.provenance.commit != context.workspace.provenance.commit
        {
            return Err(AppError::new(
                ErrorCode::WorkspaceChangedSincePreview,
                "준비 중 연결 정보가 변경됐어요. 다시 확인해 주세요.",
            ));
        }
        Ok(())
    }
}
struct Progress(CancellationToken);
impl CloneProgressSink for Progress {
    fn emit(&self, _progress: CloneProgress) -> bool {
        !self.0.is_cancelled()
    }
    fn begin_finalization(&self) -> bool {
        !self.0.is_cancelled()
    }
}
struct JobGuard(JobRegistry, Uuid);
impl Drop for JobGuard {
    fn drop(&mut self) {
        self.0.finish(self.1);
    }
}
pub(crate) async fn prepare_inner(
    services: &AppServices,
    app_data: &Path,
    workspace_id: &str,
    request_id: Uuid,
) -> CommandResult<()> {
    let _access = services.acquire_authenticated_command().await?;
    let auth = services.auth.clone().ok_or_else(unavailable)?;
    let github = services.github.clone().ok_or_else(unavailable)?;
    let cancellation = CancellationToken::new();
    services
        .clone_jobs
        .try_insert(request_id, cancellation.clone())
        .map_err(|_| {
            AppError::new(
                ErrorCode::CloneFailed,
                "준비 요청이 유효하지 않거나 이미 진행 중이에요.",
            )
        })?;
    let _job = JobGuard(services.clone_jobs.clone(), request_id);
    let _transition = services.initialization_contexts.lock_mutation().await;
    if cancellation.is_cancelled() {
        return Err(cancelled());
    }
    let context = resolve_registered_workspace(&github, &services.local_settings, workspace_id)
        .await?
        .ok_or_else(unavailable)?;
    context.require_writable()?;
    let port = PreparationPort {
        service: Arc::new(RepositoryService::for_clone(
            services.repository_git.clone(),
            github.clone(),
            auth,
        )),
        github,
        settings: services.local_settings.clone(),
        app_data: app_data.to_path_buf(),
        cancellation,
    };
    prepare_documents(context, &services.local_settings, app_data, &port, || {
        services.clone_jobs.begin_completion(request_id)
    })
    .await
}
#[tauri::command]
pub async fn prepare_registered_workspace(
    app: AppHandle,
    state: State<'_, AppServices>,
    workspace_id: String,
    request_id: Uuid,
) -> CommandResult<()> {
    let app_data = super::docs_repository::app_data_dir(&app)?;
    prepare_inner(&state, &app_data, &workspace_id, request_id).await
}
fn clone_target_exists(target: &Path) -> CommandResult<bool> {
    target.try_exists().map_err(|error| {
        AppError::new(
            ErrorCode::CloneFailed,
            "문서 저장소 경로를 확인하지 못했어요.",
        )
        .with_detail("reason", error.to_string())
    })
}

fn unavailable() -> AppError {
    AppError::new(
        ErrorCode::WorkspaceInvalid,
        "연결 정보를 확인하지 못했어요.",
    )
}
fn cancelled() -> AppError {
    AppError::new(ErrorCode::CloneFailed, "문서 준비를 취소했어요.")
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[test]
    fn inaccessible_clone_target_is_not_reported_as_user_cancellation() {
        let temp = tempfile::tempdir().unwrap();
        let target = temp.path().join("loop");
        std::os::unix::fs::symlink("loop", &target).unwrap();
        let error = super::clone_target_exists(&target).unwrap_err();
        assert_eq!(error.code, crate::error::ErrorCode::CloneFailed);
        assert!(!error.message.contains("취소"));
        assert!(error.details.contains_key("reason"));
    }
    use super::*;
    use crate::{
        commands::workspace_activation::tests::{clone_repo, services},
        github::automation_test_support::fixture,
    };
    use serde_json::json;
    #[tokio::test]
    async fn existing_dirty_clone_is_read_only_and_needs_no_credentials() {
        let temp = tempfile::tempdir().unwrap();
        let (s, _) = services(temp.path(), 0).await;
        let root = crate::repository::managed::managed_clone_dir(temp.path(), "team/docs").unwrap();
        std::fs::write(root.join("docs/public.md"), "local edit").unwrap();
        let (github, requests) = fixture(vec![(
            "/repos/team/docs",
            json!({"node_id":"R_DOCS","full_name":"team/docs","name":"docs","owner":{"login":"team"},"default_branch":"main","clone_url":"https://github.com/team/docs.git"}),
        )]);
        let github = Arc::new(github);
        let port = PreparationPort {
            service: Arc::new(RepositoryService::for_inspection(
                s.repository_git.clone(),
                github.clone(),
            )),
            github,
            settings: s.local_settings.clone(),
            app_data: temp.path().to_path_buf(),
            cancellation: CancellationToken::new(),
        };
        port.ensure(&GithubRepositoryRef {
            id: "R_DOCS".into(),
            full_name: "team/docs".into(),
            extra: Default::default(),
        })
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("docs/public.md")).unwrap(),
            "local edit"
        );
        assert!(requests
            .lock()
            .unwrap()
            .iter()
            .all(|(_, body)| body.is_none()));
    }
    #[tokio::test]
    async fn cancelled_preparation_never_looks_up_or_creates_a_clone() {
        let temp = tempfile::tempdir().unwrap();
        let (s, _) = services(temp.path(), 0).await;
        let (github, requests) = fixture(vec![]);
        let github = Arc::new(github);
        let token = CancellationToken::new();
        token.cancel();
        let port = PreparationPort {
            service: Arc::new(RepositoryService::for_inspection(
                s.repository_git.clone(),
                github.clone(),
            )),
            github,
            settings: s.local_settings.clone(),
            app_data: temp.path().to_path_buf(),
            cancellation: token,
        };
        assert!(port
            .ensure(&GithubRepositoryRef {
                id: "R_NEW".into(),
                full_name: "team/new".into(),
                extra: Default::default()
            })
            .await
            .is_err());
        assert!(!temp.path().join("repos/team/new").exists());
        assert!(requests.lock().unwrap().is_empty());
    }
    #[test]
    fn existing_wrong_origin_is_not_replaced() {
        let temp = tempfile::tempdir().unwrap();
        clone_repo(temp.path(), "team/docs", "docs");
        let root = crate::repository::managed::managed_clone_dir(temp.path(), "team/docs").unwrap();
        let repo = git2::Repository::open(&root).unwrap();
        repo.remote_set_url("origin", "https://github.com/other/docs.git")
            .unwrap();
        assert!(!super::super::docs_repository::clone_matches(
            &root,
            "team/docs"
        ));
        assert!(root.join("docs/public.md").exists());
    }
    #[tokio::test]
    async fn unauthenticated_preparation_does_not_read_real_settings() {
        let temp = tempfile::tempdir().unwrap();
        let (s, store) = services(temp.path(), 0).await;
        let before = store.0.lock().unwrap().clone();
        assert_eq!(
            prepare_inner(&s, temp.path(), "anything", Uuid::new_v4())
                .await
                .unwrap_err()
                .code,
            ErrorCode::ReauthenticationRequired
        );
        assert_eq!(*store.0.lock().unwrap(), before);
    }
}

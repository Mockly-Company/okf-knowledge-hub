//! Prepare all registered document repositories before changing the selection.
use super::{model::GithubRepositoryRef, registered_context::RegisteredWorkspaceContext};
use crate::{
    error::{AppError, ErrorCode},
    settings::service::LocalSettingsService,
};
use std::path::Path;

#[async_trait::async_trait]
pub(crate) trait DocumentPreparationPort: Send + Sync {
    async fn ensure(&self, repository: &GithubRepositoryRef) -> Result<(), AppError>;
    async fn recheck(&self, _context: &RegisteredWorkspaceContext) -> Result<(), AppError> {
        Ok(())
    }
}
pub(crate) async fn prepare_documents(
    context: RegisteredWorkspaceContext,
    settings: &LocalSettingsService,
    app_data: &Path,
    port: &dyn DocumentPreparationPort,
    complete: impl Fn() -> bool,
) -> Result<(), AppError> {
    context.require_writable()?;
    let mut primary = None;
    for scope in &context.workspace.document_repositories {
        if !matches!(settings.workspace_registry().lookup_id(&context.workspace.id.to_string())?,crate::settings::workspace_registry::RegistrationLookup::Registered(ref entry) if entry==&context.registration)
        {
            return Err(unavailable());
        }
        port.ensure(&scope.repository).await?;
        let root =
            crate::repository::managed::managed_clone_dir(app_data, &scope.repository.full_name)?
                .canonicalize()
                .map_err(|_| unavailable())?;
        let boundary = app_data
            .canonicalize()
            .map_err(|_| unavailable())?
            .join("repos");
        if !root.starts_with(boundary) {
            return Err(unavailable());
        }
        crate::settings::service::verify_registered_root(&root, &scope.repository.full_name)?;
        if scope.repository.id == context.workspace.docs_repository.id {
            primary = Some(root);
        }
    }
    port.recheck(&context).await?;
    if !complete() {
        return Err(AppError::new(
            ErrorCode::CloneFailed,
            "문서 준비를 취소했어요.",
        ));
    }
    primary.ok_or_else(unavailable)?;
    Ok(())
}
fn unavailable() -> AppError {
    AppError::new(
        ErrorCode::WorkspaceInvalid,
        "워크스페이스 연결이 변경됐어요. 다시 확인해 주세요.",
    )
}

/// The app controls the destination. Never follow an owner/repos symlink.
pub(crate) fn managed_parent(
    app_data: &Path,
    full_name: &str,
) -> Result<std::path::PathBuf, AppError> {
    let base = app_data.canonicalize().map_err(|_| unavailable())?;
    let target = crate::repository::managed::managed_clone_dir(&base, full_name)?;
    let parent = target.parent().ok_or_else(unavailable)?;
    let mut current = base.clone();
    for segment in parent
        .strip_prefix(&base)
        .map_err(|_| unavailable())?
        .components()
    {
        current.push(segment);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {}
            Ok(_) => return Err(unavailable()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&current).map_err(|_| unavailable())?
            }
            Err(_) => return Err(unavailable()),
        }
    }
    if std::fs::symlink_metadata(&target).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(unavailable());
    }
    Ok(parent.to_path_buf())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn managed_destination_rejects_symlinks_without_touching_the_target() {
        let temp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), temp.path().join("repos")).unwrap();
        assert!(managed_parent(temp.path(), "team/docs").is_err());
        assert!(!outside.path().join("team").exists());
    }
    use crate::commands::workspace_activation::tests::{clone_repo, services, ID};
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    };
    struct Fake<'a> {
        root: &'a Path,
        calls: Mutex<Vec<String>>,
        fail: AtomicBool,
    }
    #[async_trait::async_trait]
    impl DocumentPreparationPort for Fake<'_> {
        async fn ensure(&self, repository: &GithubRepositoryRef) -> Result<(), AppError> {
            self.calls
                .lock()
                .unwrap()
                .push(repository.full_name.clone());
            if repository.full_name == "team/notes" && self.fail.load(Ordering::SeqCst) {
                return Err(AppError::new(ErrorCode::CloneFailed, "네트워크 오류"));
            }
            let root =
                crate::repository::managed::managed_clone_dir(self.root, &repository.full_name)?;
            if !root.exists() {
                clone_repo(
                    self.root,
                    &repository.full_name,
                    if repository.full_name == "team/docs" {
                        "docs"
                    } else {
                        "notes"
                    },
                );
            }
            Ok(())
        }
    }
    async fn context(s: &crate::state::AppServices) -> RegisteredWorkspaceContext {
        super::super::registered_context::resolve_registered_workspace(
            s.github.as_ref().unwrap(),
            &s.local_settings,
            ID,
        )
        .await
        .unwrap()
        .unwrap()
    }
    #[tokio::test]
    async fn missing_clones_can_be_prepared_in_app_without_code_repositories() {
        let temp = tempfile::tempdir().unwrap();
        let (s, _) = services(temp.path(), 2).await;
        for name in ["team/docs", "team/notes"] {
            std::fs::remove_dir_all(
                crate::repository::managed::managed_clone_dir(temp.path(), name).unwrap(),
            )
            .unwrap();
        }
        let port = Fake {
            root: temp.path(),
            calls: Mutex::default(),
            fail: AtomicBool::new(false),
        };
        prepare_documents(
            context(&s).await,
            &s.local_settings,
            temp.path(),
            &port,
            || true,
        )
        .await
        .unwrap();
        assert_eq!(
            port.calls.lock().unwrap().as_slice(),
            ["team/docs", "team/notes"]
        );
        assert!(s
            .local_settings
            .workspace_registry()
            .snapshot()
            .unwrap()
            .active_workspace_id
            .is_none());
        crate::commands::workspace_activation::activate_operational_workspace_inner(
            &s,
            temp.path(),
            ID,
        )
        .await
        .unwrap();
        assert_eq!(
            s.local_settings
                .workspace_registry()
                .snapshot()
                .unwrap()
                .active_workspace_id
                .unwrap()
                .to_string(),
            ID
        );
    }
    #[tokio::test]
    async fn partial_failure_and_cancellation_keep_previous_selection() {
        let temp = tempfile::tempdir().unwrap();
        let (s, store) = services(temp.path(), 3).await;
        let before = store.0.lock().unwrap().clone();
        let port = Fake {
            root: temp.path(),
            calls: Mutex::default(),
            fail: AtomicBool::new(true),
        };
        assert!(prepare_documents(
            context(&s).await,
            &s.local_settings,
            temp.path(),
            &port,
            || true
        )
        .await
        .is_err());
        assert_eq!(*store.0.lock().unwrap(), before);
        port.fail.store(false, Ordering::SeqCst);
        assert!(prepare_documents(
            context(&s).await,
            &s.local_settings,
            temp.path(),
            &port,
            || false
        )
        .await
        .is_err());
        assert_eq!(*store.0.lock().unwrap(), before);
        prepare_documents(
            context(&s).await,
            &s.local_settings,
            temp.path(),
            &port,
            || true,
        )
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn dirty_clone_is_never_reset() {
        let temp = tempfile::tempdir().unwrap();
        let (s, _) = services(temp.path(), 1).await;
        let root = crate::repository::managed::managed_clone_dir(temp.path(), "team/docs").unwrap();
        std::fs::write(root.join("docs/public.md"), "unsaved user text").unwrap();
        let port = Fake {
            root: temp.path(),
            calls: Mutex::default(),
            fail: AtomicBool::new(false),
        };
        prepare_documents(
            context(&s).await,
            &s.local_settings,
            temp.path(),
            &port,
            || true,
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("docs/public.md")).unwrap(),
            "unsaved user text"
        );
    }
}

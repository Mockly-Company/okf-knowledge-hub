use super::docs_repository::{ActivatedHubWorkspace, HubWorkspaceList};
use crate::{
    error::{AppError, CommandResult, ErrorCode},
    settings::workspace_registry::RegistrationLookup,
    state::AppServices,
    workspace::registered_context::{resolve_registered_workspace, RegisteredWorkspaceContext},
};
use std::path::Path;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationalWorkspaceList {
    pub workspaces: Vec<crate::settings::model::HubWorkspace>,
    pub active_workspace_id: Option<String>,
    pub active_docs_connected: bool,
    pub registered_workspace_ids: Vec<String>,
}
impl From<HubWorkspaceList> for OperationalWorkspaceList {
    fn from(list: HubWorkspaceList) -> Self {
        Self {
            workspaces: list.workspaces,
            active_workspace_id: list.active_workspace_id,
            active_docs_connected: list.active_docs_connected,
            registered_workspace_ids: vec![],
        }
    }
}

pub(crate) async fn list_operational_workspaces_inner(
    services: &AppServices,
    app_data: &Path,
) -> CommandResult<OperationalWorkspaceList> {
    let settings = &services.local_settings;
    let snapshot = settings.workspace_registry().snapshot()?;
    if snapshot.registrations.is_empty() && snapshot.removed_legacy_ids.is_empty() {
        return super::docs_repository::list_hub_workspaces_inner(settings, app_data)
            .map(Into::into);
    }
    let mut workspaces = vec![];
    let mut ids = vec![];
    for entry in &snapshot.registrations {
        let context = read_context(services, &entry.workspace_id.to_string()).await?;
        ids.push(context.workspace.id.to_string());
        workspaces.push(crate::settings::service::registered_hub_workspace(&context));
        if snapshot.active_workspace_id == Some(entry.workspace_id) {
            let activated = verified_document_clones(app_data, &context)
                .and_then(|root| settings.cache_registered_activation(context, root, false));
            if activated.is_err() {
                settings.invalidate_registered_activation_for(entry.workspace_id);
            }
            activated?;
        }
    }
    for workspace in settings.load_hub_workspaces()? {
        if matches!(
            settings.workspace_registry().lookup_id(&workspace.id)?,
            RegistrationLookup::Unregistered
        ) {
            workspaces.push(workspace);
        }
    }
    if snapshot != settings.workspace_registry().snapshot()? {
        return Err(unavailable());
    }
    let active_id = settings
        .load_active_hub_workspace_id()?
        .filter(|id| workspaces.iter().any(|workspace| &workspace.id == id));
    let connected = if snapshot.active_workspace_id.is_some() {
        settings.load_connected_document_workspace().is_ok()
    } else {
        active_id
            .as_ref()
            .and_then(|id| workspaces.iter().find(|workspace| &workspace.id == id))
            .map(|workspace| {
                super::docs_repository::switch_current_to_hub_workspace(
                    settings, app_data, workspace,
                )
            })
            .transpose()?
            .unwrap_or(false)
    };
    Ok(OperationalWorkspaceList {
        workspaces,
        active_workspace_id: active_id,
        active_docs_connected: connected,
        registered_workspace_ids: ids,
    })
}

pub(crate) async fn activate_operational_workspace_inner(
    services: &AppServices,
    app_data: &Path,
    id: &str,
) -> CommandResult<ActivatedHubWorkspace> {
    let settings = &services.local_settings;
    match settings.workspace_registry().lookup_id(id)? {
        RegistrationLookup::Registered(_) => {
            let context = read_context(services, id).await?;
            let target_id = context.workspace.id;
            let activated = verified_document_clones(app_data, &context)
                .and_then(|root| settings.cache_registered_activation(context, root, true));
            if activated.is_err()
                && settings
                    .workspace_registry()
                    .snapshot()?
                    .active_workspace_id
                    == Some(target_id)
            {
                settings.invalidate_registered_activation_for(target_id);
            }
            let active = activated?;
            Ok(ActivatedHubWorkspace {
                workspace: active.hub_workspace(),
                docs_connected: true,
            })
        }
        RegistrationLookup::Removed => Err(AppError::new(
            ErrorCode::WorkspaceMissing,
            "해제된 워크스페이스입니다.",
        )),
        RegistrationLookup::Unregistered => {
            let result =
                super::docs_repository::set_active_hub_workspace_inner(settings, app_data, id)?;
            if settings
                .workspace_registry()
                .snapshot()?
                .active_workspace_id
                .is_some()
            {
                settings.workspace_registry().clear_selection()?;
            }
            settings.invalidate_registered_activation();
            Ok(result)
        }
    }
}

async fn read_context(
    services: &AppServices,
    id: &str,
) -> CommandResult<RegisteredWorkspaceContext> {
    let github = services.github.as_ref().ok_or_else(unavailable)?;
    let result = resolve_registered_workspace(github, &services.local_settings, id)
        .await
        .and_then(|context| context.ok_or_else(unavailable));
    if result.is_err()
        && services
            .local_settings
            .workspace_registry()
            .resolve_id(id)?
            == services
                .local_settings
                .workspace_registry()
                .snapshot()?
                .active_workspace_id
    {
        if let Some(id) = services
            .local_settings
            .workspace_registry()
            .resolve_id(id)?
        {
            services
                .local_settings
                .invalidate_registered_activation_for(id);
        }
    }
    result
}
pub(crate) async fn refresh_registered_activation(services: &AppServices) -> CommandResult<()> {
    let _transition = services.initialization_contexts.lock_mutation().await;
    let Some(id) = services
        .local_settings
        .workspace_registry()
        .snapshot()?
        .active_workspace_id
    else {
        return Ok(());
    };
    let result = async {
        let context = read_context(services, &id.to_string()).await?;
        let app_data = services
            .document_cache_root
            .parent()
            .ok_or_else(unavailable)?;
        let root = verified_document_clones(app_data, &context)?;
        services
            .local_settings
            .cache_registered_activation(context, root, false)?;
        Ok(())
    }
    .await;
    if result.is_err() {
        services
            .local_settings
            .invalidate_registered_activation_for(id);
    }
    result
}
fn verified_document_clones(
    app_data: &Path,
    context: &RegisteredWorkspaceContext,
) -> CommandResult<std::path::PathBuf> {
    context.require_writable()?;
    let boundary = app_data
        .canonicalize()
        .map_err(|_| unavailable())?
        .join("repos");
    let mut primary = None;
    for scope in &context.workspace.document_repositories {
        let root =
            crate::repository::managed::managed_clone_dir(app_data, &scope.repository.full_name)?
                .canonicalize()
                .map_err(|_| {
                    AppError::new(
                        ErrorCode::CloneFailed,
                        "문서 저장소의 로컬 복제본을 먼저 받아 주세요.",
                    )
                    .with_detail("repository", &scope.repository.full_name)
                })?;
        if !root.starts_with(&boundary) {
            return Err(unavailable());
        }
        crate::settings::service::verify_registered_root(&root, &scope.repository.full_name)?;
        if scope.repository.id == context.workspace.docs_repository.id {
            primary = Some(root);
        }
    }
    primary.ok_or_else(unavailable)
}
fn unavailable() -> AppError {
    AppError::new(
        ErrorCode::WorkspaceInvalid,
        "워크스페이스 연결 정보를 확인하지 못했어요.",
    )
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::{
        github::automation_test_support::{fixture, Replies},
        settings::{
            service::{LocalSettingsService, LocalSettingsStore},
            workspace_registry::WorkspaceRegistration,
        },
        workspace::shared::{SharedWorkspaceLookup, WorkspaceSourceRef},
    };
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::json;
    use std::collections::BTreeMap;
    use std::sync::{Arc, Mutex};
    pub(crate) const ID: &str = "d5b90530-6041-47e3-a348-2bff3642d5fb";
    #[derive(Clone, Default)]
    pub(crate) struct Store(pub Arc<Mutex<BTreeMap<String, String>>>);
    impl LocalSettingsStore for Store {
        fn read(&self, key: &str) -> CommandResult<Option<String>> {
            Ok(self.0.lock().unwrap().get(key).cloned())
        }
        fn write(&self, key: &str, value: &str) -> CommandResult<()> {
            self.0.lock().unwrap().insert(key.into(), value.into());
            Ok(())
        }
        fn remove(&self, key: &str) -> CommandResult<()> {
            self.0.lock().unwrap().remove(key);
            Ok(())
        }
    }
    pub(crate) fn yaml() -> String {
        format!("schema_version: 1\nworkspace:\n  id: {ID}\n  name: Shared workspace\ndocuments:\n  repositories:\n    - repository: {{id: R_DOCS, full_name: team/docs}}\n      roots: [{{path: docs, exclude: [docs/private]}}]\n    - repository: {{id: R_NOTES, full_name: team/notes}}\n      roots: [{{path: notes, exclude: [notes/private]}}]\n")
    }
    pub(crate) fn replies(text: &str) -> Replies {
        vec![
            (
                "/repos/team/source",
                json!({"node_id":"R_SOURCE","full_name":"team/source","default_branch":"main","fork":false}),
            ),
            (
                "/repos/team/source/commits/main",
                json!({"sha":"a".repeat(40)}),
            ),
            (
                "/repos/team/source/git/trees/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                json!({"truncated":false,"tree":[{"path":".okf/workspace.yml","sha":"C","type":"blob","mode":"100644","size":text.len()}]}),
            ),
            (
                "/repos/team/source/git/blobs/C",
                json!({"encoding":"base64","content":STANDARD.encode(text)}),
            ),
            (
                "/repos/team/docs",
                json!({"node_id":"R_DOCS","full_name":"team/docs","default_branch":"main"}),
            ),
            (
                "/repos/team/docs/commits/main",
                json!({"sha":"b".repeat(40)}),
            ),
            (
                "/repos/team/notes",
                json!({"node_id":"R_NOTES","full_name":"team/notes","default_branch":"main"}),
            ),
            (
                "/repos/team/notes/commits/main",
                json!({"sha":"c".repeat(40)}),
            ),
        ]
    }
    pub(crate) fn clone_repo(app_data: &Path, name: &str, folder: &str) {
        let root = crate::repository::managed::managed_clone_dir(app_data, name).unwrap();
        std::fs::create_dir_all(root.join(folder).join("private")).unwrap();
        std::fs::write(
            root.join(folder).join("public.md"),
            "---\ntitle: Public\n---\nsearchable public",
        )
        .unwrap();
        std::fs::write(
            root.join(folder).join("private/secret.md"),
            "---\ntitle: Private\n---\nsecretneedle",
        )
        .unwrap();
        let repo = git2::Repository::init(&root).unwrap();
        repo.remote("origin", &format!("https://github.com/{name}.git"))
            .unwrap();
        let mut index = repo.index().unwrap();
        index
            .add_all(["*"], git2::IndexAddOption::DEFAULT, None)
            .unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let signature = git2::Signature::now("Test", "test@example.invalid").unwrap();
        repo.commit(
            Some("refs/heads/main"),
            &signature,
            &signature,
            "fixture",
            &tree,
            &[],
        )
        .unwrap();
        repo.set_head("refs/heads/main").unwrap();
    }
    pub(crate) async fn services(app_data: &Path, lookup_count: usize) -> (AppServices, Store) {
        let store = Store::default();
        let settings = LocalSettingsService::new(store.clone());
        let source = WorkspaceSourceRef {
            repository_id: "R_SOURCE".into(),
            full_name: "team/source".into(),
        };
        let (github, _) = fixture(replies(&yaml()));
        let SharedWorkspaceLookup::Found { workspace } =
            crate::workspace::shared_read::read_shared_workspace(&github, &source, None)
                .await
                .unwrap()
        else {
            panic!("fixture")
        };
        settings
            .workspace_registry()
            .confirm_registration(WorkspaceRegistration {
                workspace_id: workspace.id,
                source,
                accepted_commit: workspace.provenance.commit,
                accepted_config_fingerprint: workspace.config_fingerprint,
                accepted_target_fingerprint: workspace.target_fingerprint,
                legacy_ids: vec!["old-id".into()],
            })
            .unwrap();
        clone_repo(app_data, "team/docs", "docs");
        clone_repo(app_data, "team/notes", "notes");
        let mut responses = vec![];
        for _ in 0..lookup_count {
            responses.extend(replies(&yaml()));
        }
        let (github, _) = fixture(responses);
        let mut services = AppServices::new(settings).with_documents(
            crate::documents::runtime::DocumentRuntime::new(),
            app_data.join("document-search"),
        );
        services.github = Some(Arc::new(github));
        (services, store)
    }
    #[tokio::test]
    async fn sidebar_lists_registration_without_selecting_or_changing_legacy_settings() {
        let temp = tempfile::tempdir().unwrap();
        let (services, store) = services(temp.path(), 1).await;
        let before = store.0.lock().unwrap().clone();
        let list = list_operational_workspaces_inner(&services, temp.path())
            .await
            .unwrap();
        assert_eq!(list.workspaces.len(), 1);
        assert_eq!(list.workspaces[0].id, ID);
        assert_eq!(
            list.workspaces[0]
                .docs_repository
                .as_ref()
                .unwrap()
                .full_name,
            "team/docs"
        );
        assert!(list.active_workspace_id.is_none());
        assert_eq!(*store.0.lock().unwrap(), before);
    }
    #[tokio::test]
    async fn explicit_selection_uses_remote_identity_without_a_primary_yaml() {
        let temp = tempfile::tempdir().unwrap();
        let (services, _) = services(temp.path(), 1).await;
        let activated = activate_operational_workspace_inner(&services, temp.path(), "old-id")
            .await
            .unwrap();
        assert_eq!(activated.workspace.id, ID);
        assert!(activated.docs_connected);
        let connected = services
            .local_settings
            .load_connected_document_workspace()
            .unwrap();
        assert_eq!(connected.workspace_id.to_string(), ID);
        assert_eq!(connected.repository_full_name, "team/docs");
        assert_eq!(connected.document_roots, ["docs"]);
        assert!(!connected
            .repository_root
            .join(".okf/workspace.yml")
            .exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn contained_clone_alias_is_accepted_but_retargeting_outside_is_rejected() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let (services, _) = services(temp.path(), 2).await;
        let root = crate::repository::managed::managed_clone_dir(temp.path(), "team/docs").unwrap();
        let actual = root.with_file_name("docs-actual");
        std::fs::rename(&root, &actual).unwrap();
        symlink(&actual, &root).unwrap();
        let activated = activate_operational_workspace_inner(&services, temp.path(), ID)
            .await
            .unwrap();
        assert!(activated.docs_connected);
        assert_eq!(
            services
                .local_settings
                .load_connected_document_workspace()
                .unwrap()
                .repository_root,
            actual.canonicalize().unwrap()
        );
        std::fs::remove_file(&root).unwrap();
        clone_repo(outside.path(), "team/docs", "docs");
        let outside_root =
            crate::repository::managed::managed_clone_dir(outside.path(), "team/docs").unwrap();
        symlink(&outside_root, &root).unwrap();
        assert!(
            activate_operational_workspace_inner(&services, temp.path(), ID)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn legacy_edits_cannot_rewrite_a_registered_alias() {
        let temp = tempfile::tempdir().unwrap();
        let (services, store) = services(temp.path(), 0).await;
        store.write(crate::settings::service::HUB_WORKSPACES_KEY,&json!([{"id":"old-id","title":"Old","docsRepository":{"repositoryId":"R_DOCS","fullName":"team/docs"}}]).to_string()).unwrap();
        let before = store.0.lock().unwrap().clone();
        assert!(services
            .local_settings
            .remove_hub_workspace("old-id")
            .is_err());
        assert_eq!(*store.0.lock().unwrap(), before);
    }

    #[tokio::test]
    async fn persisted_registered_selection_is_rehydrated_without_legacy_writes() {
        let temp = tempfile::tempdir().unwrap();
        let (services, store) = services(temp.path(), 1).await;
        services
            .local_settings
            .workspace_registry()
            .select(uuid::Uuid::parse_str(ID).unwrap())
            .unwrap();
        assert!(services
            .local_settings
            .load_connected_document_workspace()
            .is_err());
        let before = store.0.lock().unwrap().clone();
        let list = list_operational_workspaces_inner(&services, temp.path())
            .await
            .unwrap();
        assert_eq!(list.active_workspace_id.as_deref(), Some(ID));
        assert!(list.active_docs_connected);
        assert_eq!(
            services
                .local_settings
                .load_connected_document_workspace()
                .unwrap()
                .workspace_id
                .to_string(),
            ID
        );
        assert_eq!(*store.0.lock().unwrap(), before);
    }

    #[tokio::test]
    async fn current_repository_query_rehydrates_registered_selection_before_sidebar_load() {
        let temp = tempfile::tempdir().unwrap();
        let (services, store) = services(temp.path(), 1).await;
        services
            .local_settings
            .workspace_registry()
            .select(uuid::Uuid::parse_str(ID).unwrap())
            .unwrap();
        let before = store.0.lock().unwrap().clone();
        let current = crate::commands::workspace::get_current_workspace_inner(&services)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(current.summary.as_ref().unwrap().id.to_string(), ID);
        assert_eq!(current.repository.as_ref().unwrap().full_name, "team/docs");
        assert!(current.okf);
        assert_eq!(*store.0.lock().unwrap(), before);
    }

    #[tokio::test]
    async fn unrelated_source_commit_does_not_expire_an_unchanged_document_scope() {
        let temp = tempfile::tempdir().unwrap();
        let (mut services, _) = services(temp.path(), 1).await;
        activate_operational_workspace_inner(&services, temp.path(), ID)
            .await
            .unwrap();
        let guard = services
            .local_settings
            .registered_document_guard()
            .unwrap()
            .unwrap();
        let mut responses = replies(&yaml());
        responses[1].1 = json!({"sha":"d".repeat(40)});
        responses[2].0 = "/repos/team/source/git/trees/dddddddddddddddddddddddddddddddddddddddd";
        services.github = Some(Arc::new(fixture(responses).0));
        refresh_registered_activation(&services).await.unwrap();
        guard.ensure_current().unwrap();
        assert_eq!(
            services
                .local_settings
                .registered_activation()
                .unwrap()
                .unwrap()
                .context
                .workspace
                .provenance
                .commit,
            "d".repeat(40)
        );
    }

    #[tokio::test]
    async fn failed_other_selection_preserves_current_but_failed_active_refresh_invalidates_documents(
    ) {
        use crate::github::automation_test_support::fixture_http;
        let temp = tempfile::tempdir().unwrap();
        let (mut services, store) = services(temp.path(), 1).await;
        activate_operational_workspace_inner(&services, temp.path(), ID)
            .await
            .unwrap();
        let guard = services
            .local_settings
            .registered_document_guard()
            .unwrap()
            .unwrap();
        let mut other = services
            .local_settings
            .workspace_registry()
            .snapshot()
            .unwrap()
            .registrations[0]
            .clone();
        other.workspace_id = uuid::Uuid::new_v4();
        other.legacy_ids.clear();
        other.source = WorkspaceSourceRef {
            repository_id: "R_OTHER".into(),
            full_name: "team/other".into(),
        };
        let other_id = other.workspace_id.to_string();
        services
            .local_settings
            .workspace_registry()
            .confirm_registration(other)
            .unwrap();
        services.github = Some(Arc::new(
            fixture_http(vec![("/repos/team/other", 403, json!({}))]).0,
        ));
        let before = store.0.lock().unwrap().clone();
        assert!(
            activate_operational_workspace_inner(&services, temp.path(), &other_id)
                .await
                .is_err()
        );
        guard.ensure_current().unwrap();
        assert_eq!(*store.0.lock().unwrap(), before);
        services.github = Some(Arc::new(
            fixture_http(vec![("/repos/team/source", 403, json!({}))]).0,
        ));
        assert!(refresh_registered_activation(&services).await.is_err());
        assert_eq!(
            guard.ensure_current().unwrap_err().code,
            ErrorCode::DocumentSessionStale
        );
        assert!(services
            .local_settings
            .load_connected_document_workspace()
            .is_err());
        assert_eq!(*store.0.lock().unwrap(), before);
    }

    #[tokio::test]
    async fn missing_secondary_clone_does_not_partially_activate() {
        let temp = tempfile::tempdir().unwrap();
        let (services, store) = services(temp.path(), 1).await;
        std::fs::remove_dir_all(
            crate::repository::managed::managed_clone_dir(temp.path(), "team/notes").unwrap(),
        )
        .unwrap();
        let before = store.0.lock().unwrap().clone();
        assert_eq!(
            activate_operational_workspace_inner(&services, temp.path(), ID)
                .await
                .unwrap_err()
                .code,
            ErrorCode::CloneFailed
        );
        assert!(services
            .local_settings
            .workspace_registry()
            .snapshot()
            .unwrap()
            .active_workspace_id
            .is_none());
        assert_eq!(*store.0.lock().unwrap(), before);
    }
}

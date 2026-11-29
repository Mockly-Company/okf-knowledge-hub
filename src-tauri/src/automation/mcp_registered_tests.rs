use super::mcp_workspace::McpWorkspaceCatalog;
use super::*;
use crate::github::automation_test_support::{fixture, fixture_http, Replies};
use crate::settings::{service::LocalSettingsService, workspace_registry::WorkspaceRegistration};
use crate::workspace::{
    management::{ManagedWorkspaceRead, RegistrationAuthority, WorkspaceManagementService},
    shared::{SharedWorkspaceLookup, WorkspaceSourceRef},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;

pub(super) const ID: &str = "d5b90530-6041-47e3-a348-2bff3642d5fb";
const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
#[tokio::test]
async fn saved_v2_definition_is_shared_by_app_and_an_already_loaded_mcp_without_switching_selection(
) {
    let dir = tempfile::tempdir().unwrap();
    let settings = setup(dir.path()).await;
    let mut runtime = AutomationRuntime::load(&AutomationOverrides {
        app_data_dir: Some(dir.path().into()),
        ..Default::default()
    })
    .unwrap();
    let before = settings.workspace_registry().snapshot().unwrap();
    let text=format!("schema_version: 2\nworkspace: {{id: {ID}, name: Updated team}}\ndocuments:\n  repositories:\n    - repository: {{id: R_DOCS, full_name: team/docs}}\n      rules: [{{path: docs, action: include}}, {{path: docs/private, action: exclude}}, {{path: docs/private/public, action: include}}]\n    - repository: {{id: R_NOTES, full_name: team/notes}}\n      rules: [{{path: notes, action: include}}]\nrepositories:\n  - {{key: app, label: App, github: {{id: R_APP, full_name: team/app}}, roles: [frontend, backend]}}\ngithub:\n  projects:\n    - {{id: P1, owner: team, number: 1, scope: organization}}\n    - {{id: P2, owner: team, number: 2, scope: organization}}\n  active_project_id: P2\n");
    let responses = || {
        let mut r = replies(&text);
        r[1].1 = json!({"sha":"b".repeat(40)});
        r[2].0 = "/repos/team/source/git/trees/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        r.insert(
            7,
            (
                "/repos/team/notes",
                json!({"node_id":"R_NOTES","full_name":"team/notes","default_branch":"main"}),
            ),
        );
        r.insert(8, ("/repos/team/notes/commits/main", json!({"sha":SHA})));
        r
    };
    let (github, _) = fixture(responses());
    let SharedWorkspaceLookup::Found { workspace } =
        crate::workspace::shared_read::read_shared_workspace(&github, &source(), None)
            .await
            .unwrap()
    else {
        panic!("v2")
    };
    let mut registration = before.registrations[0].clone();
    registration.accepted_commit = workspace.provenance.commit.clone();
    registration.accepted_config_fingerprint = workspace.config_fingerprint.clone();
    registration.accepted_target_fingerprint = workspace.target_fingerprint.clone();
    settings
        .workspace_registry()
        .confirm_registration(registration)
        .unwrap();
    let (app_github, _) = fixture(responses());
    let ManagedWorkspaceRead::Live { detail } = WorkspaceManagementService::default()
        .read_workspace(
            &app_github,
            &settings,
            ID,
            RegistrationAuthority {
                account_id: 1,
                auth_generation: 1,
            },
        )
        .await
        .unwrap()
    else {
        panic!("app")
    };
    let (mcp_github, _) = fixture(responses());
    runtime.test_github = Some(mcp_github);
    let target = McpWorkspaceCatalog::new(&runtime)
        .resolve_current(None)
        .await
        .unwrap();
    let mcp = &target.shared.as_ref().unwrap().workspace;
    assert_eq!(detail.workspace.provenance.commit, "b".repeat(40));
    assert_eq!(detail.workspace.provenance.commit, mcp.provenance.commit);
    assert_eq!(detail.workspace.config_fingerprint, mcp.config_fingerprint);
    assert_eq!(detail.workspace.target_fingerprint, mcp.target_fingerprint);
    assert_eq!(
        serde_json::to_value(&detail.workspace.document_repositories).unwrap(),
        serde_json::to_value(&mcp.document_repositories).unwrap()
    );
    assert_eq!(mcp.document_repositories.len(), 2);
    assert_eq!(mcp.code_repositories[0].roles.len(), 2);
    assert_eq!(mcp.default_project_id.as_deref(), Some("P2"));
    assert_eq!(
        settings
            .workspace_registry()
            .snapshot()
            .unwrap()
            .active_workspace_id,
        before.active_workspace_id
    );
}
fn source() -> WorkspaceSourceRef {
    WorkspaceSourceRef {
        repository_id: "R_SOURCE".into(),
        full_name: "team/source".into(),
    }
}
pub(super) fn yaml() -> String {
    format!("schema_version: 1\nworkspace:\n  id: {ID}\n  name: Registered team\ndocuments:\n  repository: {{id: R_DOCS, full_name: team/docs}}\n  roots: [{{path: docs, exclude: [docs/private]}}]\nrepositories:\n  - {{key: app, label: App, github: {{id: R_APP, full_name: team/app}}, roles: [frontend, backend]}}\nassignees:\n  frontend: alice\ngithub:\n  projects:\n    - {{id: P1, owner: team, number: 1, scope: organization}}\n    - {{id: P2, owner: team, number: 2, scope: organization}}\n  active_project_id: P2\n")
}
pub(super) fn replies(text: &str) -> Replies {
    vec![
        (
            "/repos/team/source",
            json!({"node_id":"R_SOURCE","full_name":"team/source","default_branch":"main","fork":false}),
        ),
        ("/repos/team/source/commits/main", json!({"sha":SHA})),
        (
            "/repos/team/source/git/trees/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            json!({"truncated":false,"tree":[{"path":".okf/workspace.yml","sha":"CONFIG","type":"blob","mode":"100644","size":text.len()},{"path":".okf/AGENTS.md","sha":"RULES","type":"blob","mode":"100644","size":11}]}),
        ),
        (
            "/repos/team/source/git/blobs/CONFIG",
            json!({"encoding":"base64","content":STANDARD.encode(text)}),
        ),
        (
            "/repos/team/source/git/blobs/RULES",
            json!({"encoding":"base64","content":STANDARD.encode("Team rules\n")}),
        ),
        (
            "/repos/team/docs",
            json!({"node_id":"R_DOCS","full_name":"team/docs","default_branch":"main"}),
        ),
        ("/repos/team/docs/commits/main", json!({"sha":SHA})),
        (
            "/repos/team/app",
            json!({"node_id":"R_APP","full_name":"team/app","default_branch":"main"}),
        ),
        ("/repos/team/app/commits/main", json!({"sha":SHA})),
        (
            "/graphql",
            json!({"data":{"organization":{"projectV2":{"id":"P1","title":"FE"}}}}),
        ),
        (
            "/graphql",
            json!({"data":{"organization":{"projectV2":{"id":"P2","title":"BE"}}}}),
        ),
    ]
}
pub(super) async fn setup(path: &std::path::Path) -> LocalSettingsService {
    let settings =
        LocalSettingsService::new(JsonFileSettingsStore::new(path.join("settings.json")));
    let (github, _) = fixture(replies(&yaml()));
    let SharedWorkspaceLookup::Found { workspace } =
        crate::workspace::shared_read::read_shared_workspace(&github, &source(), None)
            .await
            .unwrap()
    else {
        panic!("invalid fixture")
    };
    settings
        .workspace_registry()
        .confirm_registration(WorkspaceRegistration {
            workspace_id: workspace.id,
            source: source(),
            accepted_commit: SHA.into(),
            accepted_config_fingerprint: workspace.config_fingerprint,
            accepted_target_fingerprint: workspace.target_fingerprint,
            legacy_ids: vec!["old-project".into()],
        })
        .unwrap();
    settings
        .workspace_registry()
        .select(uuid::Uuid::parse_str(ID).unwrap())
        .unwrap();
    settings
}

#[tokio::test]
async fn registered_startup_and_explicit_alias_use_canonical_id_without_changing_settings() {
    let dir = tempfile::tempdir().unwrap();
    setup(dir.path()).await;
    let before = std::fs::read(dir.path().join("settings.json")).unwrap();
    let load = |id: Option<&str>| {
        AutomationRuntime::load(&AutomationOverrides {
            app_data_dir: Some(dir.path().into()),
            workspace_id: id.map(String::from),
            ..Default::default()
        })
    };
    assert_eq!(load(None).unwrap().mcp_workspace_id, ID);
    assert_eq!(load(Some("old-project")).unwrap().mcp_workspace_id, ID);
    assert_eq!(
        std::fs::read(dir.path().join("settings.json")).unwrap(),
        before
    );
}

#[tokio::test]
async fn app_and_mcp_read_the_same_registered_source_targets_rules_and_commit() {
    let dir = tempfile::tempdir().unwrap();
    let settings = setup(dir.path()).await;
    let before = std::fs::read(dir.path().join("settings.json")).unwrap();
    let (app_github, app_requests) = fixture(replies(&yaml()));
    let app = WorkspaceManagementService::default()
        .read_workspace(
            &app_github,
            &settings,
            ID,
            RegistrationAuthority {
                account_id: 1,
                auth_generation: 1,
            },
        )
        .await
        .unwrap();
    let ManagedWorkspaceRead::Live { detail } = app else {
        panic!("not live")
    };
    let (github, mcp_requests) = fixture(replies(&yaml()));
    let mut runtime = AutomationRuntime::load(&AutomationOverrides {
        app_data_dir: Some(dir.path().into()),
        ..Default::default()
    })
    .unwrap();
    runtime.test_github = Some(github);
    let target = McpWorkspaceCatalog::new(&runtime)
        .resolve_current(Some("old-project"))
        .await
        .unwrap();
    let shared = target.shared.as_ref().unwrap();
    assert_eq!(shared.workspace.id.to_string(), ID);
    assert_eq!(shared.workspace.source_repository.full_name, "team/source");
    assert_eq!(shared.workspace.docs_repository.full_name, "team/docs");
    assert_eq!(shared.workspace.provenance.commit, SHA);
    assert_eq!(
        detail.workspace.config_fingerprint,
        shared.workspace.config_fingerprint
    );
    assert_eq!(
        detail.workspace.target_fingerprint,
        shared.workspace.target_fingerprint
    );
    assert_eq!(
        serde_json::to_value(&detail.workspace.document_repositories).unwrap(),
        serde_json::to_value(&shared.workspace.document_repositories).unwrap()
    );
    assert_eq!(
        shared.workspace.rules.as_ref().unwrap().text,
        "Team rules\n"
    );
    assert_eq!(
        target
            .workspace
            .projects
            .iter()
            .map(|p| p.id.as_str())
            .collect::<Vec<_>>(),
        ["P1", "P2"]
    );
    assert_eq!(target.project.as_ref().unwrap().id, "P2");
    shared.require_writable().unwrap();
    let mut selected = runtime.for_mcp_target(&target).unwrap();
    selected.select_mcp_project(Some("P1")).unwrap();
    assert_eq!(selected.active_project.as_ref().unwrap().id, "P1");
    assert_eq!(runtime.mcp_workspace_id, ID);
    assert_eq!(
        selected.ai_context.code_repositories[0].full_name,
        "team/app"
    );
    assert_eq!(
        selected.ai_context.assignees.as_ref().unwrap().frontend,
        ["alice"]
    );
    assert!(selected
        .active_context_summary()
        .rules
        .contains("Team rules"));
    assert!(selected.workspace_dir.is_none());
    assert_eq!(
        std::fs::read(dir.path().join("settings.json")).unwrap(),
        before
    );
    for requests in [app_requests, mcp_requests] {
        assert!(requests
            .lock()
            .unwrap()
            .iter()
            .all(|(_, body)| body.is_none()
                || body.as_ref().is_some_and(|body| body["query"]
                    .as_str()
                    .is_some_and(|query| !query.contains("mutation")))));
    }
}

#[tokio::test]
async fn failed_registered_source_never_uses_legacy_or_local_configuration() {
    let dir = tempfile::tempdir().unwrap();
    let settings = setup(dir.path()).await;
    // A usable but obsolete clone/legacy mapping must not rescue a failed source.
    let clone = crate::repository::managed::managed_clone_dir(dir.path(), "team/docs").unwrap();
    std::fs::create_dir_all(clone.join(".okf")).unwrap();
    git2::Repository::init(&clone)
        .unwrap()
        .remote("origin", "https://github.com/team/docs.git")
        .unwrap();
    std::fs::write(
        clone.join(".okf/workspace.yml"),
        yaml().replace("Registered team", "Obsolete clone"),
    )
    .unwrap();
    JsonFileSettingsStore::new(dir.path().join("settings.json")).write(crate::settings::service::HUB_WORKSPACES_KEY, &json!([{"id":"old-project","title":"Obsolete mapping","docsRepository":{"repositoryId":"R_DOCS","fullName":"team/docs"}}]).to_string()).unwrap();
    let before = std::fs::read(dir.path().join("settings.json")).unwrap();
    let (github, requests) = fixture_http(vec![(
        "/repos/team/source",
        403,
        json!({"message":"forbidden"}),
    )]);
    let mut runtime = AutomationRuntime::load(&AutomationOverrides {
        app_data_dir: Some(dir.path().into()),
        ..Default::default()
    })
    .unwrap();
    runtime.test_github = Some(github);
    let error = McpWorkspaceCatalog::new(&runtime)
        .resolve_current(Some("old-project"))
        .await
        .err()
        .unwrap();
    assert_eq!(error.code, crate::error::ErrorCode::GithubPermissionDenied);
    assert_eq!(requests.lock().unwrap().len(), 1);
    assert_eq!(
        std::fs::read(dir.path().join("settings.json")).unwrap(),
        before
    );
    settings
        .workspace_registry()
        .remove(uuid::Uuid::parse_str(ID).unwrap())
        .unwrap();
    let removed = std::fs::read(dir.path().join("settings.json")).unwrap();
    assert!(McpWorkspaceCatalog::new(&runtime)
        .resolve_current(Some("old-project"))
        .await
        .is_err());
    assert_eq!(requests.lock().unwrap().len(), 1);
    assert_eq!(
        std::fs::read(dir.path().join("settings.json")).unwrap(),
        removed
    );
}

#[tokio::test]
async fn changed_targets_require_reconfirmation_but_remain_readable() {
    let dir = tempfile::tempdir().unwrap();
    setup(dir.path()).await;
    let changed = yaml().replace(
        "exclude: [docs/private]",
        "exclude: [docs/private, docs/archive]",
    );
    let (github, _) = fixture(replies(&changed));
    let mut runtime = AutomationRuntime::load(&AutomationOverrides {
        app_data_dir: Some(dir.path().into()),
        ..Default::default()
    })
    .unwrap();
    runtime.test_github = Some(github);
    let target = McpWorkspaceCatalog::new(&runtime)
        .resolve_current(Some(ID))
        .await
        .unwrap();
    let shared = target.shared.unwrap();
    assert!(shared.workspace.registration_required);
    assert!(shared.require_writable().is_err());
}

#[tokio::test]
async fn zero_or_multiple_boards_without_default_do_not_invent_an_active_project() {
    for text in [
        yaml().replace("  active_project_id: P2\n", ""),
        yaml().split("github:\n").next().unwrap().into(),
    ] {
        let dir = tempfile::tempdir().unwrap();
        setup(dir.path()).await;
        let mut responses = replies(&text);
        if !text.contains("github:\n") {
            responses.truncate(responses.len() - 2);
        }
        let (github, _) = fixture(responses);
        let mut runtime = AutomationRuntime::load(&AutomationOverrides {
            app_data_dir: Some(dir.path().into()),
            ..Default::default()
        })
        .unwrap();
        runtime.test_github = Some(github);
        let target = McpWorkspaceCatalog::new(&runtime)
            .resolve_current(None)
            .await
            .unwrap();
        assert!(target.project.is_none());
        let mut runtime = runtime.for_mcp_target(&target).unwrap();
        assert!(runtime.active_project.is_none());
        assert_eq!(
            runtime.ai_context.docs_repository_full_name.as_deref(),
            Some("team/docs")
        );
        if target.workspace.projects.len() == 2 {
            runtime.select_mcp_project(Some("P1")).unwrap();
        } else {
            assert!(runtime.select_mcp_project(Some("P1")).is_err());
        }
    }
}

#[tokio::test]
async fn desktop_switch_does_not_change_an_already_running_mcp_default() {
    use crate::commands::workspace_activation::{
        activate_operational_workspace_inner, tests as app_fixture,
    };
    use crate::documents::runtime::DocumentRuntime;
    use crate::state::AppServices;
    let temp = tempfile::tempdir().unwrap();
    let (seed, _) = app_fixture::services(temp.path(), 0).await;
    let settings = LocalSettingsService::new(JsonFileSettingsStore::new(
        temp.path().join("settings.json"),
    ));
    settings
        .workspace_registry()
        .confirm_registration(
            seed.local_settings
                .workspace_registry()
                .snapshot()
                .unwrap()
                .registrations[0]
                .clone(),
        )
        .unwrap();
    let (github, _) = fixture(app_fixture::replies(&app_fixture::yaml()));
    let mut app = AppServices::new(settings)
        .with_documents(DocumentRuntime::new(), temp.path().join("document-search"));
    app.github = Some(Arc::new(github));
    activate_operational_workspace_inner(&app, temp.path(), ID)
        .await
        .unwrap();
    let mut mcp = AutomationRuntime::load(&AutomationOverrides {
        app_data_dir: Some(temp.path().into()),
        ..Default::default()
    })
    .unwrap();
    JsonFileSettingsStore::new(temp.path().join("settings.json")).write(crate::settings::service::HUB_WORKSPACES_KEY,&json!([{"id":"legacy","title":"Legacy","docsRepository":{"repositoryId":"R_DOCS","fullName":"team/docs"}}]).to_string()).unwrap();
    activate_operational_workspace_inner(&app, temp.path(), "legacy")
        .await
        .unwrap();
    assert!(app
        .local_settings
        .workspace_registry()
        .snapshot()
        .unwrap()
        .active_workspace_id
        .is_none());
    let before = std::fs::read(temp.path().join("settings.json")).unwrap();
    mcp.test_github = Some(fixture(app_fixture::replies(&app_fixture::yaml())).0);
    let selected = McpWorkspaceCatalog::new(&mcp)
        .resolve_current(None)
        .await
        .unwrap();
    assert_eq!(selected.workspace.id, ID);
    assert_eq!(
        std::fs::read(temp.path().join("settings.json")).unwrap(),
        before
    );
}

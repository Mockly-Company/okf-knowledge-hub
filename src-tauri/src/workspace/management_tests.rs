use super::*;
use crate::github::automation_test_support::{fixture, fixture_http, Replies};
use crate::settings::service::LocalSettingsStore;
use crate::settings::workspace_registry::WORKSPACE_REGISTRY_KEY;
use crate::workspace::shared::SHARED_CONFIG_PATH;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{
    atomic::{AtomicI64, Ordering},
    Mutex,
};

const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEXT: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const AUTH: RegistrationAuthority = RegistrationAuthority {
    account_id: 7,
    auth_generation: 4,
};
const ACCEPT: RegistrationConfirmation = RegistrationConfirmation {
    accept: true,
    acknowledge_fork: false,
};
#[tokio::test]
async fn source_replacement_requires_same_uuid_and_unchanged_original_registration() {
    for scenario in ["same", "other_workspace", "registry_changed"] {
        let (service, _, _, registry) = service();
        let id = Uuid::parse_str("d5b90530-6041-47e3-a348-2bff3642d5fb").unwrap();
        let old = WorkspaceRegistration {
            workspace_id: id,
            source: WorkspaceSourceRef {
                repository_id: "R_OLD".into(),
                full_name: "team/old".into(),
            },
            accepted_commit: SHA.into(),
            accepted_config_fingerprint: "b".repeat(64),
            accepted_target_fingerprint: "c".repeat(64),
            legacy_ids: vec!["legacy".into()],
        };
        registry.confirm_registration(old.clone()).unwrap();
        registry.select(id).unwrap();
        let text = if scenario == "other_workspace" {
            yaml("Team").replace(&id.to_string(), &Uuid::new_v4().to_string())
        } else {
            yaml("Team")
        };
        let mut r = replies(&text, SHA, false);
        if scenario != "other_workspace" {
            r.extend(replies(&text, SHA, false));
        }
        let (github, requests) = fixture(r);
        let preview = service
            .preview_source_replacement(&github, &registry, &id.to_string(), &source(), AUTH)
            .await;
        if scenario == "other_workspace" {
            assert!(preview.is_err());
            assert_eq!(registry.snapshot().unwrap().registrations, [old]);
            continue;
        }
        let preview = preview.unwrap();
        if scenario == "registry_changed" {
            let mut changed = old.clone();
            changed.accepted_commit = NEXT.into();
            registry.confirm_registration(changed).unwrap();
        }
        let result = service
            .confirm_registration(
                &github,
                &registry,
                preview.preview_id.unwrap(),
                ACCEPT,
                AUTH,
            )
            .await;
        let snapshot = registry.snapshot().unwrap();
        assert_eq!(snapshot.active_workspace_id, Some(id));
        assert_eq!(snapshot.registrations[0].legacy_ids, ["legacy"]);
        if scenario == "same" {
            assert!(result.is_ok());
            assert_eq!(snapshot.registrations[0].source, source());
        } else {
            assert!(result.is_err());
            assert_eq!(snapshot.registrations[0].source, old.source);
        }
        assert!(requests
            .lock()
            .unwrap()
            .iter()
            .all(|(_, body)| body.is_none()));
    }
}

struct FixedClock(AtomicI64);
impl Clock for FixedClock {
    fn now_unix(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

#[derive(Default)]
struct Store(Mutex<BTreeMap<String, String>>);
impl LocalSettingsStore for Store {
    fn read(&self, key: &str) -> Result<Option<String>, AppError> {
        Ok(self.0.lock().unwrap().get(key).cloned())
    }
    fn write(&self, key: &str, value: &str) -> Result<(), AppError> {
        self.0.lock().unwrap().insert(key.into(), value.into());
        Ok(())
    }
    fn remove(&self, key: &str) -> Result<(), AppError> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

fn source() -> WorkspaceSourceRef {
    WorkspaceSourceRef {
        repository_id: "R_SOURCE".into(),
        full_name: "team/source".into(),
    }
}
fn yaml(name: &str) -> String {
    format!("schema_version: 1\nworkspace:\n  id: d5b90530-6041-47e3-a348-2bff3642d5fb\n  name: {name}\ndocuments:\n  roots: [{{path: docs}}]\n")
}
fn repo(fork: bool) -> Value {
    json!({"node_id":"R_SOURCE","id":1,"full_name":"team/source","default_branch":"main","fork":fork})
}
fn replies(text: &str, sha: &str, fork: bool) -> Replies {
    vec![
        ("/repos/team/source", repo(fork)),
        ("/repos/team/source/commits/main", json!({"sha":sha})),
        (
            if sha == SHA {
                "/repos/team/source/git/trees/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            } else {
                "/repos/team/source/git/trees/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
            },
            json!({"truncated":false,"tree":[{"path":SHARED_CONFIG_PATH,"sha":"CONFIG","type":"blob","mode":"100644","size":text.len()}]}),
        ),
        (
            "/repos/team/source/git/blobs/CONFIG",
            json!({"encoding":"base64","content":STANDARD.encode(text)}),
        ),
    ]
}
fn service() -> (
    WorkspaceManagementService,
    Arc<FixedClock>,
    Arc<Store>,
    WorkspaceRegistry,
) {
    let clock = Arc::new(FixedClock(AtomicI64::new(1000)));
    let store = Arc::new(Store::default());
    let registry = WorkspaceRegistry::new(store.clone());
    (
        WorkspaceManagementService::new(clock.clone()),
        clock,
        store,
        registry,
    )
}

#[tokio::test]
async fn confirmation_rereads_the_same_source_and_never_writes_github() {
    let (service, _, store, registry) = service();
    store.write("hub-workspaces", "legacy bytes").unwrap();
    let mut r = replies(&yaml("Team"), SHA, false);
    r.extend(replies(&yaml("Team"), SHA, false));
    let (github, requests) = fixture(r);
    let preview = service
        .preview_registration(&github, &source(), AUTH)
        .await
        .unwrap();
    assert!(store.read(WORKSPACE_REGISTRY_KEY).unwrap().is_none());
    assert_eq!(preview.expires_at_unix, Some(1600));
    let detail = service
        .confirm_registration(
            &github,
            &registry,
            preview.preview_id.unwrap(),
            ACCEPT,
            AUTH,
        )
        .await
        .unwrap();
    assert_eq!(detail.workspace.provenance.commit, SHA);
    assert!(!detail.workspace.registration_required);
    assert_eq!(
        registry.snapshot().unwrap().registrations,
        vec![detail.registration]
    );
    assert_eq!(
        store.read("hub-workspaces").unwrap().as_deref(),
        Some("legacy bytes")
    );
    assert_eq!(requests.lock().unwrap().len(), 8);
    assert!(requests
        .lock()
        .unwrap()
        .iter()
        .all(|(_, body)| body.is_none()));
}

#[tokio::test]
async fn changed_remote_commit_does_not_register() {
    let (service, _, store, registry) = service();
    let mut r = replies(&yaml("Team"), SHA, false);
    r.extend(replies(&yaml("Team"), NEXT, false));
    let (github, _) = fixture(r);
    let preview = service
        .preview_registration(&github, &source(), AUTH)
        .await
        .unwrap();
    let error = service
        .confirm_registration(
            &github,
            &registry,
            preview.preview_id.unwrap(),
            ACCEPT,
            AUTH,
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::WorkspaceChangedSincePreview);
    assert!(store.read(WORKSPACE_REGISTRY_KEY).unwrap().is_none());
}

#[tokio::test]
async fn expired_cancelled_or_other_account_preview_does_not_register() {
    for reason in ["expired", "cancelled", "account", "generation", "declined"] {
        let (service, clock, store, registry) = service();
        let (github, requests) = fixture(replies(&yaml("Team"), SHA, false));
        let preview = service
            .preview_registration(&github, &source(), AUTH)
            .await
            .unwrap();
        let id = preview.preview_id.unwrap();
        let mut auth = AUTH;
        let mut confirmation = ACCEPT;
        match reason {
            "expired" => clock.0.store(1600, Ordering::SeqCst),
            "cancelled" => assert!(service.cancel_registration(id, AUTH).unwrap()),
            "account" => auth.account_id = 8,
            "generation" => auth.auth_generation += 1,
            _ => confirmation.accept = false,
        }
        assert!(
            service
                .confirm_registration(&github, &registry, id, confirmation, auth)
                .await
                .is_err(),
            "{reason}"
        );
        assert_eq!(requests.lock().unwrap().len(), 4, "{reason}");
        assert!(
            store.read(WORKSPACE_REGISTRY_KEY).unwrap().is_none(),
            "{reason}"
        );
    }
}

#[tokio::test]
async fn fork_requires_explicit_acknowledgement() {
    let (service, _, _, registry) = service();
    let mut r = replies(&yaml("Team"), SHA, true);
    r.extend(replies(&yaml("Team"), SHA, true));
    let (github, requests) = fixture(r);
    let preview = service
        .preview_registration(&github, &source(), AUTH)
        .await
        .unwrap();
    assert!(preview.requires_fork_confirmation);
    let id = preview.preview_id.unwrap();
    assert!(service
        .confirm_registration(&github, &registry, id, ACCEPT, AUTH)
        .await
        .is_err());
    assert_eq!(requests.lock().unwrap().len(), 4);
    let result = service
        .confirm_registration(
            &github,
            &registry,
            id,
            RegistrationConfirmation {
                acknowledge_fork: true,
                ..ACCEPT
            },
            AUTH,
        )
        .await
        .unwrap();
    assert_eq!(
        registry.snapshot().unwrap().registrations[0].workspace_id,
        result.workspace.id
    );
}

#[tokio::test]
async fn duplicate_confirmation_is_idempotent_but_cannot_resurrect_removed_registration() {
    let (service, _, _, registry) = service();
    let mut r = replies(&yaml("Team"), SHA, false);
    r.extend(replies(&yaml("Team"), SHA, false));
    let (github, requests) = fixture(r);
    let id = service
        .preview_registration(&github, &source(), AUTH)
        .await
        .unwrap()
        .preview_id
        .unwrap();
    let (a, b) = tokio::join!(
        service.confirm_registration(&github, &registry, id, ACCEPT, AUTH),
        service.confirm_registration(&github, &registry, id, ACCEPT, AUTH),
    );
    assert_eq!(a.unwrap().workspace.id, b.unwrap().workspace.id);
    assert_eq!(requests.lock().unwrap().len(), 8);
    let registered = registry.snapshot().unwrap().registrations[0].workspace_id;
    registry.remove(registered).unwrap();
    assert!(service
        .confirm_registration(&github, &registry, id, ACCEPT, AUTH)
        .await
        .is_err());
    assert!(registry.snapshot().unwrap().registrations.is_empty());
}

#[tokio::test]
async fn lookup_failure_is_not_missing_or_a_registerable_preview() {
    let (service, _, store, _) = service();
    let (github, _) = fixture_http(vec![(
        "/repos/team/source",
        403,
        json!({"message":"forbidden"}),
    )]);
    let preview = service
        .preview_registration(&github, &source(), AUTH)
        .await
        .unwrap();
    assert!(matches!(
        preview.lookup,
        SharedWorkspaceLookup::Unavailable { .. }
    ));
    assert!(preview.preview_id.is_none());
    assert!(store.read(WORKSPACE_REGISTRY_KEY).unwrap().is_none());
}

#[tokio::test]
async fn repository_reference_uses_verified_github_identity() {
    for reference in [
        "team/source",
        "https://github.com/team/source",
        "https://github.com/team/source.git/",
    ] {
        let (github, requests) = fixture(vec![("/repos/team/source", repo(false))]);
        assert_eq!(
            resolve_registration_source(&github, reference)
                .await
                .unwrap(),
            source()
        );
        assert_eq!(requests.lock().unwrap().len(), 1);
        assert!(requests.lock().unwrap()[0].1.is_none());
    }
}

#[tokio::test]
async fn unsafe_repository_reference_never_makes_a_network_request() {
    for reference in [
        "",
        "file:///team/source",
        "https://evil.example/team/source",
        "https://user:password@github.com/team/source",
        "https://github.com/team/source?token=x",
        "https://github.com/team/source#branch",
        "team/../source",
        "team/source/extra",
        "../source",
        "team\\source",
    ] {
        let (github, requests) = fixture(vec![]);
        assert!(
            resolve_registration_source(&github, reference)
                .await
                .is_err(),
            "{reference}"
        );
        assert!(requests.lock().unwrap().is_empty());
    }
}

#[derive(Clone)]
struct SharedStore(Arc<Store>);
impl LocalSettingsStore for SharedStore {
    fn read(&self, key: &str) -> Result<Option<String>, AppError> {
        self.0.read(key)
    }
    fn write(&self, key: &str, value: &str) -> Result<(), AppError> {
        self.0.write(key, value)
    }
    fn remove(&self, key: &str) -> Result<(), AppError> {
        self.0.remove(key)
    }
}

#[tokio::test]
async fn unavailable_read_is_not_empty_and_cached_detail_is_bound_to_the_auth_session() {
    let (service, _, store, registry) = service();
    let settings = crate::settings::service::LocalSettingsService::new(SharedStore(store));
    let mut r: Vec<_> = replies(&yaml("Team"), SHA, false)
        .into_iter()
        .map(|(p, v)| (p, 200, v))
        .collect();
    r.extend(
        replies(&yaml("Team"), SHA, false)
            .into_iter()
            .map(|(p, v)| (p, 200, v)),
    );
    r.extend(
        replies(&yaml("New name"), NEXT, false)
            .into_iter()
            .map(|(p, v)| (p, 200, v)),
    );
    r.extend([
        ("/repos/team/source", 403, json!({"message":"forbidden"})),
        ("/repos/team/source", 403, json!({"message":"forbidden"})),
    ]);
    let (github, _) = fixture_http(r);
    let preview = service
        .preview_registration(&github, &source(), AUTH)
        .await
        .unwrap();
    let detail = service
        .confirm_registration(
            &github,
            &registry,
            preview.preview_id.unwrap(),
            ACCEPT,
            AUTH,
        )
        .await
        .unwrap();
    let id = detail.workspace.id.to_string();
    match service
        .read_workspace(&github, &settings, &id, AUTH)
        .await
        .unwrap()
    {
        ManagedWorkspaceRead::Live { detail } => assert_eq!(detail.workspace.name, "New name"),
        other => panic!("expected live, got {other:?}"),
    }
    match service
        .read_workspace(&github, &settings, &id, AUTH)
        .await
        .unwrap()
    {
        ManagedWorkspaceRead::Stale { detail, error } => {
            assert_eq!(detail.workspace.name, "New name");
            assert_eq!(detail.workspace.provenance.freshness, "stale");
            assert_eq!(error.code, ErrorCode::GithubPermissionDenied);
        }
        other => panic!("expected stale, got {other:?}"),
    }
    let other_session = RegistrationAuthority {
        auth_generation: AUTH.auth_generation + 1,
        ..AUTH
    };
    assert!(matches!(
        service
            .read_workspace(&github, &settings, &id, other_session)
            .await
            .unwrap(),
        ManagedWorkspaceRead::Unavailable { .. }
    ));
    assert_eq!(
        registry.snapshot().unwrap().registrations[0].accepted_commit,
        SHA
    );
}

#[tokio::test]
async fn removed_detail_does_not_fall_back_to_a_legacy_connection_or_make_requests() {
    let (service, _, store, registry) = service();
    let settings = crate::settings::service::LocalSettingsService::new(SharedStore(store.clone()));
    let mut r = replies(&yaml("Team"), SHA, false);
    r.extend(replies(&yaml("Team"), SHA, false));
    let (github, requests) = fixture(r);
    let preview = service
        .preview_registration(&github, &source(), AUTH)
        .await
        .unwrap();
    let detail = service
        .confirm_registration(
            &github,
            &registry,
            preview.preview_id.unwrap(),
            ACCEPT,
            AUTH,
        )
        .await
        .unwrap();
    store.write("hub-workspaces", &json!([{"id":detail.workspace.id.to_string(),"title":"Old","docsRepository":{"repositoryId":"R_SOURCE","fullName":"team/source"},"project":null}]).to_string()).unwrap();
    registry.remove(detail.workspace.id).unwrap();
    assert!(service
        .read_workspace(&github, &settings, &detail.workspace.id.to_string(), AUTH)
        .await
        .is_err());
    assert_eq!(requests.lock().unwrap().len(), 8);
    assert!(service
        .list_workspaces(&github, &settings, AUTH)
        .await
        .unwrap()
        .workspaces
        .is_empty());
}

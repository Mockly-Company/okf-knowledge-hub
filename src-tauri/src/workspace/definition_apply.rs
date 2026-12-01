//! Confirmed save orchestration with durable replay and read-only recovery.
use super::{
    definition_edit::WorkspaceEditSessions,
    definition_save::{conditional_commit_checked, PreparedWrite},
    management::RegistrationAuthority,
    management_journal::{
        ChangeBinding, ChangeRecord, ChangeStatus, Claim, RegistrationBase, SaveJournal,
    },
    model::WorkspaceDocument,
    project_catalog::{self, ProjectCandidateRequest},
    shared::SharedWorkspaceLookup,
};
use crate::settings::workspace_registry::{RegistrationLookup, WorkspaceRegistration};
use crate::{
    error::{AppError, ErrorCode},
    github::GithubService,
    settings::workspace_registry::WorkspaceRegistry,
};
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub(crate) struct SaveContext<'a> {
    pub github: &'a GithubService,
    pub edits: &'a WorkspaceEditSessions,
    pub journal: &'a SaveJournal,
    pub registry: &'a WorkspaceRegistry,
}
#[derive(Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum SaveOutcome {
    Saved {
        registration_superseded: bool,
        request_id: Uuid,
        workspace_id: Uuid,
        commit: String,
        local_registration_pending: bool,
        error: Option<AppError>,
    },
    Unknown {
        request_id: Uuid,
        error: Option<AppError>,
    },
    RetryableNotStarted {
        request_id: Uuid,
        message: String,
    },
    Conflict {
        request_id: Uuid,
        message: String,
    },
    Denied {
        request_id: Uuid,
        message: String,
    },
    Failed {
        request_id: Uuid,
        message: String,
    },
}
pub(crate) async fn apply(
    context: &SaveContext<'_>,
    authority: RegistrationAuthority,
    preview: Uuid,
    request: Uuid,
    confirmed: bool,
) -> Result<SaveOutcome, AppError> {
    if !confirmed || request.is_nil() {
        return Err(AppError::new(
            ErrorCode::AuthenticationDenied,
            "변경 내용을 확인한 뒤 저장해 주세요.",
        ));
    }
    if let Some(record) = context.journal.record(authority.account_id, request)? {
        if record.binding.preview_id != preview {
            return Err(changed());
        }
        return replay(context, authority, request, record).await;
    }
    // A reservation may already belong to an in-flight duplicate request.
    // Refusal alone cannot prove that its remote write never started.
    let lease = context.edits.reserve_write(preview, authority, request)?;
    let binding = ChangeBinding {
        registration_base: match context
            .registry
            .lookup_id(&lease.preview.workspace_id.to_string())
        {
            Ok(RegistrationLookup::Registered(registration)) => RegistrationBase::Existing {
                registration: Box::new(registration),
            },
            Ok(RegistrationLookup::Unregistered) => RegistrationBase::Missing,
            Ok(RegistrationLookup::Removed) => {
                context.edits.release_request(authority, request)?;
                return Ok(SaveOutcome::Conflict {
                    request_id: request,
                    message: changed().message,
                });
            }
            Err(error) => {
                context.edits.release_request(authority, request)?;
                return Err(error.with_detail("writeOutcome", "not_started"));
            }
        },
        preview_id: preview,
        workspace_id: lease.preview.workspace_id,
        source: lease.preview.source.clone(),
        base_commit: lease.preview.base_commit.clone(),
        base_branch: lease.preview.base_branch.clone(),
        digest: lease.preview.proposed_digest.clone(),
    };
    match context
        .journal
        .claim(authority.account_id, request, &binding)
    {
        Ok(Claim::Fresh) => {}
        Ok(Claim::Existing(record)) => {
            context.edits.release_request(authority, request)?;
            return replay(context, authority, request, *record).await;
        }
        Err(error) => {
            context.edits.release_request(authority, request)?;
            return Err(error.with_detail("writeOutcome", "not_started"));
        }
    }
    let preflight = async {
        match context
            .registry
            .lookup_id(&binding.workspace_id.to_string())?
        {
            RegistrationLookup::Registered(ref entry) if !matches!(&binding.registration_base,RegistrationBase::Existing{registration} if registration.as_ref()==entry) => return Err(changed()),
            RegistrationLookup::Removed => return Err(changed()),
            RegistrationLookup::Unregistered if lease.preview.mode == "existing" => {
                return Err(changed())
            }
            RegistrationLookup::Registered(entry)
                if lease.preview.mode == "new"
                    || entry.source.repository_id != binding.source.repository_id
                    || lease
                        .base_config_fingerprint
                        .as_ref()
                        .is_some_and(|expected| expected != &entry.accepted_config_fingerprint) =>
            {
                return Err(changed())
            }
            _ => {}
        }
        for row in &lease.preview.draft.repositories {
            let (owner, name) = split_name(&row.repository.full_name)?;
            let metadata = context
                .github
                .automation_get(&["repos", owner, name], &[])
                .await?;
            if !super::shared_source::identity_matches(&metadata, &row.repository.id) {
                return Err(changed());
            }
        }
        for project in &lease.preview.draft.projects {
            project_catalog::resolve(
                context.github,
                ProjectCandidateRequest::Selected {
                    project: project.clone(),
                },
            )
            .await?;
        }
        Ok::<(), AppError>(())
    }
    .await;
    if let Err(error) = preflight {
        return failed(context, authority, request, error, false);
    }
    let write = PreparedWrite {
        source: binding.source.clone(),
        branch: binding.base_branch.clone(),
        base_commit: binding.base_commit.clone(),
        payload: lease.payload,
        digest: binding.digest.clone(),
        request_id: request,
    };
    let mut mutation_started = false;
    match conditional_commit_checked(context.github, &write, true, || {
        context.edits.check_reserved(preview, authority, request)?;
        // After this callback the mutation may reach GitHub. An error alone
        // cannot prove it was never sent, even if it looks transient.
        mutation_started = true;
        Ok(())
    })
    .await
    {
        Ok(commit) => {
            if let Err(error) = context.journal.finish(
                authority.account_id,
                request,
                ChangeStatus::Saved {
                    commit: commit.clone(),
                },
            ) {
                return Ok(SaveOutcome::Saved {
                    registration_superseded: false,
                    request_id: request,
                    workspace_id: binding.workspace_id,
                    commit,
                    local_registration_pending: true,
                    error: Some(error),
                });
            }
            finish_local(context, authority, request, &binding, &commit, false).await
        }
        Err(error)
            if error
                .details
                .get("mutationOutcome")
                .is_some_and(|value| value == "unknown") =>
        {
            // A failed journal update still leaves the durable Claimed record.
            // Neither Claimed nor Unknown is ever automatically written again.
            let _ = context
                .journal
                .finish(authority.account_id, request, ChangeStatus::Unknown);
            Ok(SaveOutcome::Unknown {
                request_id: request,
                error: Some(error),
            })
        }
        Err(error) => failed(context, authority, request, error, mutation_started),
    }
}
pub(crate) async fn resolve(
    context: &SaveContext<'_>,
    authority: RegistrationAuthority,
    request: Uuid,
) -> Result<SaveOutcome, AppError> {
    let record = context
        .journal
        .record(authority.account_id, request)?
        .ok_or_else(|| AppError::new(ErrorCode::WorkspaceInvalid, "저장 요청을 찾을 수 없어요."))?;
    replay(context, authority, request, record).await
}
fn changed() -> AppError {
    AppError::new(
        ErrorCode::WorkspaceChangedSincePreview,
        "확인한 연결 정보가 변경됐어요. 다시 확인해 주세요.",
    )
}
fn split_name(name: &str) -> Result<(&str, &str), AppError> {
    let pieces: Vec<_> = name.split('/').collect();
    if pieces.len() != 2
        || pieces.iter().any(|part| {
            part.is_empty()
                || matches!(*part, "." | "..")
                || !part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        })
    {
        return Err(changed());
    }
    Ok((pieces[0], pieces[1]))
}
fn failure_outcome(request: Uuid, kind: &str, message: String) -> SaveOutcome {
    match kind {
        "retryable_not_started" => SaveOutcome::RetryableNotStarted {
            request_id: request,
            message: "아직 저장되지 않았어요. 잠시 후 다시 시도해 주세요.".into(),
        },
        "conflict" => SaveOutcome::Conflict {
            request_id: request,
            message,
        },
        "denied" => SaveOutcome::Denied {
            request_id: request,
            message,
        },
        _ => SaveOutcome::Failed {
            request_id: request,
            message,
        },
    }
}
fn failed(
    context: &SaveContext<'_>,
    authority: RegistrationAuthority,
    request: Uuid,
    error: AppError,
    mutation_started: bool,
) -> Result<SaveOutcome, AppError> {
    let kind = match error.code {
        ErrorCode::WorkspaceChangedSincePreview => "conflict",
        ErrorCode::GithubPermissionDenied
        | ErrorCode::AuthenticationDenied
        | ErrorCode::AuthenticationExpired
        | ErrorCode::ReauthenticationRequired => "denied",
        ErrorCode::GithubNetworkError | ErrorCode::GithubUnavailable
            if !mutation_started && transient_github_read(&error) =>
        {
            "retryable_not_started"
        }
        _ => "failed",
    };
    let recorded = context.journal.finish(
        authority.account_id,
        request,
        ChangeStatus::Failed {
            kind: kind.into(),
            message: error.message.clone(),
        },
    );
    context.edits.release_request(authority, request)?;
    recorded?;
    Ok(failure_outcome(request, kind, error.message))
}

fn transient_github_read(error: &AppError) -> bool {
    error.code == ErrorCode::GithubNetworkError
        || error
            .details
            .get("transportFailure")
            .is_some_and(|flag| flag == "true")
        || error
            .details
            .get("httpStatus")
            .and_then(|status| status.parse::<u16>().ok())
            .is_some_and(|status| {
                status == 429
                    || (500..600).contains(&status)
                    || (status == 403
                        && error
                            .details
                            .get("reason")
                            .is_some_and(|reason| reason == "rate_limited"))
            })
}
async fn verify_payload(
    context: &SaveContext<'_>,
    binding: &ChangeBinding,
    commit: &str,
) -> Result<(), AppError> {
    let raw =
        super::shared_source::read_edit_source_at(context.github, &binding.source, commit).await?;
    if format!("{:x}", Sha256::digest(raw.as_bytes())) != binding.digest
        || WorkspaceDocument::parse_for_editing(&raw)?
            .config
            .workspace
            .id
            != binding.workspace_id
    {
        return Err(changed());
    }
    Ok(())
}
async fn finish_local(
    context: &SaveContext<'_>,
    authority: RegistrationAuthority,
    request: Uuid,
    binding: &ChangeBinding,
    commit: &str,
    verified: bool,
) -> Result<SaveOutcome, AppError> {
    let registration = async {
        let current=context.registry.lookup_id(&binding.workspace_id.to_string())?;
        let already_saved=matches!(&current,RegistrationLookup::Registered(entry) if entry.source==binding.source&&entry.accepted_commit==commit);
        let expected=match &binding.registration_base {RegistrationBase::Existing{registration}=>Some(registration.as_ref()),_=>None};
        let base_matches=match (&binding.registration_base,&current){(RegistrationBase::Missing,RegistrationLookup::Unregistered)=>true,(RegistrationBase::Existing{registration},RegistrationLookup::Registered(entry))=>registration.as_ref()==entry,_=>false};
        if !base_matches&&!already_saved {
            context.journal.mark_registration_complete(authority.account_id,request,true)?;
            return Ok::<bool,AppError>(true);
        }
        if !verified {
            verify_payload(context, binding, commit).await?;
        }
        let lookup = super::shared_read::read_shared_workspace(
            context.github,
            &binding.source,
            Some(commit),
        )
        .await?;
        let workspace = match lookup {
            SharedWorkspaceLookup::Found { workspace } => workspace,
            SharedWorkspaceLookup::Unavailable { error, .. } => return Err(error),
            _ => return Err(changed()),
        };
        if workspace.id != binding.workspace_id
            || workspace.provenance.commit != commit
            || workspace.source_repository.repository_id != binding.source.repository_id
        {
            return Err(changed());
        }
        if let Some(error) = workspace
            .target_access
            .iter()
            .find_map(|target| target.error.clone())
        {
            return Err(error);
        }
        let applied=context.registry.confirm_saved_registration(expected,WorkspaceRegistration {
                workspace_id: workspace.id,
                source: workspace.source_repository.clone(),
                accepted_commit: commit.into(),
                accepted_config_fingerprint: workspace.config_fingerprint.clone(),
                accepted_target_fingerprint: workspace.target_fingerprint.clone(),
                legacy_ids: vec![],
            })?;
        context.journal.mark_registration_complete(authority.account_id,request,!applied)?;
        Ok(!applied)
    }
    .await;
    if registration.is_ok() {
        context.edits.release_request(authority, request)?;
    }
    Ok(SaveOutcome::Saved {
        registration_superseded: registration.as_ref().copied().unwrap_or(false),
        request_id: request,
        workspace_id: binding.workspace_id,
        commit: commit.into(),
        local_registration_pending: registration.is_err(),
        error: registration.err(),
    })
}
async fn replay(
    context: &SaveContext<'_>,
    authority: RegistrationAuthority,
    request: Uuid,
    record: ChangeRecord,
) -> Result<SaveOutcome, AppError> {
    match record.status {
        ChangeStatus::Failed { kind, message } => Ok(failure_outcome(request, &kind, message)),
        ChangeStatus::Saved { commit } if record.local_registration_complete => {
            Ok(SaveOutcome::Saved {
                registration_superseded: record.registration_superseded,
                request_id: request,
                workspace_id: record.binding.workspace_id,
                commit,
                local_registration_pending: false,
                error: None,
            })
        }
        ChangeStatus::Saved { commit } => {
            finish_local(context, authority, request, &record.binding, &commit, false).await
        }
        ChangeStatus::Claimed | ChangeStatus::Unknown => {
            let recovered = async {
                let (owner,name) = split_name(&record.binding.source.full_name)?;
                let data = context.github.graphql_value("query($owner:String!,$name:String!,$ref:String!){repository(owner:$owner,name:$name){id ref(qualifiedName:$ref){target{... on Commit{history(first:50,path:\".okf/workspace.yml\"){nodes{oid message parents(first:2){nodes{oid}}} pageInfo{hasNextPage}}}}}}}", json!({"owner":owner,"name":name,"ref":format!("refs/heads/{}",record.binding.base_branch)})).await?;
                if data["repository"]["id"].as_str() != Some(record.binding.source.repository_id.as_str()) { return Err(changed()); }
                let history = &data["repository"]["ref"]["target"]["history"];
                let nodes = history["nodes"].as_array().filter(|nodes| nodes.len() <= 50).ok_or_else(changed)?;
                let more = history["pageInfo"]["hasNextPage"].as_bool().ok_or_else(changed)?;
                let marker = format!("OkHub-Workspace-Request: {request}"); let digest = format!("OkHub-Workspace-Digest: {}",record.binding.digest);
                let candidates: Vec<_> = nodes.iter().filter(|node| node["message"].as_str().is_some_and(|text| text.lines().any(|line| line == marker) && text.lines().any(|line| line == digest)) && node["parents"]["nodes"].as_array().is_some_and(|parents| parents.len() == 1 && parents[0]["oid"] == record.binding.base_commit)).collect();
                if candidates.len() > 1 { return Err(changed()); }
                let Some(candidate) = candidates.first() else { if more { return Err(AppError::new(ErrorCode::GithubUnavailable, "조회 범위 안에서 저장 결과를 찾지 못했어요. 다시 저장하지 않았어요.").with_detail("hasMore", "true")); } return Ok(None); };
                let commit = candidate["oid"].as_str().filter(|sha| sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit())).ok_or_else(changed)?.to_owned();
                verify_payload(context, &record.binding, &commit).await?;
                Ok::<Option<String>, AppError>(Some(commit))
            }.await;
            match recovered {
                Ok(Some(commit)) => {
                    context.journal.finish(
                        authority.account_id,
                        request,
                        ChangeStatus::Saved {
                            commit: commit.clone(),
                        },
                    )?;
                    finish_local(context, authority, request, &record.binding, &commit, true).await
                }
                Ok(None) => Ok(SaveOutcome::Unknown {
                    request_id: request,
                    error: None,
                }),
                Err(error) => Ok(SaveOutcome::Unknown {
                    request_id: request,
                    error: Some(error),
                }),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        definition_edit::WorkspaceEditDraft, management_journal::ChangeStatus,
        shared::WorkspaceSourceRef,
    };
    use super::*;
    use crate::{
        github::automation_test_support::{fixture, fixture_http, Replies},
        settings::service::LocalSettingsStore,
    };
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::{json, Value};
    use std::{
        collections::BTreeMap,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        },
    };
    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const C: &str = "cccccccccccccccccccccccccccccccccccccccc";
    const AUTH: RegistrationAuthority = RegistrationAuthority {
        account_id: 7,
        auth_generation: 4,
    };
    #[derive(Default)]
    struct Store {
        values: Mutex<BTreeMap<String, String>>,
        fail: AtomicBool,
    }
    impl LocalSettingsStore for Store {
        fn read(&self, key: &str) -> Result<Option<String>, AppError> {
            Ok(self.values.lock().unwrap().get(key).cloned())
        }
        fn write(&self, key: &str, value: &str) -> Result<(), AppError> {
            if self.fail.load(Ordering::SeqCst) {
                return Err(AppError::new(
                    ErrorCode::LocalSettingsUnavailable,
                    "fixture persistence failed",
                ));
            }
            self.values.lock().unwrap().insert(key.into(), value.into());
            Ok(())
        }
        fn remove(&self, key: &str) -> Result<(), AppError> {
            self.values.lock().unwrap().remove(key);
            Ok(())
        }
    }
    fn prepared() -> (
        WorkspaceEditSessions,
        super::super::definition_edit::WorkspaceChangePreview,
        String,
    ) {
        prepared_with_id("R_SOURCE")
    }
    fn prepared_with_id(
        id: &str,
    ) -> (
        WorkspaceEditSessions,
        super::super::definition_edit::WorkspaceChangePreview,
        String,
    ) {
        let edits = WorkspaceEditSessions::default();
        let session = edits
            .begin_new(
                AUTH,
                WorkspaceSourceRef {
                    repository_id: "R_SOURCE".into(),
                    full_name: "team/source".into(),
                },
                "Team".into(),
                A.into(),
                "main".into(),
            )
            .unwrap();
        let draft: WorkspaceEditDraft = serde_json::from_value(json!({"repositories":[{"repository":{"id":id,"full_name":"team/source"},"uses":["document"],"folderRules":[{"path":"docs","action":"include"}],"codeEntries":[],"documentExtra":{}}],"projects":[],"defaultProjectId":null})).unwrap();
        let session = edits.update(session.draft_id, AUTH, 0, draft).unwrap();
        let preview = edits
            .prepare(session.draft_id, AUTH, session.revision)
            .unwrap();
        let payload = edits.prepared_payload(preview.preview_id, AUTH).unwrap();
        (edits, preview, payload)
    }
    fn repo() -> Value {
        json!({"node_id":"R_SOURCE","id":1,"full_name":"team/source","default_branch":"main","fork":false})
    }
    fn head() -> Value {
        json!({"data":{"repository":{"id":"R_SOURCE","viewerPermission":"WRITE","defaultBranchRef":{"id":"REF_SOURCE_MAIN","name":"main","target":{"oid":A}}}}})
    }
    fn raw(payload: &str) -> Replies {
        vec![
            ("/repos/team/source", repo()),
            (
                "/repos/team/source/git/trees/cccccccccccccccccccccccccccccccccccccccc",
                json!({"truncated":false,"tree":[{"path":".okf/workspace.yml","sha":"CONFIG","type":"blob","mode":"100644","size":payload.len()}]}),
            ),
            (
                "/repos/team/source/git/blobs/CONFIG",
                json!({"encoding":"base64","content":STANDARD.encode(payload.as_bytes()),"size":payload.len()}),
            ),
        ]
    }
    fn post_save(payload: &str) -> Replies {
        let mut replies = raw(payload);
        let mut lookup = raw(payload);
        lookup.insert(
            1,
            (
                "/repos/team/source/commits/cccccccccccccccccccccccccccccccccccccccc",
                json!({"sha":C}),
            ),
        );
        replies.extend(lookup);
        replies
    }
    fn test_binding(
        preview: &super::super::definition_edit::WorkspaceChangePreview,
    ) -> ChangeBinding {
        serde_json::from_value(json!({"preview_id":preview.preview_id,"workspace_id":preview.workspace_id,"source":preview.source,"base_commit":preview.base_commit,"base_branch":preview.base_branch,"digest":preview.proposed_digest})).unwrap()
    }
    #[tokio::test]
    async fn older_pending_save_cannot_replace_a_newer_registration() {
        let (edits, preview, payload) = prepared();
        let request = Uuid::new_v4();
        let temp = tempfile::tempdir().unwrap();
        let journal = SaveJournal {
            path: temp.path().join("journal.sqlite3"),
        };
        let binding = test_binding(&preview);
        journal.claim(7, request, &binding).unwrap();
        journal
            .finish(7, request, ChangeStatus::Saved { commit: C.into() })
            .unwrap();
        let registry = WorkspaceRegistry::new(Arc::new(Store::default()));
        let newer = WorkspaceRegistration {
            workspace_id: preview.workspace_id,
            source: preview.source.clone(),
            accepted_commit: "b".repeat(40),
            accepted_config_fingerprint: "e".repeat(64),
            accepted_target_fingerprint: "f".repeat(64),
            legacy_ids: vec![],
        };
        registry.confirm_registration(newer.clone()).unwrap();
        let (github, _) = fixture(post_save(&payload));
        let context = SaveContext {
            github: &github,
            edits: &edits,
            journal: &journal,
            registry: &registry,
        };
        assert!(matches!(
            resolve(&context, AUTH, request).await.unwrap(),
            SaveOutcome::Saved {
                registration_superseded: true,
                local_registration_pending: false,
                ..
            }
        ));
        assert_eq!(registry.snapshot().unwrap().registrations, [newer]);
        assert!(journal.pending(7).unwrap().is_empty());
        assert!(matches!(
            resolve(&context, AUTH, request).await.unwrap(),
            SaveOutcome::Saved {
                registration_superseded: true,
                ..
            }
        ));
    }
    #[tokio::test]
    async fn an_inflight_reservation_is_not_proof_that_the_request_never_started() {
        let (edits, preview, _) = prepared();
        let request = Uuid::new_v4();
        edits
            .reserve_write(preview.preview_id, AUTH, request)
            .unwrap();
        let temp = tempfile::tempdir().unwrap();
        let journal = SaveJournal {
            path: temp.path().join("journal.sqlite3"),
        };
        let registry = WorkspaceRegistry::new(Arc::new(Store::default()));
        let (github, requests) = fixture(vec![]);
        let context = SaveContext {
            github: &github,
            edits: &edits,
            journal: &journal,
            registry: &registry,
        };
        let error = apply(&context, AUTH, preview.preview_id, request, true)
            .await
            .unwrap_err();
        assert_ne!(
            error.details.get("writeOutcome").map(String::as_str),
            Some("not_started")
        );
        assert!(requests.lock().unwrap().is_empty());
    }
    #[tokio::test]
    async fn claim_rejection_is_proven_to_be_before_any_remote_write() {
        let (edits, preview, _) = prepared();
        let temp = tempfile::tempdir().unwrap();
        let journal = SaveJournal {
            path: temp.path().join("journal.sqlite3"),
        };
        journal
            .claim(7, Uuid::new_v4(), &test_binding(&preview))
            .unwrap();
        let db = rusqlite::Connection::open(&journal.path).unwrap();
        db.execute("WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<10000) INSERT INTO workspace_changes(account,request,record) SELECT '99',CAST(x AS TEXT),'{}' FROM n",[]).unwrap();
        drop(db);
        let registry = WorkspaceRegistry::new(Arc::new(Store::default()));
        let (github, requests) = fixture(vec![]);
        let context = SaveContext {
            github: &github,
            edits: &edits,
            journal: &journal,
            registry: &registry,
        };
        let error = apply(&context, AUTH, preview.preview_id, Uuid::new_v4(), true)
            .await
            .unwrap_err();
        assert_eq!(
            error.details.get("writeOutcome").map(String::as_str),
            Some("not_started")
        );
        assert!(requests.lock().unwrap().is_empty());
    }
    #[tokio::test]
    async fn numeric_repository_ids_use_the_same_identity_contract_as_catalog_reads() {
        let (edits, preview, _) = prepared_with_id("1");
        let temp = tempfile::tempdir().unwrap();
        let journal = SaveJournal {
            path: temp.path().join("journal.sqlite3"),
        };
        let registry = WorkspaceRegistry::new(Arc::new(Store::default()));
        let (github, requests) = fixture(vec![
            ("/repos/team/source", repo()),
            ("/graphql", head()),
            (
                "/graphql",
                json!({"errors":[{"type":"FORBIDDEN","message":"write denied"}]}),
            ),
        ]);
        let context = SaveContext {
            github: &github,
            edits: &edits,
            journal: &journal,
            registry: &registry,
        };
        assert!(matches!(
            apply(&context, AUTH, preview.preview_id, Uuid::new_v4(), true)
                .await
                .unwrap(),
            SaveOutcome::Denied { .. }
        ));
        assert_eq!(requests.lock().unwrap().len(), 3);
    }
    #[tokio::test]
    async fn duplicate_request_returns_same_commit_and_local_failure_retries_only_registration() {
        let (edits, preview, payload) = prepared();
        let request = Uuid::new_v4();
        let mut replies = vec![
            ("/repos/team/source", repo()),
            ("/graphql", head()),
            (
                "/graphql",
                json!({"data":{"createCommitOnBranch":{"clientMutationId":request.to_string(),"commit":{"oid":C}}}}),
            ),
        ];
        replies.extend(post_save(&payload));
        replies.extend(post_save(&payload));
        replies.extend(post_save(&payload));
        let (github, requests) = fixture(replies);
        let root = tempfile::tempdir().unwrap();
        let journal = SaveJournal {
            path: root.path().join("journal.sqlite3"),
        };
        let store = Arc::new(Store::default());
        store.fail.store(true, Ordering::SeqCst);
        let registry = WorkspaceRegistry::new(store.clone());
        let context = SaveContext {
            github: &github,
            edits: &edits,
            journal: &journal,
            registry: &registry,
        };
        assert!(matches!(
            apply(&context, AUTH, preview.preview_id, request, true)
                .await
                .unwrap(),
            SaveOutcome::Saved {
                local_registration_pending: true,
                ..
            }
        ));
        store.fail.store(false, Ordering::SeqCst);
        assert!(
            matches!(apply(&context, AUTH, preview.preview_id, request, true).await.unwrap(), SaveOutcome::Saved { commit, local_registration_pending: false, .. } if commit == C)
        );
        assert_eq!(
            journal.record(7, request).unwrap().unwrap().status,
            ChangeStatus::Saved { commit: C.into() }
        );
        assert_eq!(
            requests
                .lock()
                .unwrap()
                .iter()
                .filter(|(_, body)| body
                    .as_ref()
                    .and_then(|b| b["query"].as_str())
                    .is_some_and(|q| q.starts_with("mutation")))
                .count(),
            1
        );
        assert_eq!(
            registry.snapshot().unwrap().registrations[0].accepted_commit,
            C
        );
        assert_eq!(registry.snapshot().unwrap().active_workspace_id, None);
        registry.remove(preview.workspace_id).unwrap();
        let before = requests.lock().unwrap().len();
        assert!(matches!(
            apply(&context, AUTH, preview.preview_id, request, true)
                .await
                .unwrap(),
            SaveOutcome::Saved {
                local_registration_pending: false,
                ..
            }
        ));
        assert_eq!(requests.lock().unwrap().len(), before);
        assert!(registry.snapshot().unwrap().registrations.is_empty());
    }
    #[tokio::test]
    async fn disconnected_workspace_is_not_written_or_registered_again() {
        let (edits, preview, _) = prepared();
        let request = Uuid::new_v4();
        let (github, requests) = fixture(vec![]);
        let root = tempfile::tempdir().unwrap();
        let journal = SaveJournal {
            path: root.path().join("journal.sqlite3"),
        };
        let registry = WorkspaceRegistry::new(Arc::new(Store::default()));
        registry
            .confirm_registration(WorkspaceRegistration {
                workspace_id: preview.workspace_id,
                source: preview.source.clone(),
                accepted_commit: A.into(),
                accepted_config_fingerprint: "d".repeat(64),
                accepted_target_fingerprint: "e".repeat(64),
                legacy_ids: vec![],
            })
            .unwrap();
        registry.remove(preview.workspace_id).unwrap();
        let context = SaveContext {
            github: &github,
            edits: &edits,
            journal: &journal,
            registry: &registry,
        };
        assert!(matches!(
            apply(&context, AUTH, preview.preview_id, request, true)
                .await
                .unwrap(),
            SaveOutcome::Conflict { .. }
        ));
        assert!(requests.lock().unwrap().is_empty());
        assert!(registry.snapshot().unwrap().registrations.is_empty());
    }
    #[tokio::test]
    async fn transient_reads_before_commit_are_retryable_but_the_original_request_cannot_write() {
        for replies in [
            vec![("/repos/team/source", 503, json!({"message":"unavailable"}))],
            vec![
                ("/repos/team/source", 200, repo()),
                ("/graphql", 503, json!({"message":"unavailable"})),
            ],
        ] {
            let (edits, preview, _) = prepared();
            let request = Uuid::new_v4();
            let (github, requests) = fixture_http(replies);
            let root = tempfile::tempdir().unwrap();
            let journal = SaveJournal {
                path: root.path().join("journal.sqlite3"),
            };
            let registry = WorkspaceRegistry::new(Arc::new(Store::default()));
            let context = SaveContext {
                github: &github,
                edits: &edits,
                journal: &journal,
                registry: &registry,
            };
            let result = apply(&context, AUTH, preview.preview_id, request, true)
                .await
                .unwrap();
            assert_eq!(
                serde_json::to_value(result).unwrap()["status"],
                "retryable_not_started"
            );
            let count = requests.lock().unwrap().len();
            assert!(count > 0);
            assert!(requests.lock().unwrap().iter().all(|(_, body)| {
                !body
                    .as_ref()
                    .and_then(|body| body["query"].as_str())
                    .is_some_and(|query| query.starts_with("mutation"))
            }));
            let replayed = apply(&context, AUTH, preview.preview_id, request, true)
                .await
                .unwrap();
            assert_eq!(
                serde_json::to_value(replayed).unwrap()["status"],
                "retryable_not_started"
            );
            assert_eq!(requests.lock().unwrap().len(), count);
            assert!(journal.pending(AUTH.account_id).unwrap().is_empty());
        }
    }
    #[tokio::test]
    async fn nontransient_prewrite_failures_do_not_enable_retry() {
        for (status, body, expected) in [
            (400, json!({"message":"request rejected"}), "failed"),
            (403, json!({"message":"request rejected"}), "denied"),
            (200, json!({"errors":[{"message":"network"}]}), "failed"),
        ] {
            let (edits, preview, _) = prepared();
            let request = Uuid::new_v4();
            let (github, requests) = fixture_http(vec![
                ("/repos/team/source", 200, repo()),
                ("/graphql", status, body),
            ]);
            let root = tempfile::tempdir().unwrap();
            let journal = SaveJournal {
                path: root.path().join("journal.sqlite3"),
            };
            let registry = WorkspaceRegistry::new(Arc::new(Store::default()));
            let context = SaveContext {
                github: &github,
                edits: &edits,
                journal: &journal,
                registry: &registry,
            };
            let result = apply(&context, AUTH, preview.preview_id, request, true)
                .await
                .unwrap();
            assert_eq!(serde_json::to_value(result).unwrap()["status"], expected);
            assert_eq!(requests.lock().unwrap().len(), 2);
        }
    }
    #[tokio::test]
    async fn lost_response_recovers_by_marker_and_payload_without_another_mutation() {
        let (edits, preview, payload) = prepared();
        let request = Uuid::new_v4();
        let mut replies = vec![
            ("/repos/team/source", 200, repo()),
            ("/graphql", 200, head()),
            ("/graphql", 500, json!({"message":"lost response"})),
            (
                "/graphql",
                200,
                json!({"data":{"repository":{"id":"R_SOURCE","ref":{"target":{"history":{"nodes":[{"oid":C,"message":format!("OkHub-Workspace-Request: {request}\nOkHub-Workspace-Digest: {}",preview.proposed_digest),"parents":{"nodes":[{"oid":A}]}}],"pageInfo":{"hasNextPage":false}}}}}}}),
            ),
        ];
        replies.extend(
            post_save(&payload)
                .into_iter()
                .map(|(path, value)| (path, 200, value)),
        );
        let (github, requests) = fixture_http(replies);
        let root = tempfile::tempdir().unwrap();
        let journal = SaveJournal {
            path: root.path().join("journal.sqlite3"),
        };
        let registry = WorkspaceRegistry::new(Arc::new(Store::default()));
        let context = SaveContext {
            github: &github,
            edits: &edits,
            journal: &journal,
            registry: &registry,
        };
        assert!(matches!(
            apply(&context, AUTH, preview.preview_id, request, true)
                .await
                .unwrap(),
            SaveOutcome::Unknown { .. }
        ));
        assert!(
            matches!(resolve(&context,AUTH,request).await.unwrap(),SaveOutcome::Saved{commit,local_registration_pending:false,..} if commit == C)
        );
        assert_eq!(
            requests
                .lock()
                .unwrap()
                .iter()
                .filter(|(_, body)| body
                    .as_ref()
                    .and_then(|b| b["query"].as_str())
                    .is_some_and(|q| q.starts_with("mutation")))
                .count(),
            1
        );
    }
}

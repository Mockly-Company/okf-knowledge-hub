//! Fresh remote Missing is the only entry to initial configuration. No writes.
use super::{
    definition_edit::{WorkspaceEditSession, WorkspaceEditSessions},
    management::RegistrationAuthority,
    shared::WorkspaceSourceRef,
};
use crate::{
    error::{AppError, ErrorCode},
    github::GithubService,
};
pub(crate) async fn begin(
    github: &GithubService,
    edits: &WorkspaceEditSessions,
    authority: RegistrationAuthority,
    source: WorkspaceSourceRef,
    name: String,
) -> Result<WorkspaceEditSession, AppError> {
    use super::shared::SharedWorkspaceLookup;
    match super::shared_read::read_shared_workspace(github, &source, None).await? {
        SharedWorkspaceLookup::Missing { provenance } => edits.begin_new(
            authority,
            provenance.source,
            name,
            provenance.commit,
            provenance.branch,
        ),
        SharedWorkspaceLookup::Unavailable { error, .. } => Err(error),
        SharedWorkspaceLookup::Found { .. } => Err(AppError::new(
            ErrorCode::WorkspaceChangedSincePreview,
            "설정이 이미 있어요. 저장소를 다시 선택해 기존 설정을 확인해 주세요.",
        )
        .with_detail("reason", "configuration_exists")),
        SharedWorkspaceLookup::Invalid { .. } => Err(AppError::new(
            ErrorCode::WorkspaceInvalid,
            "설정 형식을 확인해 주세요. 기존 파일을 덮어쓰지 않았어요.",
        )
        .with_detail("reason", "invalid_configuration")),
        SharedWorkspaceLookup::EmptyRepository { .. } => Err(AppError::new(
            ErrorCode::WorkspaceInvalid,
            "저장소를 먼저 초기화해 주세요.",
        )
        .with_detail("reason", "empty_repository")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::automation_test_support::{fixture, fixture_http, Replies};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::{json, Value};
    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const AUTH: RegistrationAuthority = RegistrationAuthority {
        account_id: 7,
        auth_generation: 4,
    };
    fn source() -> WorkspaceSourceRef {
        WorkspaceSourceRef {
            repository_id: "R_SOURCE".into(),
            full_name: "team/source".into(),
        }
    }
    fn repo() -> Value {
        json!({"node_id":"R_SOURCE","full_name":"team/source","default_branch":"main","fork":false})
    }
    fn missing() -> Replies {
        vec![
            ("/repos/team/source", repo()),
            ("/repos/team/source/commits/main", json!({"sha":A})),
            (
                "/repos/team/source/git/trees/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                json!({"truncated":false,"tree":[]}),
            ),
        ]
    }
    fn existing(text: &str) -> Replies {
        let mut r = missing();
        r[2].1 = json!({"truncated":false,"tree":[{"path":".okf/workspace.yml","type":"blob","mode":"100644","sha":"CONFIG","size":text.len()}]});
        r.push((
            "/repos/team/source/git/blobs/CONFIG",
            json!({"encoding":"base64","size":text.len(),"content":STANDARD.encode(text)}),
        ));
        r
    }
    #[tokio::test]
    async fn uuid_is_stable_until_cancel_and_setup_never_writes() {
        let mut replies = missing();
        replies.extend(missing());
        let (github, requests) = fixture(replies);
        let edits = WorkspaceEditSessions::default();
        let session = begin(&github, &edits, AUTH, source(), "Team".into())
            .await
            .unwrap();
        let updated = edits
            .update(session.draft_id, AUTH, 0, session.draft.clone())
            .unwrap();
        assert_eq!(updated.workspace_id, session.workspace_id);
        assert!(updated.draft.repositories.is_empty());
        edits.cancel(session.draft_id, AUTH).unwrap();
        let next = begin(&github, &edits, AUTH, source(), "Team".into())
            .await
            .unwrap();
        assert_ne!(next.workspace_id, session.workspace_id);
        assert!(requests
            .lock()
            .unwrap()
            .iter()
            .all(|(_, body)| body.is_none()));
    }
    #[tokio::test]
    async fn existing_or_invalid_configuration_is_never_a_new_setup() {
        let yaml="schema_version: 2\nworkspace: {id: d5b90530-6041-47e3-a348-2bff3642d5fb, name: Team}\ndocuments:\n  repositories:\n    - repository: {id: R_SOURCE, full_name: team/source}\n      rules: [{path: docs, action: include}]\n";
        for text in [yaml, "schema_version: 3\n"] {
            let (github, requests) = fixture(existing(text));
            let error = begin(
                &github,
                &WorkspaceEditSessions::default(),
                AUTH,
                source(),
                "Team".into(),
            )
            .await
            .err()
            .unwrap();
            assert!(matches!(
                error.code,
                ErrorCode::WorkspaceChangedSincePreview
                    | ErrorCode::WorkspaceInvalid
                    | ErrorCode::WorkspaceVersionUnsupported
            ));
            assert!(requests
                .lock()
                .unwrap()
                .iter()
                .all(|(_, body)| body.is_none()));
        }
    }
    #[tokio::test]
    async fn permissions_network_and_incomplete_trees_are_not_missing() {
        for (status, expected) in [
            (403, ErrorCode::GithubPermissionDenied),
            (503, ErrorCode::GithubUnavailable),
        ] {
            let (github, _) = fixture_http(vec![(
                "/repos/team/source",
                status,
                json!({"message":"unavailable"}),
            )]);
            assert_eq!(
                begin(
                    &github,
                    &WorkspaceEditSessions::default(),
                    AUTH,
                    source(),
                    "Team".into()
                )
                .await
                .err()
                .unwrap()
                .code,
                expected
            );
        }
        let mut replies = missing();
        replies[2].1 = json!({"truncated":true,"tree":[]});
        let (github, _) = fixture(replies);
        assert!(begin(
            &github,
            &WorkspaceEditSessions::default(),
            AUTH,
            source(),
            "Team".into()
        )
        .await
        .is_err());
    }
}

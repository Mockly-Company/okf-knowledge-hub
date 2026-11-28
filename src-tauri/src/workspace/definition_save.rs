//! Conditional one-file commit primitive. The app command is wired only after
//! durable request claiming/reconciliation is available.
use super::shared::WorkspaceSourceRef;
use crate::{
    error::{AppError, ErrorCode},
    github::GithubService,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub struct PreparedWrite {
    pub source: WorkspaceSourceRef,
    pub branch: String,
    pub base_commit: String,
    pub payload: String,
    pub digest: String,
    pub request_id: Uuid,
}
fn conflict() -> AppError {
    AppError::new(
        ErrorCode::WorkspaceChangedSincePreview,
        "다른 변경이 먼저 반영됐어요. 최신 내용과 비교한 뒤 다시 확인해 주세요.",
    )
}
fn unknown() -> AppError {
    AppError::new(
        ErrorCode::GithubUnavailable,
        "저장 결과를 확인하지 못했어요. 다시 저장하지 말고 반영 여부를 확인해 주세요.",
    )
    .with_detail("mutationOutcome", "unknown")
}
pub async fn conditional_commit(
    github: &GithubService,
    write: &PreparedWrite,
    confirmed: bool,
) -> Result<String, AppError> {
    conditional_commit_checked(github, write, confirmed, || Ok(())).await
}
pub async fn conditional_commit_checked<F>(
    github: &GithubService,
    write: &PreparedWrite,
    confirmed: bool,
    before_mutation: F,
) -> Result<String, AppError>
where
    F: FnOnce() -> Result<(), AppError>,
{
    if !confirmed {
        return Err(AppError::new(
            ErrorCode::AuthenticationDenied,
            "변경 내용을 확인한 뒤 저장해 주세요.",
        ));
    }
    let pieces: Vec<_> = write.source.full_name.split('/').collect();
    if pieces.len() != 2
        || pieces.iter().any(|part| {
            part.is_empty()
                || matches!(*part, "." | "..")
                || !part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        })
        || write.source.repository_id.is_empty()
        || write.branch.is_empty()
        || write.branch.chars().any(char::is_control)
        || write.base_commit.len() != 40
        || !write.base_commit.bytes().all(|b| b.is_ascii_hexdigit())
        || write.payload.len() > 200 * 1024
        || write.digest != format!("{:x}", Sha256::digest(write.payload.as_bytes()))
        || write.request_id.is_nil()
    {
        return Err(AppError::new(
            ErrorCode::WorkspaceInvalid,
            "확인한 저장 내용을 다시 준비해 주세요.",
        ));
    }
    let data = github.graphql_value("query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id viewerPermission defaultBranchRef{id name target{oid}}}}", json!({"owner":pieces[0],"name":pieces[1]})).await?;
    let repository = &data["repository"];
    if repository["id"].as_str() != Some(write.source.repository_id.as_str())
        || repository["defaultBranchRef"]["name"].as_str() != Some(write.branch.as_str())
        || repository["defaultBranchRef"]["target"]["oid"].as_str()
            != Some(write.base_commit.as_str())
    {
        return Err(conflict());
    }
    if !matches!(
        repository["viewerPermission"].as_str(),
        Some("WRITE" | "MAINTAIN" | "ADMIN")
    ) {
        return Err(AppError::new(
            ErrorCode::GithubPermissionDenied,
            "설정 저장소를 수정할 권한이 없어요.",
        ));
    }
    let branch_id = repository["defaultBranchRef"]["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(conflict)?;
    before_mutation()?;
    // Use the verified immutable repository ID and a compare-and-swap head. There
    // is deliberately no PR, alternate branch, force update or retry fallback.
    let result = github.graphql_value(GithubService::WORKSPACE_COMMIT_MUTATION, json!({"input":{
        "branch":{"id":branch_id},
        "expectedHeadOid":write.base_commit,
        "fileChanges":{"additions":[{"path":".okf/workspace.yml","contents":STANDARD.encode(write.payload.as_bytes())}]},
        "message":{"headline":"Update workspace configuration","body":format!("OkHub-Workspace-Request: {}\nOkHub-Workspace-Digest: {}", write.request_id, write.digest)},
        "clientMutationId":write.request_id.to_string()
    }})).await.map_err(|error| {if error.details.get("mutationOutcome").is_some_and(|value|value=="rejected"){return error;}match error.code { ErrorCode::GithubPermissionDenied | ErrorCode::AuthenticationDenied | ErrorCode::ReauthenticationRequired | ErrorCode::AuthenticationExpired => error, _ => error.with_detail("mutationOutcome", "unknown") }})?;
    let result = &result["createCommitOnBranch"];
    let commit = result["commit"]["oid"]
        .as_str()
        .filter(|sha| sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(unknown)?;
    if result["clientMutationId"].as_str() != Some(write.request_id.to_string().as_str()) {
        return Err(unknown());
    }
    Ok(commit.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::automation_test_support::fixture;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};
    fn write() -> PreparedWrite {
        let payload = "# exact prepared payload\n".to_owned();
        PreparedWrite {
            source: WorkspaceSourceRef {
                repository_id: "R_SOURCE".into(),
                full_name: "team/source".into(),
            },
            branch: "main".into(),
            base_commit: "a".repeat(40),
            digest: format!("{:x}", Sha256::digest(payload.as_bytes())),
            payload,
            request_id: Uuid::parse_str("d5b90530-6041-47e3-a348-2bff3642d5fb").unwrap(),
        }
    }
    fn head(sha: &str, branch: &str) -> Value {
        json!({"data":{"repository":{"id":"R_SOURCE","nameWithOwner":"team/source","viewerPermission":"WRITE","defaultBranchRef":{"id":"REF_SOURCE_MAIN","name":branch,"target":{"oid":sha}}}}})
    }
    #[tokio::test]
    async fn definitive_mutation_head_conflict_is_not_an_unknown_result() {
        let (github, _) = fixture(vec![
            ("/graphql", head(&write().base_commit, "main")),
            (
                "/graphql",
                json!({"data":{"createCommitOnBranch":null},"errors":[{"type":"STALE_DATA","path":["createCommitOnBranch"],"message":"Expected branch to point to the expected head but it did not."}]}),
            ),
        ]);
        let error = conditional_commit(&github, &write(), true)
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::WorkspaceChangedSincePreview);
        assert_ne!(
            error.details.get("mutationOutcome").map(String::as_str),
            Some("unknown")
        );
    }
    #[tokio::test]
    async fn nested_partial_or_unknown_mutation_errors_remain_uncertain() {
        for response in [
            json!({"data":{"createCommitOnBranch":{"commit":{"oid":"c".repeat(40)}}},"errors":[{"type":"STALE_DATA","path":["createCommitOnBranch"]}]}),
            json!({"data":{"createCommitOnBranch":null},"errors":[{"type":"STALE_DATA","path":["createCommitOnBranch","commit"]}]}),
            json!({"data":{"createCommitOnBranch":null},"errors":[{"type":"INTERNAL","path":["createCommitOnBranch"]}]}),
        ] {
            let (github, _) = fixture(vec![
                ("/graphql", head(&write().base_commit, "main")),
                ("/graphql", response),
            ]);
            let error = conditional_commit(&github, &write(), true)
                .await
                .unwrap_err();
            assert_eq!(
                error.details.get("mutationOutcome").map(String::as_str),
                Some("unknown")
            );
        }
    }
    #[tokio::test]
    async fn confirmation_required_for_write() {
        let (github, requests) = fixture(vec![]);
        assert_eq!(
            conditional_commit(&github, &write(), false)
                .await
                .unwrap_err()
                .code,
            ErrorCode::AuthenticationDenied
        );
        assert!(requests.lock().unwrap().is_empty());
    }
    #[tokio::test]
    async fn changed_head_or_default_branch_never_overwrites() {
        for (sha, branch) in [("b".repeat(40), "main"), ("a".repeat(40), "release")] {
            let (github, requests) = fixture(vec![("/graphql", head(&sha, branch))]);
            assert_eq!(
                conditional_commit(&github, &write(), true)
                    .await
                    .unwrap_err()
                    .code,
                ErrorCode::WorkspaceChangedSincePreview
            );
            assert_eq!(requests.lock().unwrap().len(), 1);
        }
    }
    #[tokio::test]
    async fn commits_only_exact_prepared_file_with_expected_head() {
        let write = write();
        let (github, requests) = fixture(vec![
            ("/graphql", head(&write.base_commit, "main")),
            (
                "/graphql",
                json!({"data":{"createCommitOnBranch":{"clientMutationId":write.request_id.to_string(),"commit":{"oid":"c".repeat(40)}}}}),
            ),
        ]);
        assert_eq!(
            conditional_commit(&github, &write, true).await.unwrap(),
            "c".repeat(40)
        );
        let requests = requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        let input = &requests[1].1.as_ref().unwrap()["variables"]["input"];
        assert_eq!(input["expectedHeadOid"], "a".repeat(40));
        assert_eq!(input["branch"], json!({"id":"REF_SOURCE_MAIN"}));
        assert_eq!(
            input["fileChanges"],
            json!({"additions":[{"path":".okf/workspace.yml","contents":STANDARD.encode(write.payload.as_bytes())}]})
        );
        assert!(input["message"]["body"]
            .as_str()
            .unwrap()
            .contains(&write.request_id.to_string()));
    }
    #[tokio::test]
    async fn protected_branch_never_falls_back_to_pr() {
        let write = write();
        let (github, requests) = fixture(vec![
            ("/graphql", head(&write.base_commit, "main")),
            (
                "/graphql",
                json!({"errors":[{"type":"FORBIDDEN","message":"Protected branch"}]}),
            ),
        ]);
        assert_eq!(
            conditional_commit(&github, &write, true)
                .await
                .unwrap_err()
                .code,
            ErrorCode::GithubPermissionDenied
        );
        assert_eq!(requests.lock().unwrap().len(), 2);
    }
    #[tokio::test]
    async fn invalidated_confirmation_between_lookup_and_mutation_never_writes() {
        let write = write();
        let (github, requests) = fixture(vec![("/graphql", head(&write.base_commit, "main"))]);
        let result = conditional_commit_checked(&github, &write, true, || Err(conflict())).await;
        assert_eq!(
            result.unwrap_err().code,
            ErrorCode::WorkspaceChangedSincePreview
        );
        assert_eq!(requests.lock().unwrap().len(), 1);
    }
}

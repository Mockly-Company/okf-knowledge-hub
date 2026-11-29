//! Read-only board candidates for a validated editing session.

use super::model::GithubProjectRef;
use crate::{
    error::{AppError, ErrorCode},
    github::GithubService,
    project_board::{parse_project_url, ProjectOwnerScope, ResolvedGithubProject},
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCandidatePage {
    pub items: Vec<ResolvedGithubProject>,
    pub has_more: bool,
    pub continuation: Option<String>,
    pub truncated: bool,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ProjectCandidateRequest {
    Reference { url: String },
    Selected { project: GithubProjectRef },
}
fn invalid(message: &str) -> AppError {
    AppError::new(ErrorCode::WorkspaceInvalid, message)
}
pub(crate) async fn list(github: &GithubService) -> Result<ProjectCandidatePage, AppError> {
    let (items, truncated) = github.list_projects().await?;
    let mut seen = HashMap::new();
    let mut result = vec![];
    for item in items {
        let project = ResolvedGithubProject {
            id: item.id,
            owner: item.owner,
            number: item.number,
            title: item.title,
            scope: if item.organization {
                ProjectOwnerScope::Organization
            } else {
                ProjectOwnerScope::User
            },
        };
        if let Some(old) = seen.insert(
            project.id.clone(),
            (project.owner.clone(), project.number, project.scope),
        ) {
            if old != (project.owner.clone(), project.number, project.scope) {
                return Err(invalid("보드 식별 정보가 충돌해요."));
            }
            continue;
        }
        result.push(project);
    }
    // The existing upstream query is bounded, not cursor-paginated. Truncation
    // stays explicit; a pasted GitHub reference can resolve an unlisted board.
    Ok(ProjectCandidatePage {
        items: result,
        has_more: false,
        continuation: None,
        truncated,
    })
}
pub(crate) async fn resolve(
    github: &GithubService,
    request: ProjectCandidateRequest,
) -> Result<ResolvedGithubProject, AppError> {
    let (scope, owner, number, expected) = match request {
        ProjectCandidateRequest::Reference { url } => {
            let parsed = parse_project_url(&url)
                .map_err(|_| invalid("GitHub 보드 주소를 확인해 주세요."))?;
            (Some(parsed.scope), parsed.owner, parsed.number, None)
        }
        ProjectCandidateRequest::Selected { project } => (
            project.scope,
            project.owner,
            project.number,
            Some(project.id),
        ),
    };
    if owner.is_empty()
        || !owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        || number == 0
        || number > i32::MAX as u64
        || expected.as_ref().is_some_and(|id| id.trim().is_empty())
    {
        return Err(invalid("보드 식별 정보를 확인해 주세요."));
    }
    let mut actual_scope = scope.unwrap_or(ProjectOwnerScope::Organization);
    let summary = match github.resolve_project(actual_scope, &owner, number).await {
        Err(error)
            if scope.is_none()
                && error
                    .details
                    .get("reason")
                    .is_some_and(|reason| reason == "project_not_found") =>
        {
            actual_scope = ProjectOwnerScope::User;
            github.resolve_project(actual_scope, &owner, number).await?
        }
        other => other?,
    };
    if summary.id.trim().is_empty() {
        return Err(invalid("보드 ID를 확인할 수 없어요."));
    }
    if expected.is_some_and(|id| id != summary.id) {
        return Err(AppError::new(
            ErrorCode::WorkspaceChangedSincePreview,
            "보드 연결 대상이 변경됐어요. 다시 선택해 주세요.",
        ));
    }
    Ok(ResolvedGithubProject {
        id: summary.id,
        owner: summary.owner,
        number: summary.number,
        title: summary.title,
        scope: actual_scope,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::automation_test_support::{fixture, fixture_http};
    use serde_json::json;
    #[tokio::test]
    async fn project_paging_or_truncation_is_visible_and_scope_is_not_inferred_from_number() {
        let (github, requests) = fixture(vec![(
            "/graphql",
            json!({"data":{"viewer":{"login":"me","organizations":{"pageInfo":{"hasNextPage":true},"nodes":[{"login":"team","projectsV2":{"pageInfo":{"hasNextPage":false},"nodes":[{"id":"P1","number":1,"title":"Team","closed":false}]}}]},"projectsV2":{"pageInfo":{"hasNextPage":false},"nodes":[{"id":"P2","number":1,"title":"Personal","closed":false}]}}}}),
        )]);
        let page = list(&github).await.unwrap();
        assert!(page.truncated);
        assert!(!page.has_more);
        assert!(page.continuation.is_none());
        assert_eq!(page.items.len(), 2);
        assert_eq!(page.items[0].scope, ProjectOwnerScope::Organization);
        assert_eq!(page.items[1].scope, ProjectOwnerScope::User);
        assert!(requests
            .lock()
            .unwrap()
            .iter()
            .all(|(_, body)| !body.as_ref().unwrap()["query"]
                .as_str()
                .unwrap()
                .contains("mutation")));
    }
    #[tokio::test]
    async fn selected_board_is_resolved_again_and_identity_mismatch_is_rejected() {
        let response = json!({"data":{"organization":{"projectV2":{"id":"ACTUAL","number":3,"title":"Board"}}}});
        let (github, _) = fixture(vec![("/graphql", response)]);
        let project = GithubProjectRef {
            id: "OTHER".into(),
            owner: "team".into(),
            number: 3,
            scope: Some(ProjectOwnerScope::Organization),
            extra: Default::default(),
        };
        assert_eq!(
            resolve(&github, ProjectCandidateRequest::Selected { project })
                .await
                .unwrap_err()
                .code,
            ErrorCode::WorkspaceChangedSincePreview
        );
    }
    #[tokio::test]
    async fn invalid_reference_and_denied_board_do_not_become_empty_candidates() {
        let (github, requests) = fixture(vec![]);
        assert!(resolve(
            &github,
            ProjectCandidateRequest::Reference {
                url: "https://example.com/orgs/team/projects/3".into()
            }
        )
        .await
        .is_err());
        assert!(requests.lock().unwrap().is_empty());
        let (github, _) = fixture_http(vec![("/graphql", 403, json!({"message":"forbidden"}))]);
        assert_eq!(
            list(&github).await.unwrap_err().code,
            ErrorCode::GithubPermissionDenied
        );
    }
}

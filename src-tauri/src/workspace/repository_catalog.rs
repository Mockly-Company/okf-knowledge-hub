//! Draft-scoped, read-only Git folder discovery.

use super::{
    definition_edit::WorkspaceEditSession,
    model::{
        document_scopes::{credential_path, normalized_path},
        GithubRepositoryRef,
    },
};
use crate::{
    auth::ports::{Clock, SystemClock},
    error::{AppError, ErrorCode},
    github::GithubService,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
};
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FolderRequest {
    pub repository_id: String,
    pub parent: String,
    pub commit: Option<String>,
    pub continuation: Option<Uuid>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderNode {
    pub path: String,
    pub name: String,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderPage {
    pub repository: GithubRepositoryRef,
    pub commit: String,
    pub parent: String,
    pub nodes: Vec<FolderNode>,
    pub has_more: bool,
    pub continuation: Option<Uuid>,
    pub truncated: bool,
    pub recursive_fallback: bool,
}
struct Snapshot {
    repository: GithubRepositoryRef,
    selected_name: String,
    commit: String,
    expires: i64,
    all: Option<Vec<FolderNode>>,
    trees: HashMap<String, String>,
    loaded: HashMap<String, Vec<FolderNode>>,
    pages: BTreeMap<Uuid, (String, usize)>,
}
pub struct RepositoryCatalog {
    clock: Arc<dyn Clock>,
    page_size: usize,
    snapshots: tokio::sync::Mutex<HashMap<(Uuid, String), Snapshot>>,
}
impl Default for RepositoryCatalog {
    fn default() -> Self {
        Self::new(Arc::new(SystemClock), 100)
    }
}
fn invalid(message: &str) -> AppError {
    AppError::new(ErrorCode::WorkspaceInvalid, message)
}
fn stale() -> AppError {
    AppError::new(
        ErrorCode::WorkspaceChangedSincePreview,
        "폴더 목록의 기준이 달라졌어요. 다시 열어 주세요.",
    )
}
fn repo_parts(name: &str) -> Result<(&str, &str), AppError> {
    let (owner, repo) = name
        .split_once('/')
        .ok_or_else(|| invalid("저장소 주소를 확인해 주세요."))?;
    if [owner, repo].iter().any(|s| {
        s.is_empty()
            || *s == "."
            || *s == ".."
            || !s
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    }) {
        return Err(invalid("저장소 주소를 확인해 주세요."));
    }
    Ok((owner, repo))
}
fn tree_nodes(
    tree: &Value,
    parent: &str,
    recursive: bool,
) -> Result<Vec<(FolderNode, String)>, AppError> {
    if tree["truncated"].as_bool() != Some(false) {
        return Err(invalid("폴더 목록이 잘려 전체 범위를 확인할 수 없어요."));
    }
    let entries = tree["tree"]
        .as_array()
        .ok_or_else(|| invalid("폴더 목록 응답을 확인할 수 없어요."))?;
    if entries.len() > 100_000 {
        return Err(invalid("폴더 목록이 조회 한도를 넘었어요."));
    }
    let mut nodes = BTreeMap::new();
    for entry in entries {
        if entry["type"] != "tree" || entry["mode"] != "040000" {
            continue;
        }
        let path = entry["path"]
            .as_str()
            .ok_or_else(|| invalid("폴더 경로가 없어요."))?;
        if (!recursive && path.contains('/'))
            || normalized_path(path).as_deref() != Some(path)
            || path == "."
        {
            return Err(invalid("폴더 경로가 잘못됐어요."));
        }
        let full = if parent == "." {
            path.into()
        } else {
            format!("{parent}/{path}")
        };
        if credential_path(&full) {
            continue;
        }
        let sha = entry["sha"]
            .as_str()
            .filter(|s| {
                !s.is_empty()
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
            })
            .ok_or_else(|| invalid("폴더 버전을 확인할 수 없어요."))?;
        let node = FolderNode {
            name: path.rsplit('/').next().unwrap_or(path).into(),
            path: full.clone(),
        };
        nodes.insert(full, (node, sha.into()));
    }
    Ok(nodes.into_values().collect())
}
async fn read_tree(
    github: &GithubService,
    repository: &GithubRepositoryRef,
    sha: &str,
    recursive: bool,
) -> Result<Value, AppError> {
    let (owner, repo) = repo_parts(&repository.full_name)?;
    github
        .automation_get(
            &["repos", owner, repo, "git", "trees", sha],
            &if recursive {
                vec![("recursive", "1".into())]
            } else {
                vec![]
            },
        )
        .await
        .map_err(|error| {
            if error.code == ErrorCode::GithubResourceNotFound {
                AppError::new(
                    ErrorCode::CommitNotFound,
                    "조회 중인 저장소 버전을 찾을 수 없어요.",
                )
            } else {
                error
            }
        })
}
impl RepositoryCatalog {
    pub(crate) fn new(clock: Arc<dyn Clock>, page_size: usize) -> Self {
        Self {
            clock,
            page_size: page_size.clamp(1, 100),
            snapshots: Default::default(),
        }
    }
    pub(crate) async fn list(
        &self,
        github: &GithubService,
        session: &WorkspaceEditSession,
        request: FolderRequest,
    ) -> Result<FolderPage, AppError> {
        let now = self.clock.now_unix();
        if now < 0 || now >= session.expires_at_unix {
            return Err(stale());
        }
        let selected = session
            .draft
            .repositories
            .iter()
            .find(|r| r.repository.id == request.repository_id)
            .ok_or_else(|| invalid("선택한 저장소에서만 폴더를 조회할 수 있어요."))?;
        let parent = normalized_path(&request.parent)
            .filter(|p| !credential_path(p))
            .ok_or_else(|| invalid("폴더 경로를 확인해 주세요."))?;
        let key = (session.draft_id, request.repository_id.clone());
        let mut snapshots = self.snapshots.lock().await;
        snapshots.retain(|_, value| value.expires > now);
        if !snapshots.contains_key(&key) {
            if request.commit.is_some() || request.continuation.is_some() {
                return Err(stale());
            }
            if snapshots.len() >= 128 {
                return Err(invalid("열린 폴더 목록이 너무 많아요."));
            }
            let (owner, repo) = repo_parts(&selected.repository.full_name)?;
            let detail = github.automation_get(&["repos", owner, repo], &[]).await?;
            if detail["node_id"].as_str() != Some(selected.repository.id.as_str())
                && detail["id"].as_u64().map(|id| id.to_string()).as_deref()
                    != Some(selected.repository.id.as_str())
            {
                return Err(stale());
            }
            let repository = GithubRepositoryRef {
                id: selected.repository.id.clone(),
                full_name: detail["full_name"]
                    .as_str()
                    .ok_or_else(|| invalid("저장소 이름을 확인할 수 없어요."))?
                    .into(),
                extra: Default::default(),
            };
            let (owner, repo) = repo_parts(&repository.full_name)?;
            let branch = detail["default_branch"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| invalid("아직 커밋이 없는 저장소예요."))?;
            let head = github
                .automation_get(&["repos", owner, repo, "commits", branch], &[])
                .await?;
            let commit = head["sha"]
                .as_str()
                .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                .ok_or_else(|| invalid("저장소의 기준 커밋을 확인할 수 없어요."))?
                .to_owned();
            let recursive = read_tree(github, &repository, &commit, true).await?;
            let mut snapshot = Snapshot {
                repository,
                selected_name: selected.repository.full_name.clone(),
                commit: commit.clone(),
                expires: session.expires_at_unix,
                all: None,
                trees: HashMap::from([(".".into(), commit)]),
                loaded: Default::default(),
                pages: Default::default(),
            };
            if recursive["truncated"] == true {
                let root = read_tree(github, &snapshot.repository, &snapshot.commit, false).await?;
                let entries = tree_nodes(&root, ".", false)?;
                snapshot.loaded.insert(
                    ".".into(),
                    entries.iter().map(|(node, _)| node.clone()).collect(),
                );
                snapshot
                    .trees
                    .extend(entries.into_iter().map(|(node, sha)| (node.path, sha)));
            } else {
                snapshot.all = Some(
                    tree_nodes(&recursive, ".", true)?
                        .into_iter()
                        .map(|(node, _)| node)
                        .collect(),
                );
            }
            if self.clock.now_unix() >= session.expires_at_unix {
                return Err(stale());
            }
            snapshots.insert(key.clone(), snapshot);
        }
        let snapshot = snapshots.get_mut(&key).ok_or_else(stale)?;
        if snapshot.selected_name != selected.repository.full_name
            || request
                .commit
                .as_ref()
                .is_some_and(|sha| sha != &snapshot.commit)
        {
            return Err(stale());
        }
        let offset = if let Some(token) = request.continuation {
            if request.commit.as_deref() != Some(snapshot.commit.as_str()) {
                return Err(stale());
            }
            let (scope, offset) = snapshot.pages.get(&token).ok_or_else(stale)?;
            if scope != &parent {
                return Err(stale());
            }
            *offset
        } else {
            0
        };
        let nodes = if let Some(all) = &snapshot.all {
            if parent != "." && !all.iter().any(|n| n.path == parent) {
                return Err(invalid("선택한 폴더가 조회 범위에 없어요."));
            }
            all.iter()
                .filter(|node| node.path.rsplit_once('/').map(|(p, _)| p).unwrap_or(".") == parent)
                .cloned()
                .collect::<Vec<_>>()
        } else {
            if !snapshot.loaded.contains_key(&parent) {
                let sha = snapshot
                    .trees
                    .get(&parent)
                    .ok_or_else(|| invalid("먼저 상위 폴더를 열어 주세요."))?
                    .clone();
                let tree = read_tree(github, &snapshot.repository, &sha, false).await?;
                let entries = tree_nodes(&tree, &parent, false)?;
                snapshot.loaded.insert(
                    parent.clone(),
                    entries.iter().map(|(node, _)| node.clone()).collect(),
                );
                snapshot
                    .trees
                    .extend(entries.into_iter().map(|(node, sha)| (node.path, sha)));
            }
            snapshot.loaded.get(&parent).cloned().ok_or_else(stale)?
        };
        if self.clock.now_unix() >= session.expires_at_unix {
            return Err(stale());
        }
        let end = (offset + self.page_size).min(nodes.len());
        if offset > end {
            return Err(stale());
        }
        let has_more = end < nodes.len();
        let continuation = if has_more {
            let existing = snapshot
                .pages
                .iter()
                .find(|(_, value)| **value == (parent.clone(), end))
                .map(|(id, _)| *id);
            let id = existing.unwrap_or_else(Uuid::new_v4);
            snapshot.pages.insert(id, (parent.clone(), end));
            Some(id)
        } else {
            None
        };
        Ok(FolderPage {
            repository: snapshot.repository.clone(),
            commit: snapshot.commit.clone(),
            parent,
            nodes: nodes[offset..end].to_vec(),
            has_more,
            continuation,
            truncated: false,
            recursive_fallback: snapshot.all.is_none(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::automation_test_support::{fixture, fixture_http};
    use crate::workspace::{
        definition_edit::{WorkspaceEditDraft, WorkspaceEditSessions},
        management::RegistrationAuthority,
        shared::WorkspaceSourceRef,
    };
    use serde_json::json;
    struct FixedClock;
    impl Clock for FixedClock {
        fn now_unix(&self) -> i64 {
            1000
        }
    }
    const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    fn session() -> WorkspaceEditSession {
        let store = WorkspaceEditSessions::new(Arc::new(FixedClock));
        let auth = RegistrationAuthority {
            account_id: 1,
            auth_generation: 2,
        };
        let session = store
            .begin_new(
                auth,
                WorkspaceSourceRef {
                    repository_id: "SOURCE".into(),
                    full_name: "team/source".into(),
                },
                "Team".into(),
                SHA.into(),
                "main".into(),
            )
            .unwrap();
        let draft: WorkspaceEditDraft = serde_json::from_value(json!({"repositories":[{"repository":{"id":"R_DOCS","full_name":"team/docs"},"uses":["document"],"folderRules":[{"path":".","action":"include"}],"codeEntries":[],"documentExtra":{}}],"projects":[],"defaultProjectId":null})).unwrap();
        store.update(session.draft_id, auth, 0, draft).unwrap()
    }
    fn request() -> FolderRequest {
        FolderRequest {
            repository_id: "R_DOCS".into(),
            parent: ".".into(),
            commit: None,
            continuation: None,
        }
    }
    fn detail() -> serde_json::Value {
        json!({"node_id":"R_DOCS","full_name":"team/docs","default_branch":"main"})
    }
    fn tree(truncated: bool) -> serde_json::Value {
        json!({"truncated":truncated,"tree":[{"path":"docs","type":"tree","mode":"040000","sha":"TREE_DOCS"},{"path":"specs","type":"tree","mode":"040000","sha":"TREE_SPECS"},{"path":"tests","type":"tree","mode":"040000","sha":"TREE_TESTS"}]})
    }
    #[tokio::test]
    async fn folder_page_keeps_repository_and_commit() {
        let (github, calls) = fixture(vec![
            ("/repos/team/docs", detail()),
            ("/repos/team/docs/commits/main", json!({"sha":SHA})),
            (
                "/repos/team/docs/git/trees/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                tree(false),
            ),
        ]);
        let catalog = RepositoryCatalog::new(Arc::new(FixedClock), 2);
        let session = session();
        let first = catalog.list(&github, &session, request()).await.unwrap();
        assert_eq!(
            first
                .nodes
                .iter()
                .map(|n| n.path.as_str())
                .collect::<Vec<_>>(),
            ["docs", "specs"]
        );
        assert!(first.has_more);
        let mut next = request();
        next.commit = Some(first.commit.clone());
        next.continuation = first.continuation;
        let second = catalog.list(&github, &session, next.clone()).await.unwrap();
        assert_eq!(second.commit, SHA);
        assert_eq!(second.repository.id, "R_DOCS");
        assert_eq!(second.nodes[0].path, "tests");
        assert!(!second.has_more);
        next.commit = Some("b".repeat(40));
        assert!(catalog.list(&github, &session, next).await.is_err());
        assert_eq!(calls.lock().unwrap().len(), 3);
    }
    #[tokio::test]
    async fn truncated_tree_is_not_complete_and_falls_back_to_subtrees() {
        let (github, calls) = fixture(vec![
            ("/repos/team/docs", detail()),
            ("/repos/team/docs/commits/main", json!({"sha":SHA})),
            (
                "/repos/team/docs/git/trees/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                tree(true),
            ),
            (
                "/repos/team/docs/git/trees/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                json!({"truncated":false,"tree":[{"path":"docs","type":"tree","mode":"040000","sha":"TREE_DOCS"}]}),
            ),
            (
                "/repos/team/docs/git/trees/TREE_DOCS",
                json!({"truncated":false,"tree":[{"path":"api","type":"tree","mode":"040000","sha":"TREE_API"}]}),
            ),
        ]);
        let catalog = RepositoryCatalog::new(Arc::new(FixedClock), 100);
        let session = session();
        let first = catalog.list(&github, &session, request()).await.unwrap();
        assert!(first.recursive_fallback);
        assert!(!first.truncated);
        assert_eq!(first.nodes.len(), 1);
        let child = catalog
            .list(
                &github,
                &session,
                FolderRequest {
                    parent: "docs".into(),
                    commit: Some(SHA.into()),
                    ..request()
                },
            )
            .await
            .unwrap();
        assert_eq!(child.nodes[0].path, "docs/api");
        assert!(!calls
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .0
            .contains("recursive"));
    }
    #[tokio::test]
    async fn non_directory_and_symlink_are_not_candidates_and_escape_is_rejected() {
        let (github, _) = fixture(vec![
            ("/repos/team/docs", detail()),
            ("/repos/team/docs/commits/main", json!({"sha":SHA})),
            (
                "/repos/team/docs/git/trees/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                json!({"truncated":false,"tree":[{"path":"docs","type":"tree","mode":"040000","sha":"TREE"},{"path":"linked","type":"blob","mode":"120000","sha":"LINK"},{"path":"README.md","type":"blob","mode":"100644","sha":"FILE"},{"path":".ssh","type":"tree","mode":"040000","sha":"SECRET"}]}),
            ),
        ]);
        let catalog = RepositoryCatalog::new(Arc::new(FixedClock), 100);
        let session = session();
        let result = catalog.list(&github, &session, request()).await.unwrap();
        assert_eq!(
            result
                .nodes
                .iter()
                .map(|n| n.path.as_str())
                .collect::<Vec<_>>(),
            ["docs"]
        );
        assert!(catalog
            .list(
                &github,
                &session,
                FolderRequest {
                    parent: "../outside".into(),
                    ..request()
                }
            )
            .await
            .is_err());
        assert!(catalog
            .list(
                &github,
                &session,
                FolderRequest {
                    repository_id: "OTHER".into(),
                    ..request()
                }
            )
            .await
            .is_err());
    }
    #[tokio::test]
    async fn permission_failure_is_not_empty_and_a_renamed_repository_keeps_its_id() {
        let (github, _) = fixture_http(vec![(
            "/repos/team/docs",
            403,
            json!({"message":"forbidden"}),
        )]);
        let catalog = RepositoryCatalog::new(Arc::new(FixedClock), 100);
        assert_eq!(
            catalog
                .list(&github, &session(), request())
                .await
                .unwrap_err()
                .code,
            ErrorCode::GithubPermissionDenied
        );
        let (github, _) = fixture(vec![
            (
                "/repos/team/docs",
                json!({"node_id":"R_DOCS","full_name":"team/renamed","default_branch":"main"}),
            ),
            ("/repos/team/renamed/commits/main", json!({"sha":SHA})),
            (
                "/repos/team/renamed/git/trees/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                tree(false),
            ),
        ]);
        let result = catalog.list(&github, &session(), request()).await.unwrap();
        assert_eq!(result.repository.full_name, "team/renamed");
    }
    #[tokio::test]
    async fn incomplete_fallback_and_missing_pinned_commit_never_become_empty_pages() {
        let (github, _) = fixture(vec![
            ("/repos/team/docs", detail()),
            ("/repos/team/docs/commits/main", json!({"sha":SHA})),
            (
                "/repos/team/docs/git/trees/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                tree(true),
            ),
            (
                "/repos/team/docs/git/trees/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                tree(true),
            ),
        ]);
        let catalog = RepositoryCatalog::new(Arc::new(FixedClock), 100);
        assert_eq!(
            catalog
                .list(&github, &session(), request())
                .await
                .unwrap_err()
                .code,
            ErrorCode::WorkspaceInvalid
        );
        let (github, _) = fixture_http(vec![
            ("/repos/team/docs", 200, detail()),
            ("/repos/team/docs/commits/main", 200, json!({"sha":SHA})),
            (
                "/repos/team/docs/git/trees/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                404,
                json!({"message":"Not Found"}),
            ),
        ]);
        assert_eq!(
            catalog
                .list(&github, &session(), request())
                .await
                .unwrap_err()
                .code,
            ErrorCode::CommitNotFound
        );
    }
    #[tokio::test]
    async fn expired_session_and_unissued_commit_or_cursor_do_not_touch_transport() {
        let (github, requests) = fixture(vec![]);
        let catalog = RepositoryCatalog::new(Arc::new(FixedClock), 100);
        let mut expired = session();
        expired.expires_at_unix = 1000;
        assert!(catalog.list(&github, &expired, request()).await.is_err());
        assert!(catalog
            .list(
                &github,
                &session(),
                FolderRequest {
                    commit: Some(SHA.into()),
                    ..request()
                }
            )
            .await
            .is_err());
        assert!(catalog
            .list(
                &github,
                &session(),
                FolderRequest {
                    continuation: Some(Uuid::new_v4()),
                    ..request()
                }
            )
            .await
            .is_err());
        assert!(requests.lock().unwrap().is_empty());
    }
}

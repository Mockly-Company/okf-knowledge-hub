use super::model::KnowledgeRepository;
use crate::{
    error::{AppError, CommandResult, ErrorCode},
    github::GithubService,
    state::AppServices,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use tauri::{Manager, State};

const TEMPLATE: &str = include_str!("agents_md_template.md");
const LIMIT: usize = 200 * 1024;
const PRIMARY: &str = ".okf/AGENTS.md";
const FALLBACK: &str = "AGENTS.md";

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamRules {
    content: Option<String>,
    template: &'static str,
    repository: String,
    repository_id: String,
    head: String,
    can_edit: bool,
}

fn error(code: ErrorCode, message: &str) -> AppError {
    AppError::new(code, message)
}

fn unavailable() -> AppError {
    error(
        ErrorCode::GithubUnavailable,
        "워크스페이스 규칙을 확인하지 못했습니다.",
    )
}

fn conflict() -> AppError {
    error(
        ErrorCode::WorkspaceChangedSincePreview,
        "다른 변경이 먼저 반영됐습니다. 최신 규칙과 비교해 주세요.",
    )
}

fn selected(state: &AppServices) -> CommandResult<KnowledgeRepository> {
    use super::model::CurrentWorkspaceStatus;
    state
        .local_settings
        .load_current()?
        .filter(|workspace| workspace.status == CurrentWorkspaceStatus::Connected)
        .and_then(|workspace| workspace.repository)
        .ok_or_else(|| {
            error(
                ErrorCode::WorkspaceMissing,
                "연결된 규칙 저장소가 없습니다.",
            )
        })
}

fn valid_content(content: &str) -> CommandResult<()> {
    if content.len() > LIMIT {
        return Err(error(
            ErrorCode::WorkspaceInvalid,
            "규칙은 200 KB 이하로 작성해 주세요.",
        )
        .with_detail("reason", "rules_too_large"));
    }
    Ok(())
}

struct Snapshot {
    rules: TeamRules,
    branch_id: String,
    path: &'static str,
}

fn select_blob(data: &Value) -> CommandResult<(&'static str, Option<String>)> {
    for (key, path) in [("primary", PRIMARY), ("fallback", FALLBACK)] {
        let value = &data[key];
        if value.is_null() {
            continue;
        }
        if value["isTruncated"].as_bool() != Some(false)
            || value["isBinary"].as_bool() != Some(false)
        {
            return Err(unavailable());
        }
        let text = value["text"].as_str().ok_or_else(unavailable)?;
        valid_content(text)?;
        return Ok((path, Some(text.to_owned())));
    }
    Ok((PRIMARY, None))
}

async fn snapshot(github: &GithubService, repo: &KnowledgeRepository) -> CommandResult<Snapshot> {
    let (owner, name) = repo.full_name.split_once('/').ok_or_else(unavailable)?;
    let data = github.graphql_value("query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id viewerPermission defaultBranchRef{id target{oid}}}}", json!({"owner":owner,"name":name})).await?;
    let root = &data["repository"];
    if root["id"].as_str() != Some(repo.id.as_str()) {
        return Err(unavailable());
    }
    let branch = &root["defaultBranchRef"];
    let head = branch["target"]["oid"]
        .as_str()
        .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(unavailable)?
        .to_owned();
    let branch_id = branch["id"].as_str().ok_or_else(unavailable)?.to_owned();
    let files = github.graphql_value("query($id:ID!,$primary:String!,$fallback:String!){node(id:$id){... on Repository{primary:object(expression:$primary){... on Blob{text isBinary isTruncated}} fallback:object(expression:$fallback){... on Blob{text isBinary isTruncated}}}}}", json!({"id":repo.id,"primary":format!("{head}:{PRIMARY}"),"fallback":format!("{head}:{FALLBACK}")})).await?;
    let files = &files["node"];
    if !files.is_object() || files.get("primary").is_none() || files.get("fallback").is_none() {
        return Err(unavailable());
    }
    let (path, content) = select_blob(files)?;
    Ok(Snapshot {
        rules: TeamRules {
            content,
            template: TEMPLATE,
            repository: repo.full_name.clone(),
            repository_id: repo.id.clone(),
            head,
            can_edit: matches!(
                root["viewerPermission"].as_str(),
                Some("WRITE" | "MAINTAIN" | "ADMIN")
            ),
        },
        branch_id,
        path,
    })
}

#[tauri::command]
pub async fn load_team_rules(state: State<'_, AppServices>) -> CommandResult<TeamRules> {
    let _guard = state.authenticated_commands.read().await;
    let repo = selected(&state)?;
    let result = snapshot(state.github.as_deref().ok_or_else(unavailable)?, &repo).await?;
    if selected(&state)? != repo {
        return Err(conflict());
    }
    Ok(result.rules)
}

#[tauri::command]
pub async fn save_team_rules(
    state: State<'_, AppServices>,
    repository_id: String,
    head: String,
    content: String,
) -> CommandResult<()> {
    let _guard = state.authenticated_commands.read().await;
    valid_content(&content)?;
    let repo = selected(&state)?;
    if repo.id != repository_id {
        return Err(conflict());
    }
    let github = state.github.as_deref().ok_or_else(unavailable)?;
    commit_rules(github, &repo, &head, &content, || {
        if selected(&state)? != repo {
            return Err(conflict());
        }
        Ok(())
    })
    .await
}

async fn commit_rules(
    github: &GithubService,
    repo: &KnowledgeRepository,
    head: &str,
    content: &str,
    check_selection: impl FnOnce() -> CommandResult<()>,
) -> CommandResult<()> {
    let current = snapshot(github, repo).await.map_err(|err| {
        if matches!(
            err.code,
            ErrorCode::GithubUnavailable | ErrorCode::GithubNetworkError
        ) {
            err.with_detail("mutationOutcome", "not_sent")
        } else {
            err
        }
    })?;
    if !current.rules.can_edit {
        return Err(error(
            ErrorCode::GithubPermissionDenied,
            "저장소 쓰기 권한이 없어 저장하지 못했습니다.",
        ));
    }
    if current.rules.head != head {
        return Err(conflict());
    }
    check_selection()?;
    let request = uuid::Uuid::new_v4().to_string();
    let result = github.graphql_value(GithubService::WORKSPACE_COMMIT_MUTATION, json!({"input":{
        "branch":{"id":current.branch_id}, "expectedHeadOid":head,
        "fileChanges":{"additions":[{"path":current.path,"contents":STANDARD.encode(content)}]},
        "message":{"headline":"Update workspace AI rules"}, "clientMutationId":request
    }})).await.map_err(|e| {
        if e.details.get("mutationOutcome").is_some_and(|value|value=="rejected") { e }
        else { unknown_save() }
    })?;
    let commit = &result["createCommitOnBranch"];
    if commit["clientMutationId"].as_str() != Some(&request)
        || !commit["commit"]["oid"]
            .as_str()
            .is_some_and(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(unknown_save());
    }
    Ok(())
}

fn unknown_save() -> AppError {
    error(
        ErrorCode::GithubUnavailable,
        "저장 결과를 확인하지 못했습니다. 다시 저장하기 전에 최신 규칙을 확인하세요.",
    )
    .with_detail("mutationOutcome", "unknown")
}

#[tauri::command]
pub fn save_app_rules(
    app: tauri::AppHandle,
    expected: Option<String>,
    content: String,
) -> CommandResult<()> {
    use std::sync::Mutex;
    static SAVE_LOCK: Mutex<()> = Mutex::new(());
    let root = app.path().app_data_dir().map_err(|_| local_save_error())?;
    let _guard = SAVE_LOCK.lock().map_err(|_| local_save_error())?;
    save_local(&root.join("okhub/AGENTS.md"), expected.as_deref(), &content)
}

fn local_save_error() -> AppError {
    error(
        ErrorCode::LocalSettingsUnavailable,
        "앱 공통 규칙을 저장하지 못했습니다.",
    )
}

fn save_local(path: &std::path::Path, expected: Option<&str>, content: &str) -> CommandResult<()> {
    valid_content(content)?;
    let current = match std::fs::read_to_string(path) {
        Ok(content) => Some(content),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err(local_save_error()),
    };
    if current.as_deref() != expected {
        return Err(conflict());
    }
    use std::io::Write;
    let parent = path.parent().ok_or_else(local_save_error)?;
    if expected.is_none() {
        std::fs::create_dir_all(parent).map_err(|_| local_save_error())?;
    }
    let mut staged = tempfile::NamedTempFile::new_in(parent).map_err(|_| local_save_error())?;
    staged
        .write_all(content.as_bytes())
        .map_err(|_| local_save_error())?;
    if expected.is_none() {
        staged.persist_noclobber(path).map_err(|err| {
            if err.error.kind() == std::io::ErrorKind::AlreadyExists {
                conflict()
            } else {
                local_save_error()
            }
        })?;
    } else {
        staged.persist(path).map_err(|_| local_save_error())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::automation_test_support::{fixture, fixture_http};

    #[tokio::test]
    async fn save_distinguishes_an_unsent_commit_from_an_unknown_commit_outcome() {
        let repo = KnowledgeRepository {
            id: "R_docs".into(),
            full_name: "team/docs".into(),
        };
        let head = "a".repeat(40);
        let metadata = json!({"data":{"repository":{"id":repo.id,"viewerPermission":"WRITE","defaultBranchRef":{"id":"REF_main","target":{"oid":head}}}}});
        let rules = json!({"data":{"node":{"primary":null,"fallback":null}}});
        for (replies, expected, writes) in [
            (vec![("/graphql", 503, json!({}))], "not_sent", 0),
            (
                vec![
                    ("/graphql", 200, metadata),
                    ("/graphql", 200, rules),
                    ("/graphql", 503, json!({})),
                ],
                "unknown",
                1,
            ),
        ] {
            let (github, requests) = fixture_http(replies);
            let error = commit_rules(&github, &repo, &head, "draft", || Ok(()))
                .await
                .unwrap_err();
            assert_eq!(
                error.details.get("mutationOutcome").map(String::as_str),
                Some(expected)
            );
            let requests = requests.lock().unwrap();
            assert_eq!(
                requests
                    .iter()
                    .filter(|(_, body)| body.as_ref().is_some_and(
                        |body| body["query"] == GithubService::WORKSPACE_COMMIT_MUTATION
                    ))
                    .count(),
                writes
            );
        }
    }

    #[tokio::test]
    async fn read_only_or_changed_head_never_sends_a_commit() {
        let repo = KnowledgeRepository {
            id: "R_docs".into(),
            full_name: "team/docs".into(),
        };
        let sha = "a".repeat(40);
        for (permission, expected_head, expected_error) in [
            ("READ", sha.clone(), ErrorCode::GithubPermissionDenied),
            (
                "WRITE",
                "b".repeat(40),
                ErrorCode::WorkspaceChangedSincePreview,
            ),
        ] {
            let (github, requests) = fixture(vec![
                (
                    "/graphql",
                    json!({"data":{"repository":{"id":repo.id,"viewerPermission":permission,"defaultBranchRef":{"id":"REF_main","target":{"oid":sha}}}}}),
                ),
                (
                    "/graphql",
                    json!({"data":{"node":{"primary":null,"fallback":null}}}),
                ),
            ]);
            let err = commit_rules(&github, &repo, &expected_head, "draft", || Ok(()))
                .await
                .unwrap_err();
            assert_eq!(err.code, expected_error);
            let requests = requests.lock().unwrap();
            assert_eq!(requests.len(), 2);
            assert_eq!(
                requests[1].1.as_ref().unwrap()["variables"]["primary"],
                format!("{sha}:{PRIMARY}")
            );
        }
    }

    #[test]
    fn picks_existing_rule_location_and_rejects_unreadable_primary() {
        let fallback = json!({"primary":null,"fallback":{"isTruncated":false,"isBinary":false,"text":"team rules"}});
        assert_eq!(
            select_blob(&fallback).unwrap(),
            (FALLBACK, Some("team rules".into()))
        );
        let invalid = json!({"primary":{"isTruncated":true},"fallback":fallback["fallback"]});
        assert!(select_blob(&invalid).is_err());
        assert_eq!(
            select_blob(&json!({"primary":null,"fallback":null})).unwrap(),
            (PRIMARY, None)
        );
    }

    #[test]
    fn local_save_does_not_overwrite_a_changed_file() {
        let dir = tempfile::tempdir().unwrap();
        let rules = dir.path().join("AGENTS.md");
        std::fs::write(&rules, "original").unwrap();
        save_local(&rules, Some("original"), "new").unwrap();
        assert_eq!(
            save_local(&rules, Some("original"), "lost")
                .unwrap_err()
                .code,
            ErrorCode::WorkspaceChangedSincePreview
        );
        assert_eq!(std::fs::read_to_string(rules).unwrap(), "new");
    }

    #[test]
    fn first_local_save_creates_the_file_but_never_overwrites_a_newly_created_file() {
        let dir = tempfile::tempdir().unwrap();
        let rules = dir.path().join("okhub/AGENTS.md");
        assert!(!rules.exists());
        save_local(&rules, None, "first").unwrap();
        assert_eq!(std::fs::read_to_string(&rules).unwrap(), "first");
        assert_eq!(
            save_local(&rules, None, "second").unwrap_err().code,
            ErrorCode::WorkspaceChangedSincePreview
        );
        assert_eq!(std::fs::read_to_string(rules).unwrap(), "first");
    }
}

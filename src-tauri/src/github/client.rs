use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::json;
use url::Url;

use crate::auth::model::{AccessToken, GithubUserSummary};
use crate::auth::service::AuthService;
use crate::error::{AppError, ErrorCode, RecoveryAction};
use crate::github::model::{
    parse_depends_on, BoardAssignee, CreateProjectIssueInput, CreatePullRequestInput,
    CreatedIssueComment, CreatedProjectIssue, DocsPullRequestSummary, DraftPullRequest,
    DraftPullRequestRequest, GithubProjectFieldOption, GithubProjectItem, GithubProjectListItem,
    GithubProjectSchema, GithubProjectSingleSelectField, GithubProjectSummary,
    GithubRepositoryDetail, GithubRepositorySummary, GithubSubIssue, Page, PullRequestChangedFile,
    UpdateProjectItemInput, UpdatedIssue, UpdatedProjectItem,
};
use crate::project_board::model::{BoardStatus, ProjectOwnerScope};

pub const INITIALIZATION_DRAFT_PR_BODY: &str = "## Summary\n\n- Initialize this repository as an OkHub knowledge workspace\n\n## Why\n\n- Share OKF documents and workspace metadata through Git\n\n## Changes\n\n- Add `.okf/workspace.yml`\n- Add the initial document and template roots when missing\n\n## Test Plan\n\n- Validate `.okf/workspace.yml` in OkHub\n- Confirm the configured document root stays inside the repository\n\n## Review Notes\n\n- This change contains workspace metadata only";
/// 보드 조회에서 Issue당 함께 가져오는 서브이슈 수. 초과분은 `node(id)` 후속 조회로
/// 이어서 가져온다(`SUB_ISSUES_FOLLOW_UP_PAGES`·`SUB_ISSUES_FOLLOW_UP_BUDGET` 상한).
pub const SUB_ISSUES_FIRST: usize = 20;
/// 서브이슈 후속 조회의 페이지 크기.
const SUB_ISSUES_FOLLOW_UP_FIRST: usize = 100;
/// Issue 하나당 서브이슈 후속 조회 최대 페이지 수(첫 20개 + 최대 500개).
const SUB_ISSUES_FOLLOW_UP_PAGES: usize = 5;
/// 동기화 한 번에 쓰는 서브이슈 후속 조회 요청 총량. 초과분은 잘림으로 표시한다.
const SUB_ISSUES_FOLLOW_UP_BUDGET: usize = 50;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Deserialize)]
struct GithubRepositoryPageResponse {
    total_count: usize,
    repositories: Vec<GithubRepositoryResponse>,
}

impl GithubRepositoryPageResponse {
    fn into_page(self, next_cursor: Option<String>) -> Page<GithubRepositorySummary> {
        Page {
            items: self
                .repositories
                .into_iter()
                .map(GithubRepositoryResponse::into_summary)
                .collect(),
            next_cursor,
        }
    }
}

#[derive(Deserialize)]
struct GithubInstallationsPageResponse {
    total_count: usize,
    installations: Vec<GithubInstallationResponse>,
}

#[derive(Deserialize)]
struct GithubUserResponse {
    id: u64,
    login: String,
    avatar_url: String,
}

impl GithubUserResponse {
    fn into_public(self) -> GithubUserSummary {
        GithubUserSummary {
            id: self.id,
            login: self.login,
            avatar_url: self.avatar_url,
        }
    }
}

#[derive(Deserialize)]
struct GithubInstallationResponse {
    id: u64,
}

#[derive(Deserialize)]
struct GithubProjectStatesResponse {
    data: Option<GithubProjectStatesData>,
}

#[derive(Deserialize)]
struct GithubProjectStatesData {
    #[serde(default)]
    nodes: Vec<Option<GithubProjectState>>,
}

/// `ProjectV2`가 아닌 노드는 빈 객체로 오므로 모든 필드에 기본값을 둔다.
#[derive(Deserialize)]
struct GithubProjectState {
    #[serde(default)]
    id: String,
    #[serde(default)]
    closed: bool,
}

#[derive(Deserialize)]
struct GithubProjectLookupResponse {
    data: Option<GithubProjectLookupData>,
    errors: Option<Vec<GithubProjectLookupError>>,
}

#[derive(Deserialize)]
struct GithubProjectLookupData {
    organization: Option<GithubProjectOwnerResponse>,
    user: Option<GithubProjectOwnerResponse>,
}

#[derive(Deserialize)]
struct GithubProjectOwnerResponse {
    #[serde(rename = "projectV2")]
    project_v2: Option<GithubProjectV2Response>,
}

#[derive(Deserialize)]
struct GithubProjectsListResponse {
    data: Option<GithubProjectsListData>,
    errors: Option<Vec<GithubProjectLookupError>>,
}

#[derive(Deserialize)]
struct GithubProjectsListData {
    viewer: Option<GithubProjectsViewer>,
}

#[derive(Deserialize)]
struct GithubProjectsViewer {
    login: Option<String>,
    organizations: Option<GithubOrganizationConnection>,
    #[serde(rename = "projectsV2")]
    projects_v2: Option<GithubProjectV2Connection>,
}

#[derive(Deserialize)]
struct GithubOrganizationConnection {
    #[serde(rename = "pageInfo", default)]
    page_info: Option<GithubProjectPageInfo>,
    #[serde(default)]
    nodes: Vec<Option<GithubOrganizationNode>>,
}

#[derive(Deserialize)]
struct GithubOrganizationNode {
    login: Option<String>,
    #[serde(rename = "projectsV2")]
    projects_v2: Option<GithubProjectV2Connection>,
}

#[derive(Deserialize)]
struct GithubProjectV2Connection {
    #[serde(rename = "pageInfo", default)]
    page_info: Option<GithubProjectPageInfo>,
    #[serde(default)]
    nodes: Vec<Option<GithubProjectV2ListItem>>,
}

#[derive(Deserialize)]
struct GithubProjectV2ListItem {
    #[serde(default)]
    id: String,
    #[serde(default)]
    number: i64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    closed: bool,
}

#[derive(Deserialize)]
struct GithubProjectV2Response {
    id: String,
    title: String,
}

#[derive(Deserialize)]
struct GithubProjectItemsResponse {
    data: Option<GithubProjectItemsData>,
    errors: Option<Vec<GithubProjectLookupError>>,
}

#[derive(Deserialize)]
struct GithubProjectItemsData {
    organization: Option<GithubProjectItemsOwner>,
    user: Option<GithubProjectItemsOwner>,
}

#[derive(Deserialize)]
struct GithubProjectItemsOwner {
    #[serde(rename = "projectV2")]
    project_v2: Option<GithubProjectV2Items>,
}

#[derive(Deserialize)]
struct GithubProjectV2Items {
    items: Option<GithubProjectItemsConnection>,
}

#[derive(Deserialize)]
struct GithubProjectItemsConnection {
    #[serde(rename = "pageInfo", default)]
    page_info: Option<GithubProjectPageInfo>,
    #[serde(default)]
    nodes: Vec<Option<GithubProjectItemNode>>,
}

#[derive(Deserialize)]
struct GithubProjectPageInfo {
    #[serde(rename = "hasNextPage", default)]
    has_next_page: bool,
    #[serde(rename = "endCursor", default)]
    end_cursor: Option<String>,
}

#[derive(Deserialize)]
struct GithubProjectItemNode {
    #[serde(default)]
    id: Option<String>,
    content: Option<GithubProjectItemContent>,
    #[serde(rename = "fieldValues", default)]
    field_values: Option<GithubProjectFieldValues>,
}

#[derive(Deserialize)]
struct GithubContentRepository {
    #[serde(rename = "nameWithOwner", default)]
    name_with_owner: Option<String>,
}

#[derive(Deserialize)]
struct GithubProjectItemContent {
    #[serde(rename = "__typename")]
    kind: String,
    /// 서브이슈 후속 조회용 node ID. Issue에만 있다.
    #[serde(default)]
    id: Option<String>,
    number: Option<u64>,
    title: Option<String>,
    url: Option<String>,
    /// 본문의 `이전 단계: #N` 줄을 읽어 선행 이슈를 정한다.
    #[serde(default)]
    body: Option<String>,
    #[serde(rename = "createdAt", default)]
    created_at: Option<String>,
    #[serde(rename = "updatedAt", default)]
    updated_at: Option<String>,
    #[serde(default)]
    repository: Option<GithubContentRepository>,
    labels: Option<GithubProjectLabelConnection>,
    #[serde(default)]
    assignees: Option<GithubProjectAssigneeConnection>,
    #[serde(rename = "subIssues", default)]
    sub_issues: Option<GithubSubIssuesConnection>,
}

#[derive(Deserialize)]
struct GithubProjectAssigneeConnection {
    #[serde(default)]
    nodes: Vec<Option<GithubProjectAssigneeNode>>,
}

#[derive(Deserialize)]
struct GithubProjectAssigneeNode {
    #[serde(default)]
    login: Option<String>,
    #[serde(rename = "avatarUrl", default)]
    avatar_url: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
struct GithubSubIssuesResponse {
    data: Option<GithubSubIssuesData>,
    errors: Option<Vec<GithubProjectLookupError>>,
}

#[derive(Deserialize)]
struct GithubSubIssuesData {
    node: Option<GithubSubIssuesOwner>,
}

#[derive(Deserialize)]
struct GithubSubIssuesOwner {
    #[serde(rename = "subIssues", default)]
    sub_issues: Option<GithubSubIssuesConnection>,
}

#[derive(Deserialize)]
struct GithubSubIssuesConnection {
    #[serde(rename = "pageInfo", default)]
    page_info: Option<GithubProjectPageInfo>,
    /// 명시적 `null`도 허용한다. 바깥 content 파싱까지 깨지지 않게 한다.
    #[serde(default)]
    nodes: Option<Vec<Option<GithubSubIssueNode>>>,
}

#[derive(Deserialize)]
struct GithubSubIssueNode {
    number: Option<u64>,
    title: Option<String>,
    url: Option<String>,
}

#[derive(Deserialize)]
struct GithubProjectLabelConnection {
    #[serde(default)]
    nodes: Vec<Option<GithubProjectLabel>>,
}

#[derive(Deserialize)]
struct GithubProjectLabel {
    name: String,
}

#[derive(Deserialize)]
struct GithubProjectFieldValues {
    #[serde(default)]
    nodes: Vec<Option<GithubProjectFieldValue>>,
}

#[derive(Deserialize)]
struct GithubProjectFieldValue {
    #[serde(rename = "__typename")]
    kind: String,
    name: Option<String>,
    field: Option<GithubProjectFieldName>,
}

#[derive(Deserialize)]
struct GithubProjectFieldName {
    name: Option<String>,
}

#[derive(Deserialize)]
struct GithubProjectLookupError {
    #[serde(rename = "type", default)]
    kind: Option<String>,
    message: String,
}

#[derive(Deserialize, Default)]
struct GithubRepositoryPermissionsResponse {
    #[serde(default)]
    admin: Option<bool>,
    #[serde(default)]
    maintain: Option<bool>,
    #[serde(default)]
    push: Option<bool>,
}

#[derive(Deserialize)]
struct GithubRepositoryResponse {
    node_id: String,
    name: String,
    full_name: String,
    owner: GithubRepositoryOwnerResponse,
    default_branch: Option<String>,
    clone_url: String,
    #[serde(default)]
    permissions: Option<GithubRepositoryPermissionsResponse>,
}

impl GithubRepositoryResponse {
    fn into_summary(self) -> GithubRepositorySummary {
        let is_empty = self.default_branch.is_none();
        GithubRepositorySummary {
            id: self.node_id,
            owner: self.owner.login,
            name: self.name,
            full_name: self.full_name,
            default_branch: self.default_branch,
            is_empty,
        }
    }

    fn into_detail(self) -> GithubRepositoryDetail {
        let is_empty = self.default_branch.is_none();
        GithubRepositoryDetail {
            id: self.node_id,
            owner: self.owner.login,
            name: self.name,
            full_name: self.full_name,
            default_branch: self.default_branch,
            is_empty,
            https_url: self.clone_url,
        }
    }
}

#[derive(Deserialize)]
struct GithubRepositoryOwnerResponse {
    login: String,
}

#[derive(Deserialize)]
struct GithubRestUserResponse {
    login: String,
    #[serde(default)]
    node_id: Option<String>,
    #[serde(default)]
    avatar_url: Option<String>,
    #[serde(rename = "type", default)]
    user_type: Option<String>,
}

#[derive(Deserialize)]
struct GithubIssueAssigneesResponse {
    #[serde(default)]
    assignees: Vec<GithubRestAssigneeResponse>,
}

#[derive(Deserialize)]
struct GithubRestAssigneeResponse {
    login: String,
    #[serde(default)]
    avatar_url: Option<String>,
}

#[derive(Deserialize)]
struct GithubRestIssueResponse {
    number: u64,
    title: String,
    html_url: String,
    state: String,
}

#[derive(Deserialize)]
struct GithubRestCommentResponse {
    id: u64,
    html_url: String,
    #[serde(default)]
    body: String,
}

#[derive(Deserialize)]
struct GithubErrorResponse {
    message: String,
}

#[derive(Deserialize)]
struct DraftPullRequestResponse {
    number: u64,
    html_url: String,
    draft: bool,
}

impl DraftPullRequestResponse {
    fn into_public(self) -> DraftPullRequest {
        DraftPullRequest {
            number: self.number,
            html_url: self.html_url,
            is_draft: self.draft,
        }
    }
}

#[derive(Deserialize)]
struct GithubPullRequestRefResponse {
    #[serde(rename = "ref")]
    git_ref: String,
    sha: String,
}

#[derive(Deserialize)]
struct GithubPullRequestAuthorResponse {
    login: String,
}

fn parse_rfc3339_timestamp(raw: &str) -> Option<i64> {
    time::OffsetDateTime::parse(raw.trim(), &time::format_description::well_known::Rfc3339)
        .ok()
        .map(|dt| dt.unix_timestamp())
}

#[derive(Deserialize)]
struct GithubPullRequestResponse {
    number: u64,
    title: String,
    #[serde(default)]
    body: Option<String>,
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    mergeable: Option<bool>,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    merged_at: Option<String>,
    user: GithubPullRequestAuthorResponse,
    head: GithubPullRequestRefResponse,
    base: GithubPullRequestRefResponse,
}

impl GithubPullRequestResponse {
    fn into_public(self) -> DocsPullRequestSummary {
        DocsPullRequestSummary {
            number: self.number,
            title: self.title,
            body: self.body.unwrap_or_default(),
            html_url: self.html_url,
            author_login: self.user.login,
            head_ref: self.head.git_ref,
            head_sha: self.head.sha,
            base_ref: self.base.git_ref,
            base_sha: self.base.sha,
            is_draft: self.draft,
            mergeable: self.mergeable,
            updated_at: self.updated_at,
            merged_at: self.merged_at,
        }
    }
}

#[derive(Deserialize)]
struct GithubPullRequestFileResponse {
    filename: String,
    status: String,
    #[serde(default)]
    previous_filename: Option<String>,
}

impl GithubPullRequestFileResponse {
    fn into_public(self) -> PullRequestChangedFile {
        PullRequestChangedFile {
            filename: self.filename,
            status: self.status,
            previous_filename: self.previous_filename,
        }
    }
}

#[derive(Deserialize)]
struct GithubFileContentResponse {
    #[serde(default)]
    encoding: String,
    #[serde(default)]
    content: String,
}

#[derive(Deserialize)]
struct GithubMergeResponse {
    #[serde(default)]
    merged: bool,
    #[serde(default)]
    sha: Option<String>,
}

impl DraftPullRequestRequest {
    pub fn initialize_workspace(
        repository_full_name: impl Into<String>,
        head: impl Into<String>,
        base: impl Into<String>,
    ) -> Self {
        Self {
            repository_full_name: repository_full_name.into(),
            head: head.into(),
            base: base.into(),
            title: "Initialize OkHub workspace".into(),
            body: INITIALIZATION_DRAFT_PR_BODY.into(),
        }
    }

    fn payload(&self) -> serde_json::Value {
        json!({
            "head": self.head,
            "base": self.base,
            "title": "Initialize OkHub workspace",
            "body": INITIALIZATION_DRAFT_PR_BODY,
            "draft": true,
        })
    }
}

#[derive(Clone, Copy)]
enum HttpFailureContext {
    Installation,
    Repository,
}

type HeaderMap = BTreeMap<String, String>;

fn headers(values: &[(&str, &str)]) -> HeaderMap {
    values
        .iter()
        .map(|(key, value)| (key.to_ascii_lowercase(), (*value).to_owned()))
        .collect()
}

fn map_http_error(
    context: HttpFailureContext,
    status: u16,
    response_headers: &HeaderMap,
) -> AppError {
    if status == 401 {
        return AppError::new(
            ErrorCode::ReauthenticationRequired,
            "GitHub에 다시 로그인해 주세요.",
        )
        .with_recovery(RecoveryAction::RestartLogin);
    }
    if is_rate_limited(status, response_headers) {
        return github_unavailable_error();
    }
    if matches!(status, 403 | 404)
        && matches!(
            context,
            HttpFailureContext::Installation | HttpFailureContext::Repository
        )
    {
        return AppError::new(
            ErrorCode::GithubPermissionDenied,
            "GitHub App에서 이 저장소에 접근할 수 없습니다.",
        )
        .with_recovery(RecoveryAction::ReinstallGithubApp);
    }
    github_unavailable_error()
}

fn map_project_error(status: u16) -> AppError {
    if status == 401 {
        return AppError::new(
            ErrorCode::ReauthenticationRequired,
            "GitHub에 다시 로그인해 주세요.",
        )
        .with_recovery(RecoveryAction::RestartLogin);
    }
    if matches!(status, 403 | 404) {
        return project_permission_error();
    }
    github_unavailable_error()
}

// Keep read diagnostics specific to the automation boundary. In particular,
// GitHub can conceal an inaccessible private resource with HTTP 404.
fn automation_read_http_error(
    segments: &[&str],
    status: u16,
    response_headers: &HeaderMap,
) -> AppError {
    let resource = match segments {
        ["repos", _, _, "git", "trees", _] | ["repos", _, _, "commits", _] => "commit",
        ["repos", _, _, "contents", rest @ ..]
            if rest.last().is_some_and(|p| p.ends_with(".md")) =>
        {
            "document"
        }
        ["repos", _, _, "contents", ..] => "file",
        ["repos", _, _] => "repository",
        _ => "resource",
    };
    let (error, reason) = if status == 401 {
        (
            map_http_error(HttpFailureContext::Repository, status, response_headers),
            "authentication_required",
        )
    } else if is_rate_limited(status, response_headers) {
        (
            AppError::new(
                ErrorCode::GithubUnavailable,
                "GitHub API 요청 한도를 초과했습니다. 잠시 후 다시 시도해 주세요.",
            )
            .with_recovery(RecoveryAction::Retry),
            "rate_limited",
        )
    } else if status == 403 {
        (
            AppError::new(
                ErrorCode::GithubPermissionDenied,
                "GitHub에서 조회를 거부했습니다. 저장소·조직·토큰의 조회 권한을 확인해 주세요.",
            ),
            "permission_denied",
        )
    } else if status == 404 || (resource == "commit" && matches!(status, 409 | 422)) {
        let (code,message)=match resource {
            "commit" if status!=404=>(ErrorCode::CommitNotFound,"지정한 SHA가 조회 가능한 커밋·트리를 가리키지 않습니다. 커밋 SHA를 확인해 주세요."),
            "commit"=>(ErrorCode::CommitNotFound,"지정한 커밋을 찾을 수 없거나 해당 버전을 조회할 권한이 없습니다. 커밋 SHA와 저장소 조회 권한을 확인해 주세요."),
            "document"=>(ErrorCode::DocumentNotFound,"지정한 경로·버전의 문서를 찾을 수 없거나 문서 조회 권한이 없습니다."),
            _=>(ErrorCode::GithubResourceNotFound,"GitHub 리소스를 찾을 수 없거나 조회 권한이 없습니다. 대상과 접근 권한을 확인해 주세요."),
        };
        (
            AppError::new(code, message),
            if status == 404 {
                "not_found_or_inaccessible"
            } else {
                "invalid_commit_or_tree"
            },
        )
    } else if status >= 500 {
        (
            AppError::new(
                ErrorCode::GithubUnavailable,
                "GitHub 서버가 요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.",
            )
            .with_recovery(RecoveryAction::Retry),
            "server_error",
        )
    } else {
        (
            AppError::new(
                ErrorCode::GithubUnavailable,
                "GitHub가 조회 요청을 거부했습니다. 요청 조건을 확인해 주세요.",
            ),
            "http_error",
        )
    };
    error
        .with_detail("httpStatus", status.to_string())
        .with_detail("resourceType", resource)
        .with_detail("reason", reason)
}

fn map_project_lookup_errors(errors: &[GithubProjectLookupError]) -> AppError {
    let forbidden = errors.iter().any(|error| {
        error.kind.as_deref() == Some("FORBIDDEN")
            || error.message.contains("INSUFFICIENT_SCOPES")
            || error.message.contains("FORBIDDEN")
    });
    if forbidden {
        return project_permission_error();
    }
    let detail = errors
        .first()
        .map(|error| error.message.as_str())
        .unwrap_or("unknown GraphQL error");
    AppError::new(
        ErrorCode::GithubUnavailable,
        "GitHub 요청을 처리하지 못했습니다.",
    )
    .with_recovery(RecoveryAction::Retry)
    .with_detail("reason", detail.to_owned())
}

fn project_permission_error() -> AppError {
    AppError::new(
        ErrorCode::GithubPermissionDenied,
        "GitHub에서 프로젝트 정보를 읽을 권한이 없습니다.",
    )
    .with_recovery(RecoveryAction::ReinstallGithubApp)
}

/// 보드 동기화용 projectV2.items 조회문.
/// 서브이슈는 첫 `SUB_ISSUES_FIRST`개를 함께 조회하고, 초과분은
/// `sub_issues_query`로 이어서 가져온다.
fn project_items_query(root: &str) -> String {
    format!(
        "query($login:String!,$number:Int!,$after:String){{{root}(login:$login){{projectV2(number:$number){{items(first:100,after:$after){{pageInfo{{hasNextPage endCursor}}nodes{{id content{{__typename ... on Issue{{id number title url body createdAt updatedAt repository{{nameWithOwner}} labels(first:100){{nodes{{name}}}} assignees(first:20){{nodes{{login avatarUrl name}}}} subIssues(first:{SUB_ISSUES_FIRST}){{pageInfo{{hasNextPage endCursor}}nodes{{number title url}}}}}} ... on PullRequest{{number title url body repository{{nameWithOwner}} labels(first:100){{nodes{{name}}}}}}}}fieldValues(first:100){{nodes{{__typename ... on ProjectV2ItemFieldSingleSelectValue{{name field{{... on ProjectV2SingleSelectField{{name}}}}}}}}}}}}}}}}}}}}",
    )
}

/// 첫 페이지 이후 서브이슈를 이어서 가져오는 조회문.
fn sub_issues_query() -> String {
    format!(
        "query($id:ID!,$after:String!){{node(id:$id){{... on Issue{{subIssues(first:{SUB_ISSUES_FOLLOW_UP_FIRST},after:$after){{pageInfo{{hasNextPage endCursor}}nodes{{number title url}}}}}}}}}}",
    )
}

/// 서브이슈 노드를 모델로 옮긴다. null·필드 결손·빈 URL 원소는 `dropped`에 센다.
fn collect_sub_issues(
    nodes: Option<Vec<Option<GithubSubIssueNode>>>,
    out: &mut Vec<GithubSubIssue>,
    dropped: &mut u32,
) {
    for node in nodes.unwrap_or_default() {
        let Some(GithubSubIssueNode {
            number: Some(number),
            title: Some(title),
            url: Some(url),
        }) = node
        else {
            *dropped += 1;
            continue;
        };
        // 프론트 issueKey(url.trim())와 키 기준을 일치시킨다.
        let url = url.trim().to_owned();
        if url.is_empty() {
            *dropped += 1;
            continue;
        }
        out.push(GithubSubIssue { number, title, url });
    }
}

fn project_not_found_error() -> AppError {
    AppError::new(
        ErrorCode::GithubPermissionDenied,
        "해당 GitHub Project를 찾을 수 없습니다. URL의 번호를 확인하고, GitHub App에 Projects 읽기 권한이 있는지 확인해 주세요.",
    )
    .with_recovery(RecoveryAction::ReinstallGithubApp)
    .with_detail("reason", "project_not_found")
}

fn is_project_not_found_error(error: &AppError) -> bool {
    error.code == ErrorCode::GithubPermissionDenied
        && error
            .details
            .get("reason")
            .is_some_and(|reason| reason == "project_not_found")
}

fn flip_project_scope(scope: ProjectOwnerScope) -> ProjectOwnerScope {
    match scope {
        ProjectOwnerScope::Organization => ProjectOwnerScope::User,
        ProjectOwnerScope::User => ProjectOwnerScope::Organization,
    }
}

fn map_draft_pull_request_error(
    status: u16,
    response_headers: &HeaderMap,
    branch: &str,
) -> AppError {
    let error = if status == 401
        || matches!(status, 403 | 404)
        || is_rate_limited(status, response_headers)
    {
        map_http_error(HttpFailureContext::Repository, status, response_headers)
    } else {
        AppError::new(
            ErrorCode::DraftPullRequestFailed,
            "branch는 push되었지만 Draft PR을 만들지 못했습니다.",
        )
        .with_recovery(RecoveryAction::Retry)
    };
    error.with_detail("branch", branch)
}

fn is_rate_limited(status: u16, response_headers: &HeaderMap) -> bool {
    status == 429
        || (status == 403
            && (response_headers
                .get("x-ratelimit-remaining")
                .is_some_and(|remaining| remaining == "0")
                || response_headers.contains_key("retry-after")))
}

fn github_unavailable_error() -> AppError {
    AppError::new(ErrorCode::GithubUnavailable, "GitHub에 연결할 수 없습니다.")
        .with_recovery(RecoveryAction::Retry)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RepositoryCursor {
    installation_id: u64,
    page: u32,
}

impl RepositoryCursor {
    fn parse(value: &str) -> Result<Self, AppError> {
        let parts = value.split(':').collect::<Vec<_>>();
        if parts.len() != 4 || parts[0] != "installation" || parts[2] != "page" {
            return Err(invalid_cursor_error());
        }
        let installation_id = parts[1].parse().map_err(|_| invalid_cursor_error())?;
        let page = parts[3].parse().map_err(|_| invalid_cursor_error())?;
        if page == 0 {
            return Err(invalid_cursor_error());
        }
        Ok(Self {
            installation_id,
            page,
        })
    }

    fn encode(self) -> String {
        format!("installation:{}:page:{}", self.installation_id, self.page)
    }
}

fn invalid_cursor_error() -> AppError {
    AppError::new(
        ErrorCode::GithubUnavailable,
        "저장소 목록 cursor가 올바르지 않습니다.",
    )
    .with_recovery(RecoveryAction::Retry)
}

#[async_trait]
#[allow(
    clippy::double_must_use,
    reason = "async_trait adds must_use to its boxed Future return type"
)]
trait AccessTokenProvider: Send + Sync {
    async fn valid_access_token(&self) -> Result<AccessToken, AppError>;
}

#[async_trait]
impl AccessTokenProvider for AuthService {
    async fn valid_access_token(&self) -> Result<AccessToken, AppError> {
        AuthService::valid_access_token(self).await
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HttpMethod {
    Get,
    Post,
    Put,
    Patch,
}

struct HttpRequest {
    method: HttpMethod,
    url: String,
    headers: HeaderMap,
    access_token: AccessToken,
    body: Option<serde_json::Value>,
}

impl HttpRequest {
    #[cfg(test)]
    fn method(&self) -> HttpMethod {
        self.method
    }

    #[cfg(test)]
    fn url(&self) -> &str {
        &self.url
    }

    #[cfg(test)]
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .get(&name.to_ascii_lowercase())
            .map(String::as_str)
    }

    #[cfg(test)]
    fn bearer_token(&self) -> &str {
        self.access_token.expose_secret()
    }

    #[cfg(test)]
    fn body(&self) -> Option<&serde_json::Value> {
        self.body.as_ref()
    }
}

struct HttpResponse {
    status: u16,
    headers: HeaderMap,
    body: Vec<u8>,
}

impl HttpResponse {
    fn new(status: u16, headers: HeaderMap, body: Vec<u8>) -> Self {
        Self {
            status,
            headers,
            body,
        }
    }
}

struct TransportError;

impl TransportError {
    #[cfg(test)]
    fn unavailable() -> Self {
        Self
    }
}

#[async_trait]
#[allow(
    clippy::double_must_use,
    reason = "async_trait adds must_use to its boxed Future return type"
)]
trait HttpTransport: Send + Sync {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse, TransportError>;
}

struct ReqwestHttpTransport {
    client: reqwest::Client,
}

impl ReqwestHttpTransport {
    fn new() -> Self {
        Self {
            client: reqwest::Client::builder()
                .connect_timeout(CONNECT_TIMEOUT)
                .timeout(TOTAL_TIMEOUT)
                .build()
                .expect("static GitHub HTTP client configuration must be valid"),
        }
    }
}

impl Default for ReqwestHttpTransport {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl HttpTransport for ReqwestHttpTransport {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
        let method = match request.method {
            HttpMethod::Get => reqwest::Method::GET,
            HttpMethod::Post => reqwest::Method::POST,
            HttpMethod::Put => reqwest::Method::PUT,
            HttpMethod::Patch => reqwest::Method::PATCH,
        };
        let mut builder = self
            .client
            .request(method, &request.url)
            .bearer_auth(request.access_token.expose_secret());
        for (name, value) in request.headers {
            builder = builder.header(name, value);
        }
        if let Some(body) = request.body {
            builder = builder.json(&body);
        }
        let response = builder.send().await.map_err(|_| TransportError)?;
        let status = response.status().as_u16();
        let mut response_headers = HeaderMap::new();
        for name in ["x-ratelimit-remaining", "retry-after"] {
            if let Some(value) = response
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
            {
                response_headers.insert(name.to_owned(), value.to_owned());
            }
        }
        let body = response.bytes().await.map_err(|_| TransportError)?.to_vec();
        Ok(HttpResponse::new(status, response_headers, body))
    }
}

#[derive(Clone)]
pub struct GithubHttpClient {
    auth: Arc<dyn AccessTokenProvider>,
    transport: Arc<dyn HttpTransport>,
    api_base_url: Url,
}

pub type GithubService = GithubHttpClient;

impl GithubHttpClient {
    pub(crate) fn production(auth: Arc<AuthService>) -> Result<Self, AppError> {
        Self::from_parts(
            auth,
            Arc::new(ReqwestHttpTransport::new()),
            "https://api.github.com/",
        )
    }

    #[cfg(test)]
    fn with_base_url(
        auth: impl AccessTokenProvider + 'static,
        transport: impl HttpTransport + 'static,
        api_base_url: &str,
    ) -> Result<Self, AppError> {
        Self::from_parts(Arc::new(auth), Arc::new(transport), api_base_url)
    }

    fn from_parts(
        auth: Arc<dyn AccessTokenProvider>,
        transport: Arc<dyn HttpTransport>,
        api_base_url: &str,
    ) -> Result<Self, AppError> {
        let api_base_url = Url::parse(api_base_url).map_err(|_| github_unavailable_error())?;
        if !api_base_url.path().ends_with('/') {
            return Err(github_unavailable_error());
        }
        Ok(Self {
            auth,
            transport,
            api_base_url,
        })
    }

    pub async fn current_user(&self) -> Result<GithubUserSummary, AppError> {
        let response: GithubUserResponse = self
            .get_json(&["user"], &[], HttpFailureContext::Repository)
            .await?;
        Ok(response.into_public())
    }

    pub async fn list_repositories(
        &self,
        cursor: Option<&str>,
    ) -> Result<Page<GithubRepositorySummary>, AppError> {
        let installations = self.list_installations().await?;
        let cursor = match cursor {
            Some(cursor) => RepositoryCursor::parse(cursor)?,
            None => match installations.first() {
                Some(installation_id) => RepositoryCursor {
                    installation_id: *installation_id,
                    page: 1,
                },
                None => {
                    return Ok(Page {
                        items: Vec::new(),
                        next_cursor: None,
                    })
                }
            },
        };
        let installation_index = installations
            .iter()
            .position(|id| *id == cursor.installation_id)
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::GithubPermissionDenied,
                    "GitHub App의 저장소 접근 권한이 변경되었습니다.",
                )
                .with_recovery(RecoveryAction::ReinstallGithubApp)
            })?;
        let response: GithubRepositoryPageResponse = self
            .get_json(
                &[
                    "user",
                    "installations",
                    &cursor.installation_id.to_string(),
                    "repositories",
                ],
                &[
                    ("per_page", "100".to_owned()),
                    ("page", cursor.page.to_string()),
                ],
                HttpFailureContext::Installation,
            )
            .await?;
        let next_cursor = if u128::from(cursor.page) * 100 < response.total_count as u128 {
            let next_page = cursor.page.checked_add(1).ok_or_else(|| {
                AppError::new(
                    ErrorCode::GithubUnavailable,
                    "저장소 목록 cursor의 다음 페이지를 계산할 수 없습니다.",
                )
                .with_recovery(RecoveryAction::Retry)
            })?;
            Some(
                RepositoryCursor {
                    installation_id: cursor.installation_id,
                    page: next_page,
                }
                .encode(),
            )
        } else {
            installations
                .get(installation_index + 1)
                .map(|installation_id| RepositoryCursor {
                    installation_id: *installation_id,
                    page: 1,
                })
                .map(RepositoryCursor::encode)
        };
        Ok(response.into_page(next_cursor))
    }

    pub async fn repository_detail(
        &self,
        expected_repository_id: &str,
        repository_full_name: &str,
    ) -> Result<GithubRepositoryDetail, AppError> {
        let (owner, name) = split_repository_full_name(repository_full_name)?;
        let response: GithubRepositoryResponse = self
            .get_json(&["repos", owner, name], &[], HttpFailureContext::Repository)
            .await?;
        let mut detail =
            ensure_repository_identity(response.into_detail(), expected_repository_id)?;
        if detail.default_branch.is_some() {
            detail.is_empty = self.repository_is_empty(owner, name).await?;
        }
        Ok(detail)
    }

    pub async fn resolve_remote_repository(
        &self,
        remote_url: &str,
        expected_repository_id: &str,
    ) -> Result<GithubRepositoryDetail, AppError> {
        let (owner, name) = parse_github_remote(remote_url)?;
        let response: GithubRepositoryResponse = self
            .get_json(
                &["repos", &owner, &name],
                &[],
                HttpFailureContext::Repository,
            )
            .await?;
        ensure_repository_identity(response.into_detail(), expected_repository_id)
    }

    pub async fn viewer_can_push_repository(&self, full_name: &str) -> Result<bool, AppError> {
        self.automation_repository_write_identity(full_name)
            .await
            .map(|(_, allowed)| allowed)
    }

    pub(crate) async fn automation_repository_write_identity(
        &self,
        full_name: &str,
    ) -> Result<(String, bool), AppError> {
        let (owner, name) = split_repository_full_name(full_name)?;
        let response: GithubRepositoryResponse = self
            .get_json(&["repos", owner, name], &[], HttpFailureContext::Repository)
            .await?;
        let id = response.node_id;
        if let Some(permissions) = response.permissions {
            return Ok((
                id,
                permissions.admin.unwrap_or(false)
                    || permissions.maintain.unwrap_or(false)
                    || permissions.push.unwrap_or(false),
            ));
        }

        let query =
            "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){viewerPermission}}";
        let data = self
            .graphql_value(query, json!({ "owner": owner, "name": name }))
            .await?;
        let permission = data
            .get("repository")
            .and_then(|repo| repo.get("viewerPermission"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        Ok((id, matches!(permission, "ADMIN" | "MAINTAIN" | "WRITE")))
    }

    pub async fn list_assignable_team_members(
        &self,
        repository_full_names: &[String],
        org_login: Option<&str>,
    ) -> Result<Vec<BoardAssignee>, AppError> {
        const PER_PAGE: usize = 100;
        const MAX_PAGES: u32 = 10;

        #[derive(Clone)]
        struct RawMember {
            login: String,
            node_id: Option<String>,
            avatar_url: Option<String>,
            name: Option<String>,
        }

        fn trim_non_empty(value: Option<String>) -> Option<String> {
            value
                .map(|raw| raw.trim().to_owned())
                .filter(|trimmed| !trimmed.is_empty())
        }

        fn record_users(
            users: Vec<GithubRestUserResponse>,
            members: &mut Vec<RawMember>,
            by_login: &mut HashMap<String, usize>,
        ) {
            for user in users {
                let login = user.login.trim().to_owned();
                if login.is_empty()
                    || user
                        .user_type
                        .as_deref()
                        .is_some_and(|kind| kind.eq_ignore_ascii_case("Bot"))
                    || login.to_ascii_lowercase().ends_with("[bot]")
                {
                    continue;
                }
                let node_id = trim_non_empty(user.node_id);
                let avatar_url = trim_non_empty(user.avatar_url);
                let key = login.to_ascii_lowercase();
                if let Some(&existing_index) = by_login.get(&key) {
                    if members[existing_index].node_id.is_none() {
                        members[existing_index].node_id = node_id;
                    }
                    if members[existing_index].avatar_url.is_none() {
                        members[existing_index].avatar_url = avatar_url;
                    }
                } else {
                    by_login.insert(key, members.len());
                    members.push(RawMember {
                        login,
                        node_id,
                        avatar_url,
                        name: None,
                    });
                }
            }
        }

        let mut seen_repos = HashSet::new();
        let mut unique_repos = Vec::new();
        for repo in repository_full_names {
            let trimmed = repo.trim();
            if trimmed.is_empty() {
                continue;
            }
            if seen_repos.insert(trimmed.to_ascii_lowercase()) {
                unique_repos.push(trimmed.to_owned());
            }
        }

        let mut raw_members: Vec<RawMember> = Vec::new();
        let mut by_login: HashMap<String, usize> = HashMap::new();

        for (index, repo_full_name) in unique_repos.iter().enumerate() {
            let (owner, name) = match split_repository_full_name(repo_full_name) {
                Ok(parts) => parts,
                Err(error) => {
                    if index == 0 {
                        return Err(error);
                    }
                    continue;
                }
            };
            for page in 1..=MAX_PAGES {
                let result: Result<Vec<GithubRestUserResponse>, AppError> = self
                    .get_json(
                        &["repos", owner, name, "assignees"],
                        &[
                            ("per_page", PER_PAGE.to_string()),
                            ("page", page.to_string()),
                        ],
                        HttpFailureContext::Repository,
                    )
                    .await;
                let users = match result {
                    Ok(items) => items,
                    Err(error) => {
                        if index == 0 {
                            return Err(error);
                        }
                        break;
                    }
                };
                let count = users.len();
                record_users(users, &mut raw_members, &mut by_login);
                if count < PER_PAGE {
                    break;
                }
            }
        }

        if let Some(org) = org_login.map(str::trim).filter(|s| !s.is_empty()) {
            for page in 1..=MAX_PAGES {
                let result: Result<Vec<GithubRestUserResponse>, AppError> = self
                    .get_json(
                        &["orgs", org, "members"],
                        &[
                            ("per_page", PER_PAGE.to_string()),
                            ("page", page.to_string()),
                        ],
                        HttpFailureContext::Repository,
                    )
                    .await;
                let Ok(users) = result else {
                    break;
                };
                let count = users.len();
                record_users(users, &mut raw_members, &mut by_login);
                if count < PER_PAGE {
                    break;
                }
            }
        }

        let mut seen_node_ids = HashSet::new();
        let mut node_ids = Vec::new();
        for member in &raw_members {
            if let Some(id) = member.node_id.as_deref() {
                if seen_node_ids.insert(id.to_owned()) {
                    node_ids.push(id.to_owned());
                }
            }
        }

        const ENRICH_QUERY: &str =
            "query($ids:[ID!]!){nodes(ids:$ids){... on User{login name avatarUrl}}}";
        for chunk in node_ids.chunks(50) {
            if let Ok(data) = self
                .graphql_value(ENRICH_QUERY, json!({ "ids": chunk }))
                .await
            {
                if let Some(nodes) = data.get("nodes").and_then(serde_json::Value::as_array) {
                    for node in nodes {
                        let Some(login) = node
                            .get("login")
                            .and_then(serde_json::Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        else {
                            continue;
                        };
                        let Some(&member_index) = by_login.get(&login.to_ascii_lowercase()) else {
                            continue;
                        };
                        if let Some(name) = node
                            .get("name")
                            .and_then(serde_json::Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            raw_members[member_index].name = Some(name.to_owned());
                        }
                        if let Some(avatar_url) = node
                            .get("avatarUrl")
                            .and_then(serde_json::Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            raw_members[member_index].avatar_url = Some(avatar_url.to_owned());
                        }
                    }
                }
            }
        }

        let mut assignees: Vec<BoardAssignee> = raw_members
            .into_iter()
            .map(|member| BoardAssignee {
                login: member.login,
                avatar_url: member.avatar_url,
                name: member.name,
            })
            .collect();
        assignees.sort_by(|a, b| {
            let a_display = a.name.as_deref().unwrap_or(&a.login).to_lowercase();
            let b_display = b.name.as_deref().unwrap_or(&b.login).to_lowercase();
            a_display
                .cmp(&b_display)
                .then_with(|| a.login.to_lowercase().cmp(&b.login.to_lowercase()))
                .then_with(|| a.login.cmp(&b.login))
        });
        Ok(assignees)
    }

    pub async fn add_issue_assignees(
        &self,
        repository_full_name: &str,
        issue_number: u64,
        logins: &[String],
    ) -> Result<Vec<BoardAssignee>, AppError> {
        let (owner, name) = split_repository_full_name(repository_full_name)?;
        let mut seen_logins = HashSet::new();
        let cleaned_logins: Vec<String> = logins
            .iter()
            .map(|login| login.trim().trim_start_matches('@').to_owned())
            .filter(|login| !login.is_empty() && seen_logins.insert(login.to_ascii_lowercase()))
            .collect();
        if cleaned_logins.is_empty() {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                "배정할 담당자가 없습니다.",
            ));
        }
        let issue_number_str = issue_number.to_string();
        let response = self
            .send(
                HttpMethod::Post,
                &[
                    "repos",
                    owner,
                    name,
                    "issues",
                    &issue_number_str,
                    "assignees",
                ],
                &[],
                Some(json!({ "assignees": cleaned_logins })),
            )
            .await?;
        parse_issue_assignees_response(response)
    }

    /// 이슈 담당자를 지정한 목록으로 교체한다. 빈 slice를 주면 기존 담당자를 모두 해제한다.
    pub async fn set_issue_assignees(
        &self,
        repository_full_name: &str,
        issue_number: u64,
        logins: &[String],
    ) -> Result<Vec<BoardAssignee>, AppError> {
        if issue_number == 0 {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                "이슈 번호는 1 이상이어야 합니다.",
            ));
        }
        let (owner, name) = split_repository_full_name(repository_full_name)?;
        let mut seen_logins = HashSet::new();
        let cleaned_logins: Vec<String> = logins
            .iter()
            .map(|login| login.trim().trim_start_matches('@').to_owned())
            .filter(|login| !login.is_empty() && seen_logins.insert(login.to_ascii_lowercase()))
            .collect();
        let issue_number_str = issue_number.to_string();
        let response = self
            .send(
                HttpMethod::Patch,
                &["repos", owner, name, "issues", &issue_number_str],
                &[],
                Some(json!({ "assignees": cleaned_logins })),
            )
            .await?;
        parse_issue_assignees_response(response)
    }

    pub async fn update_issue(
        &self,
        repository_full_name: &str,
        issue_number: u64,
        title: Option<&str>,
        body: Option<&str>,
        state: Option<&str>,
    ) -> Result<UpdatedIssue, AppError> {
        if issue_number == 0 {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                "이슈 번호는 1 이상이어야 합니다.",
            ));
        }
        let (owner, name) = split_repository_full_name(repository_full_name)?;
        let mut payload = serde_json::Map::new();
        if let Some(next_title) = title.map(str::trim).filter(|s| !s.is_empty()) {
            payload.insert("title".to_owned(), json!(next_title));
        }
        if let Some(next_body) = body.map(str::trim).filter(|s| !s.is_empty()) {
            payload.insert("body".to_owned(), json!(next_body));
        }
        if let Some(next_state) = state.map(str::trim).filter(|s| !s.is_empty()) {
            let normalized = next_state.to_ascii_lowercase();
            if !matches!(normalized.as_str(), "open" | "closed") {
                return Err(AppError::new(
                    ErrorCode::WorkspaceInvalid,
                    "이슈 상태(state)는 `open` 또는 `closed`여야 합니다.",
                ));
            }
            payload.insert("state".to_owned(), json!(normalized));
        }
        if payload.is_empty() {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                "수정할 제목, 본문, 또는 상태 중 하나 이상을 입력해 주세요.",
            ));
        }

        let number_str = issue_number.to_string();
        let response = self
            .send(
                HttpMethod::Patch,
                &["repos", owner, name, "issues", &number_str],
                &[],
                Some(serde_json::Value::Object(payload)),
            )
            .await?;
        if !(200..300).contains(&response.status) {
            return Err(map_http_error(
                HttpFailureContext::Repository,
                response.status,
                &response.headers,
            ));
        }
        let parsed: GithubRestIssueResponse =
            deserialize_response(response).map_err(|_| github_unavailable_error())?;
        Ok(UpdatedIssue {
            number: parsed.number,
            title: parsed.title,
            url: parsed.html_url,
            state: parsed.state,
        })
    }

    pub async fn create_issue_comment(
        &self,
        repository_full_name: &str,
        issue_number: u64,
        body: &str,
    ) -> Result<CreatedIssueComment, AppError> {
        if issue_number == 0 {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                "이슈 번호는 1 이상이어야 합니다.",
            ));
        }
        let trimmed = body.trim();
        if trimmed.is_empty() {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                "코멘트 본문을 입력해 주세요.",
            ));
        }
        let (owner, name) = split_repository_full_name(repository_full_name)?;
        let number_str = issue_number.to_string();
        let response = self
            .send(
                HttpMethod::Post,
                &["repos", owner, name, "issues", &number_str, "comments"],
                &[],
                Some(json!({ "body": trimmed })),
            )
            .await?;
        if !(200..300).contains(&response.status) {
            return Err(map_http_error(
                HttpFailureContext::Repository,
                response.status,
                &response.headers,
            ));
        }
        let parsed: GithubRestCommentResponse =
            deserialize_response(response).map_err(|_| github_unavailable_error())?;
        Ok(CreatedIssueComment {
            id: parsed.id,
            url: parsed.html_url,
            body: parsed.body,
        })
    }

    pub async fn resolve_project(
        &self,
        owner_scope: ProjectOwnerScope,
        owner: &str,
        number: u64,
    ) -> Result<GithubProjectSummary, AppError> {
        let root = match owner_scope {
            ProjectOwnerScope::Organization => "organization",
            ProjectOwnerScope::User => "user",
        };
        let query = format!(
            "query($login:String!,$number:Int!){{{root}(login:$login){{projectV2(number:$number){{id title}}}}}}"
        );
        let response = self
            .graphql_response(&query, json!({ "login": owner, "number": number }))
            .await?;
        let body: GithubProjectLookupResponse =
            deserialize_response(response).map_err(|_| github_unavailable_error())?;
        if let Some(errors) = body.errors.filter(|errors| !errors.is_empty()) {
            return Err(map_project_lookup_errors(&errors));
        }
        let project = match owner_scope {
            ProjectOwnerScope::Organization => body.data.and_then(|data| data.organization),
            ProjectOwnerScope::User => body.data.and_then(|data| data.user),
        }
        .and_then(|owner| owner.project_v2)
        .ok_or_else(project_not_found_error)?;
        Ok(GithubProjectSummary {
            id: project.id,
            owner: owner.to_owned(),
            number,
            title: project.title,
        })
    }

    /// 프로젝트 보드 동기화용으로 Issue/PR 목록을 가져온다.
    /// `Status` 단일 선택 필드 값과 `layer:*` 라벨을 함께 반환한다.
    /// 서브이슈는 첫 `SUB_ISSUES_FIRST`개 이후를 후속 조회로 이어 받고,
    /// 후속 조회 상한에 걸리면 잘림으로 표시한다.
    /// 두 번째 값은 페이지 상한(5페이지)에 걸려 잘렸는지, 세 번째 값은
    /// 내용이 없어 버린 항목 수다.
    pub async fn list_project_items(
        &self,
        owner_scope: ProjectOwnerScope,
        owner: &str,
        number: u64,
    ) -> Result<(Vec<GithubProjectItem>, bool, u32), AppError> {
        let root = match owner_scope {
            ProjectOwnerScope::Organization => "organization",
            ProjectOwnerScope::User => "user",
        };
        let mut items = Vec::new();
        let mut dropped = 0u32;
        let mut sub_truncated = false;
        let mut follow_up_budget = SUB_ISSUES_FOLLOW_UP_BUDGET;
        let mut after: Option<String> = None;
        let query = project_items_query(root);
        for _ in 0..5 {
            let mut variables = serde_json::Map::new();
            variables.insert("login".to_owned(), serde_json::Value::from(owner));
            variables.insert("number".to_owned(), serde_json::Value::from(number));
            if let Some(cursor) = after.as_deref() {
                // `after: null`을 명시하면 GitHub이 커서 오류로 전체 요청을
                // 거부하므로, 첫 페이지는 키 자체를 빼고 보낸다.
                variables.insert("after".to_owned(), serde_json::Value::from(cursor));
            }
            let response = self
                .send(
                    HttpMethod::Post,
                    &["graphql"],
                    &[],
                    Some(serde_json::json!({
                        "query": query,
                        "variables": variables,
                    })),
                )
                .await?;
            if !(200..300).contains(&response.status) {
                return Err(map_project_error(response.status));
            }
            let body: GithubProjectItemsResponse =
                deserialize_response(response).map_err(|_| github_unavailable_error())?;
            if let Some(errors) = body.errors.filter(|errors| !errors.is_empty()) {
                return Err(map_project_lookup_errors(&errors));
            }
            let connection = match owner_scope {
                ProjectOwnerScope::Organization => body.data.and_then(|data| data.organization),
                ProjectOwnerScope::User => body.data.and_then(|data| data.user),
            }
            .and_then(|owner| owner.project_v2)
            .and_then(|project| project.items)
            .ok_or_else(project_not_found_error)?;
            for node in connection.nodes.into_iter().flatten() {
                let Some(content) = node.content else {
                    dropped += 1;
                    continue;
                };
                if content.kind != "Issue" && content.kind != "PullRequest" {
                    dropped += 1;
                    continue;
                }
                let (Some(number), Some(title), Some(url)) =
                    (content.number, content.title, content.url)
                else {
                    dropped += 1;
                    continue;
                };
                // 프론트 issueKey(url.trim())와 키 기준을 일치시킨다.
                // 앞뒤 공백 오염 시 순환 검사가 어긋나지 않게 경계에서 정규화한다.
                // trim 후 빈 문자열은 유효 항목이 아니므로 누락으로 센다.
                let url = url.trim().to_owned();
                if url.is_empty() {
                    dropped += 1;
                    continue;
                }
                let labels = content
                    .labels
                    .map(|connection| {
                        connection
                            .nodes
                            .into_iter()
                            .flatten()
                            .map(|label| label.name)
                            .collect()
                    })
                    .unwrap_or_default();
                let single_selects = node
                    .field_values
                    .map(|fields| fields.nodes)
                    .unwrap_or_default()
                    .into_iter()
                    .flatten()
                    .filter(|value| value.kind == "ProjectV2ItemFieldSingleSelectValue")
                    .filter_map(|value| value.field.and_then(|field| field.name.zip(value.name)))
                    .collect::<Vec<_>>();
                let status = single_selects
                    .iter()
                    .find(|(field, _)| field == "Status")
                    .map(|(_, name)| name.clone());
                let area = single_selects
                    .iter()
                    .find(|(field, _)| field == "영역")
                    .map(|(_, name)| name.clone());
                let kind = single_selects
                    .iter()
                    .find(|(field, _)| field == "타입")
                    .map(|(_, name)| name.clone());
                let priority = single_selects
                    .iter()
                    .find(|(field, _)| {
                        field.eq_ignore_ascii_case("Priority")
                            || field == "우선순위"
                            || field == "중요도"
                    })
                    .map(|(_, name)| name.clone());
                let mut sub_issues = Vec::new();
                if let Some(connection) = content.sub_issues {
                    collect_sub_issues(connection.nodes, &mut sub_issues, &mut dropped);
                    let next = connection
                        .page_info
                        .filter(|page| page.has_next_page)
                        .map(|page| page.end_cursor);
                    if let Some(cursor) = next {
                        let complete = match (content.id.as_deref(), cursor) {
                            (Some(id), Some(cursor)) => {
                                self.fetch_remaining_sub_issues(
                                    id,
                                    cursor,
                                    &mut follow_up_budget,
                                    &mut sub_issues,
                                    &mut dropped,
                                )
                                .await?
                            }
                            // 이어 받을 근거(node ID·커서)가 없으면 잘림으로 표시한다.
                            _ => false,
                        };
                        if !complete {
                            sub_truncated = true;
                        }
                    }
                }
                let depends_on = parse_depends_on(content.body.as_deref());
                let linked_doc_paths = content
                    .body
                    .as_deref()
                    .map(crate::automation::context_pack::extract_referenced_doc_paths)
                    .unwrap_or_default();
                let repository_full_name = content
                    .repository
                    .and_then(|repo| repo.name_with_owner)
                    .filter(|name| !name.trim().is_empty());
                let assignees: Vec<BoardAssignee> = content
                    .assignees
                    .map(|conn| {
                        conn.nodes
                            .into_iter()
                            .flatten()
                            .filter_map(|node| {
                                let login = node.login?.trim().to_owned();
                                if login.is_empty() {
                                    return None;
                                }
                                Some(BoardAssignee {
                                    login,
                                    avatar_url: node
                                        .avatar_url
                                        .map(|u| u.trim().to_owned())
                                        .filter(|u| !u.is_empty()),
                                    name: node
                                        .name
                                        .map(|n| n.trim().to_owned())
                                        .filter(|n| !n.is_empty()),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let created_at = content
                    .created_at
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty());
                let updated_at = content
                    .updated_at
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty());
                items.push(GithubProjectItem {
                    item_id: node.id.filter(|id| !id.trim().is_empty()),
                    content_id: content.id.filter(|id| !id.trim().is_empty()),
                    number,
                    title,
                    url,
                    body: content.body,
                    repository_full_name,
                    labels,
                    status,
                    area,
                    kind,
                    priority,
                    depends_on,
                    linked_doc_paths,
                    sub_issues,
                    assignees,
                    created_at,
                    updated_at,
                });
            }
            // 5페이지·500개를 넘기면 나머지는 버린다. 잘림·누락 수는 호출자가 노출한다.
            // 서브이슈 잘림(subIssues hasNextPage)도 보드 잘림으로 합친다.
            match connection.page_info {
                Some(page) if page.has_next_page => match page.end_cursor {
                    Some(cursor) => after = Some(cursor),
                    None => return Ok((items, true, dropped)),
                },
                _ => return Ok((items, sub_truncated, dropped)),
            }
        }
        Ok((items, true, dropped))
    }

    /// 첫 페이지 이후 서브이슈를 `out`에 이어 붙인다. 끝까지 받았으면 `true`,
    /// 페이지·요청 예산에 걸려 남은 것이 있으면 `false`를 돌려준다.
    async fn fetch_remaining_sub_issues(
        &self,
        issue_id: &str,
        mut cursor: String,
        budget: &mut usize,
        out: &mut Vec<GithubSubIssue>,
        dropped: &mut u32,
    ) -> Result<bool, AppError> {
        let query = sub_issues_query();
        for _ in 0..SUB_ISSUES_FOLLOW_UP_PAGES {
            if *budget == 0 {
                return Ok(false);
            }
            *budget -= 1;
            let response = self
                .send(
                    HttpMethod::Post,
                    &["graphql"],
                    &[],
                    Some(serde_json::json!({
                        "query": query,
                        "variables": { "id": issue_id, "after": cursor },
                    })),
                )
                .await?;
            if !(200..300).contains(&response.status) {
                return Err(map_project_error(response.status));
            }
            let body: GithubSubIssuesResponse =
                deserialize_response(response).map_err(|_| github_unavailable_error())?;
            if let Some(errors) = body.errors.filter(|errors| !errors.is_empty()) {
                return Err(map_project_lookup_errors(&errors));
            }
            let Some(connection) = body
                .data
                .and_then(|data| data.node)
                .and_then(|node| node.sub_issues)
            else {
                // 노드가 삭제됐거나 볼 수 없으면 더 받을 하위가 없으므로 잘림으로 세지 않는다.
                return Ok(true);
            };
            collect_sub_issues(connection.nodes, out, dropped);
            match connection.page_info {
                Some(page) if page.has_next_page => match page.end_cursor {
                    Some(next) => cursor = next,
                    None => return Ok(false),
                },
                _ => return Ok(true),
            }
        }
        Ok(false)
    }

    /// 주어진 Project Node ID 중 GitHub에서 닫힌 것만 돌려준다.
    /// 지워졌거나 볼 수 없는 프로젝트는 닫힌 것으로 치지 않는다.
    pub async fn closed_project_ids(&self, ids: &[String]) -> Result<HashSet<String>, AppError> {
        // GraphQL `nodes`는 한 번에 최대 100개까지 받는다.
        const NODES_LIMIT: usize = 100;
        let mut closed = HashSet::new();
        for batch in ids.chunks(NODES_LIMIT) {
            let response = self
                .send(
                    HttpMethod::Post,
                    &["graphql"],
                    &[],
                    Some(serde_json::json!({
                        "query": "query($ids:[ID!]!){nodes(ids:$ids){... on ProjectV2{id closed}}}",
                        "variables": { "ids": batch },
                    })),
                )
                .await?;
            if !(200..300).contains(&response.status) {
                return Err(map_project_error(response.status));
            }
            let body: GithubProjectStatesResponse =
                deserialize_response(response).map_err(|_| github_unavailable_error())?;
            closed.extend(
                body.data
                    .into_iter()
                    .flat_map(|data| data.nodes)
                    .flatten()
                    .filter(|node| node.closed && !node.id.is_empty())
                    .map(|node| node.id),
            );
        }
        Ok(closed)
    }

    /// 연결된 계정이 볼 수 있는 Projects v2 목록을 가져온다.
    /// 조직 프로젝트와 개인 프로젝트를 합쳐서 반환한다.
    pub async fn list_projects(&self) -> Result<(Vec<GithubProjectListItem>, bool), AppError> {
        // 목록 조회용: 조직 최대 20개, 조직·개인별 Project 최대 100개까지만 읽는다
        // (연결 후보 선택용이라 페이지네이션하지 않는다). 닫힌 프로젝트는
        // 후보에서 제외한다. 잘림 여부는 bool로 함께 반환한다.
        let query = "query{viewer{login organizations(first:20){pageInfo{hasNextPage}nodes{login projectsV2(first:100){pageInfo{hasNextPage}nodes{id number title closed}}}} projectsV2(first:100){pageInfo{hasNextPage}nodes{id number title closed}}}}";
        let response = self
            .send(
                HttpMethod::Post,
                &["graphql"],
                &[],
                Some(serde_json::json!({ "query": query })),
            )
            .await?;
        if !(200..300).contains(&response.status) {
            return Err(map_project_error(response.status));
        }
        let body: GithubProjectsListResponse =
            deserialize_response(response).map_err(|_| github_unavailable_error())?;
        if let Some(errors) = body.errors.filter(|errors| !errors.is_empty()) {
            return Err(map_project_lookup_errors(&errors));
        }
        let mut projects = Vec::new();
        let mut truncated = false;
        if let Some(viewer) = body.data.and_then(|data| data.viewer) {
            truncated = viewer
                .organizations
                .as_ref()
                .and_then(|connection| connection.page_info.as_ref())
                .map(|page| page.has_next_page)
                .unwrap_or(false);
            truncated = truncated
                || viewer
                    .projects_v2
                    .as_ref()
                    .and_then(|connection| connection.page_info.as_ref())
                    .map(|page| page.has_next_page)
                    .unwrap_or(false);
            for org in viewer
                .organizations
                .into_iter()
                .flat_map(|connection| connection.nodes)
                .flatten()
            {
                let owner = org.login.unwrap_or_default();
                if owner.is_empty() {
                    continue;
                }
                if org
                    .projects_v2
                    .as_ref()
                    .and_then(|connection| connection.page_info.as_ref())
                    .map(|page| page.has_next_page)
                    .unwrap_or(false)
                {
                    truncated = true;
                }
                for node in org
                    .projects_v2
                    .into_iter()
                    .flat_map(|connection| connection.nodes)
                    .flatten()
                {
                    if node.closed
                        || node.id.is_empty()
                        || node.title.is_empty()
                        || node.number <= 0
                    {
                        continue;
                    }
                    projects.push(GithubProjectListItem {
                        id: node.id,
                        owner: owner.clone(),
                        number: node.number.max(0) as u64,
                        title: node.title,
                        closed: node.closed,
                        organization: true,
                    });
                }
            }
            let login = viewer.login.unwrap_or_default();
            if login.is_empty() {
                return Ok((projects, truncated));
            }
            if viewer
                .projects_v2
                .as_ref()
                .and_then(|connection| connection.page_info.as_ref())
                .map(|page| page.has_next_page)
                .unwrap_or(false)
            {
                truncated = true;
            }
            for node in viewer
                .projects_v2
                .into_iter()
                .flat_map(|connection| connection.nodes)
                .flatten()
            {
                if node.closed || node.id.is_empty() || node.title.is_empty() || node.number <= 0 {
                    continue;
                }
                projects.push(GithubProjectListItem {
                    id: node.id,
                    owner: login.clone(),
                    number: node.number.max(0) as u64,
                    title: node.title,
                    closed: node.closed,
                    organization: false,
                });
            }
        }
        Ok((projects, truncated))
    }

    pub async fn create_draft_pull_request(
        &self,
        request: &DraftPullRequestRequest,
    ) -> Result<DraftPullRequest, AppError> {
        let (owner, name) =
            split_repository_full_name(&request.repository_full_name).map_err(|error| {
                error
                    .with_recovery(RecoveryAction::Retry)
                    .with_detail("branch", &request.head)
            })?;
        let response = self
            .send(
                HttpMethod::Post,
                &["repos", owner, name, "pulls"],
                &[],
                Some(request.payload()),
            )
            .await
            .map_err(|error| error.with_detail("branch", &request.head))?;
        if !(200..300).contains(&response.status) {
            return Err(map_draft_pull_request_error(
                response.status,
                &response.headers,
                &request.head,
            ));
        }
        deserialize_response(response)
            .map(DraftPullRequestResponse::into_public)
            .map_err(|_| draft_pull_request_invalid_response(&request.head))
    }

    pub(crate) async fn find_open_pull_request(
        &self,
        request: &DraftPullRequestRequest,
    ) -> Result<Option<DraftPullRequest>, AppError> {
        let (owner, name) =
            split_repository_full_name(&request.repository_full_name).map_err(|error| {
                error
                    .with_recovery(RecoveryAction::Retry)
                    .with_detail("branch", &request.head)
            })?;
        let response: Vec<DraftPullRequestResponse> = self
            .get_json(
                &["repos", owner, name, "pulls"],
                &[
                    ("state", "open".to_owned()),
                    ("head", format!("{owner}:{}", request.head)),
                    ("base", request.base.clone()),
                ],
                HttpFailureContext::Repository,
            )
            .await
            .map_err(|error| error.with_detail("branch", &request.head))?;
        Ok(response
            .into_iter()
            .map(DraftPullRequestResponse::into_public)
            .next())
    }

    pub async fn list_open_pull_requests(
        &self,
        repository_full_name: &str,
    ) -> Result<Vec<DocsPullRequestSummary>, AppError> {
        let (owner, name) = split_repository_full_name(repository_full_name)?;
        let items: Vec<GithubPullRequestResponse> = self
            .get_json(
                &["repos", owner, name, "pulls"],
                &[("state", "open".to_owned()), ("per_page", "30".to_owned())],
                HttpFailureContext::Repository,
            )
            .await?;
        Ok(items
            .into_iter()
            .map(GithubPullRequestResponse::into_public)
            .collect())
    }

    pub async fn list_recent_merged_pull_requests(
        &self,
        repository_full_name: &str,
        since_unix_secs: i64,
    ) -> Result<Vec<DocsPullRequestSummary>, AppError> {
        const MERGED_PR_PAGE_SIZE: usize = 100;
        const MAX_MERGED_PR_PAGES: usize = 5;

        let (owner, name) = split_repository_full_name(repository_full_name)?;
        let per_page_str = MERGED_PR_PAGE_SIZE.to_string();
        let mut merged = Vec::new();
        for page in 1..=MAX_MERGED_PR_PAGES {
            let page_str = page.to_string();
            let items: Vec<GithubPullRequestResponse> = self
                .get_json(
                    &["repos", owner, name, "pulls"],
                    &[
                        ("state", "closed".to_owned()),
                        ("sort", "updated".to_owned()),
                        ("direction", "desc".to_owned()),
                        ("per_page", per_page_str.clone()),
                        ("page", page_str),
                    ],
                    HttpFailureContext::Repository,
                )
                .await?;
            let page_len = items.len();
            let mut reached_cutoff = false;
            for pr in items {
                if parse_rfc3339_timestamp(&pr.updated_at).is_some_and(|ts| ts < since_unix_secs) {
                    // updated 내림차순 응답이므로 기준 시각 이전부터는 이후 페이지에도 최근 머지가 없다.
                    reached_cutoff = true;
                }
                if pr
                    .merged_at
                    .as_deref()
                    .and_then(parse_rfc3339_timestamp)
                    .is_some_and(|ts| ts >= since_unix_secs)
                {
                    merged.push(pr.into_public());
                }
            }
            if reached_cutoff || page_len < MERGED_PR_PAGE_SIZE {
                break;
            }
        }
        Ok(merged)
    }

    pub async fn get_pull_request(
        &self,
        repository_full_name: &str,
        number: u64,
    ) -> Result<DocsPullRequestSummary, AppError> {
        let (owner, name) = split_repository_full_name(repository_full_name)?;
        let number_str = number.to_string();
        let response: GithubPullRequestResponse = self
            .get_json(
                &["repos", owner, name, "pulls", &number_str],
                &[],
                HttpFailureContext::Repository,
            )
            .await?;
        Ok(response.into_public())
    }

    pub async fn list_pull_request_files(
        &self,
        repository_full_name: &str,
        number: u64,
    ) -> Result<Vec<PullRequestChangedFile>, AppError> {
        let (owner, name) = split_repository_full_name(repository_full_name)?;
        let number_str = number.to_string();
        let mut all_files = Vec::new();
        for page in 1..=5u32 {
            let page_query = if page == 1 {
                vec![("per_page", "100".to_owned())]
            } else {
                vec![("per_page", "100".to_owned()), ("page", page.to_string())]
            };
            let files: Vec<GithubPullRequestFileResponse> = self
                .get_json(
                    &["repos", owner, name, "pulls", &number_str, "files"],
                    &page_query,
                    HttpFailureContext::Repository,
                )
                .await?;
            let count = files.len();
            all_files.extend(
                files
                    .into_iter()
                    .map(GithubPullRequestFileResponse::into_public),
            );
            if count < 100 {
                break;
            }
        }
        Ok(all_files)
    }

    pub async fn read_repository_text_file_at_ref(
        &self,
        repository_full_name: &str,
        path: &str,
        git_ref: &str,
    ) -> Result<Option<String>, AppError> {
        let (owner, name) = split_repository_full_name(repository_full_name)?;
        let clean_parts: Vec<&str> = path
            .split('/')
            .filter(|part| !part.is_empty() && *part != "." && *part != "..")
            .collect();
        if clean_parts.is_empty() {
            return Ok(None);
        }
        let mut segments = Vec::with_capacity(4 + clean_parts.len());
        segments.extend(["repos", owner, name, "contents"]);
        segments.extend(clean_parts);

        let response = self
            .send(
                HttpMethod::Get,
                &segments,
                &[("ref", git_ref.to_owned())],
                None,
            )
            .await?;
        if response.status == 404 {
            return Ok(None);
        }
        if !(200..300).contains(&response.status) {
            return Err(map_http_error(
                HttpFailureContext::Repository,
                response.status,
                &response.headers,
            ));
        }
        let Ok(file): Result<GithubFileContentResponse, _> = deserialize_response(response) else {
            return Ok(None);
        };
        if !file.encoding.eq_ignore_ascii_case("base64") {
            return Ok(None);
        }
        use base64::Engine as _;
        let compact: String = file
            .content
            .chars()
            .filter(|ch| !ch.is_ascii_whitespace())
            .collect();
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(compact) else {
            return Ok(None);
        };
        Ok(String::from_utf8(bytes).ok())
    }

    pub async fn create_pull_request(
        &self,
        input: &CreatePullRequestInput,
    ) -> Result<DocsPullRequestSummary, AppError> {
        let (owner, name) = split_repository_full_name(&input.repository_full_name)?;
        let existing: Vec<GithubPullRequestResponse> = self
            .get_json(
                &["repos", owner, name, "pulls"],
                &[
                    ("state", "open".to_owned()),
                    ("head", format!("{owner}:{}", input.head)),
                    ("base", input.base.clone()),
                ],
                HttpFailureContext::Repository,
            )
            .await?;
        if let Some(found) = existing.into_iter().next() {
            return Ok(found.into_public());
        }
        let response = self
            .send(
                HttpMethod::Post,
                &["repos", owner, name, "pulls"],
                &[],
                Some(json!({
                    "title": input.title,
                    "body": input.body,
                    "head": input.head,
                    "base": input.base,
                    "draft": input.draft,
                })),
            )
            .await?;
        if !(200..300).contains(&response.status) {
            return Err(map_draft_pull_request_error(
                response.status,
                &response.headers,
                &input.head,
            ));
        }
        deserialize_response(response)
            .map(GithubPullRequestResponse::into_public)
            .map_err(|_| draft_pull_request_invalid_response(&input.head))
    }

    pub async fn approve_pull_request(
        &self,
        repository_full_name: &str,
        number: u64,
        body: Option<&str>,
    ) -> Result<(), AppError> {
        let (owner, name) = split_repository_full_name(repository_full_name)?;
        let number_str = number.to_string();
        let mut payload = json!({ "event": "APPROVE" });
        if let Some(text) = body.map(str::trim).filter(|text| !text.is_empty()) {
            payload["body"] = json!(text);
        }
        let response = self
            .send(
                HttpMethod::Post,
                &["repos", owner, name, "pulls", &number_str, "reviews"],
                &[],
                Some(payload),
            )
            .await?;
        if (200..300).contains(&response.status) {
            return Ok(());
        }
        Err(map_http_error(
            HttpFailureContext::Repository,
            response.status,
            &response.headers,
        ))
    }

    pub async fn squash_merge_pull_request(
        &self,
        repository_full_name: &str,
        number: u64,
        commit_title: Option<&str>,
        head_sha: Option<&str>,
    ) -> Result<Option<String>, AppError> {
        let (owner, name) = split_repository_full_name(repository_full_name)?;
        let number_str = number.to_string();
        let mut payload = json!({ "merge_method": "squash" });
        if let Some(title) = commit_title.map(str::trim).filter(|t| !t.is_empty()) {
            payload["commit_title"] = json!(title);
        }
        if let Some(sha) = head_sha.map(str::trim).filter(|s| !s.is_empty()) {
            payload["sha"] = json!(sha);
        }
        let response = self
            .send(
                HttpMethod::Put,
                &["repos", owner, name, "pulls", &number_str, "merge"],
                &[],
                Some(payload),
            )
            .await?;
        if !(200..300).contains(&response.status) {
            if response.status == 405 || response.status == 409 {
                return Err(AppError::new(
                    ErrorCode::DraftPullRequestFailed,
                    "기획 PR을 머지할 수 없는 상태입니다(충돌 또는 보호 규칙 확인 필요).",
                )
                .with_recovery(RecoveryAction::Retry));
            }
            return Err(map_http_error(
                HttpFailureContext::Repository,
                response.status,
                &response.headers,
            ));
        }
        let merged: GithubMergeResponse =
            deserialize_response(response).map_err(|_| github_unavailable_error())?;
        if !merged.merged {
            return Err(AppError::new(
                ErrorCode::DraftPullRequestFailed,
                "기획 PR 머지가 완료되지 않았습니다.",
            )
            .with_recovery(RecoveryAction::Retry));
        }
        Ok(merged.sha)
    }

    pub async fn list_project_items_with_fallback(
        &self,
        owner_scope: ProjectOwnerScope,
        owner: &str,
        number: u64,
    ) -> Result<(Vec<GithubProjectItem>, bool, u32, ProjectOwnerScope), AppError> {
        match self.list_project_items(owner_scope, owner, number).await {
            Ok((items, truncated, dropped)) => Ok((items, truncated, dropped, owner_scope)),
            Err(error) if is_project_not_found_error(&error) => {
                let fallback = flip_project_scope(owner_scope);
                let (items, truncated, dropped) =
                    self.list_project_items(fallback, owner, number).await?;
                Ok((items, truncated, dropped, fallback))
            }
            Err(error) => Err(error),
        }
    }

    pub async fn inspect_project_schema(
        &self,
        owner_scope: ProjectOwnerScope,
        owner: &str,
        number: u64,
    ) -> Result<GithubProjectSchema, AppError> {
        match self
            .inspect_project_schema_once(owner_scope, owner, number)
            .await
        {
            Ok(schema) => Ok(schema),
            Err(error) if is_project_not_found_error(&error) => {
                let fallback = flip_project_scope(owner_scope);
                self.inspect_project_schema_once(fallback, owner, number)
                    .await
            }
            Err(error) => Err(error),
        }
    }

    async fn inspect_project_schema_once(
        &self,
        owner_scope: ProjectOwnerScope,
        owner: &str,
        number: u64,
    ) -> Result<GithubProjectSchema, AppError> {
        let root = match owner_scope {
            ProjectOwnerScope::Organization => "organization",
            ProjectOwnerScope::User => "user",
        };
        let query = format!(
            "query($login:String!,$number:Int!){{{root}(login:$login){{projectV2(number:$number){{id title fields(first:50){{nodes{{__typename ... on ProjectV2SingleSelectField{{id name options{{id name}}}}}}}}}}}}}}"
        );
        let data = self
            .graphql_value(&query, json!({ "login": owner, "number": number }))
            .await?;
        let project = data
            .get(root)
            .and_then(|owner_val| owner_val.get("projectV2"))
            .filter(|val| !val.is_null())
            .ok_or_else(project_not_found_error)?;
        let project_id = project
            .get("id")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_owned();
        if project_id.is_empty() {
            return Err(project_not_found_error());
        }
        let title = project
            .get("title")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let mut single_select_fields = Vec::new();
        if let Some(nodes) = project
            .get("fields")
            .and_then(|f| f.get("nodes"))
            .and_then(serde_json::Value::as_array)
        {
            for node in nodes {
                if node.get("__typename").and_then(serde_json::Value::as_str)
                    != Some("ProjectV2SingleSelectField")
                {
                    continue;
                }
                let Some(id) = node.get("id").and_then(serde_json::Value::as_str) else {
                    continue;
                };
                let Some(name) = node.get("name").and_then(serde_json::Value::as_str) else {
                    continue;
                };
                let options = node
                    .get("options")
                    .and_then(serde_json::Value::as_array)
                    .map(|opts| {
                        opts.iter()
                            .filter_map(|opt| {
                                let opt_id = opt.get("id")?.as_str()?;
                                let opt_name = opt.get("name")?.as_str()?;
                                Some(GithubProjectFieldOption {
                                    id: opt_id.to_owned(),
                                    name: opt_name.to_owned(),
                                })
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                single_select_fields.push(GithubProjectSingleSelectField {
                    id: id.to_owned(),
                    name: name.to_owned(),
                    options,
                });
            }
        }
        Ok(GithubProjectSchema {
            project_id,
            title,
            scope: owner_scope,
            single_select_fields,
        })
    }

    pub async fn create_project_issue(
        &self,
        input: &CreateProjectIssueInput,
    ) -> Result<CreatedProjectIssue, AppError> {
        let title = input.title.trim();
        if title.is_empty() {
            return Err(
                AppError::new(ErrorCode::WorkspaceInvalid, "이슈 제목을 입력해 주세요.")
                    .with_recovery(RecoveryAction::Retry),
            );
        }
        let (repo_owner, repo_name) = split_repository_full_name(&input.repository_full_name)?;
        let schema = self
            .inspect_project_schema(
                input.project_scope,
                &input.project_owner,
                input.project_number,
            )
            .await?;

        let repo_data = self
            .graphql_value(
                "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id labels(first:100){nodes{id name}}}}",
                json!({ "owner": repo_owner, "name": repo_name }),
            )
            .await?;
        let repository = repo_data
            .get("repository")
            .filter(|v| !v.is_null())
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::GithubPermissionDenied,
                    "이슈를 생성할 저장소에 접근할 수 없습니다.",
                )
                .with_recovery(RecoveryAction::ReinstallGithubApp)
            })?;
        let repository_id = repository
            .get("id")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(github_unavailable_error)?;

        let mut label_ids = Vec::new();
        if let Some(wanted_label) = input.layer.and_then(|layer| layer.label()) {
            if let Some(nodes) = repository
                .get("labels")
                .and_then(|l| l.get("nodes"))
                .and_then(serde_json::Value::as_array)
            {
                if let Some(label_id) = nodes.iter().find_map(|node| {
                    let name = node.get("name")?.as_str()?;
                    if name.eq_ignore_ascii_case(wanted_label) {
                        node.get("id")?.as_str().map(str::to_owned)
                    } else {
                        None
                    }
                }) {
                    label_ids.push(label_id);
                }
            }
        }

        let parent_issue_id = if let Some(parent_number) = input.parent_issue_number {
            let parent_repo = input
                .parent_issue_repository
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&input.repository_full_name);
            self.resolve_issue_node_id(
                schema.scope,
                &input.project_owner,
                input.project_number,
                parent_repo,
                parent_number,
            )
            .await?
        } else {
            None
        };

        let mut create_input = json!({
            "repositoryId": repository_id,
            "title": title,
            "body": input.body,
        });
        if !label_ids.is_empty() {
            create_input["labelIds"] = json!(label_ids);
        }
        let created_data = self
            .graphql_value(
                "mutation($input:CreateIssueInput!){createIssue(input:$input){issue{id number title url}}}",
                json!({ "input": create_input }),
            )
            .await?;
        let issue_val = created_data
            .get("createIssue")
            .and_then(|c| c.get("issue"))
            .ok_or_else(github_unavailable_error)?;
        let issue_id = issue_val
            .get("id")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(github_unavailable_error)?
            .to_owned();
        let issue_number = issue_val
            .get("number")
            .and_then(serde_json::Value::as_u64)
            .ok_or_else(github_unavailable_error)?;
        let issue_title = issue_val
            .get("title")
            .and_then(serde_json::Value::as_str)
            .unwrap_or(title)
            .to_owned();
        let issue_url = issue_val
            .get("url")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_owned();

        if let Some(parent_id) = parent_issue_id {
            let _ = self
                .graphql_value(
                    "mutation($parentId:ID!,$subIssueId:ID!){addSubIssue(input:{issueId:$parentId,subIssueId:$subIssueId}){issue{id}subIssue{id}}}",
                    json!({ "parentId": parent_id, "subIssueId": issue_id }),
                )
                .await?;
        }

        let item_id = self.add_project_item(&schema.project_id, &issue_id).await?;

        let target_status = input.status.unwrap_or(BoardStatus::Backlog);
        if let Some((field_id, option_id)) = schema.find_status_option(target_status) {
            self.set_project_single_select_field(&schema.project_id, &item_id, field_id, option_id)
                .await?;
        }
        if let Some(layer) = input.layer {
            if let Some((field_id, option_id)) = schema.find_layer_option(layer) {
                self.set_project_single_select_field(
                    &schema.project_id,
                    &item_id,
                    field_id,
                    option_id,
                )
                .await?;
            }
        }
        if let Some(kind) = input.kind.as_deref() {
            if let Some((field_id, option_id)) = schema.find_kind_option(kind) {
                self.set_project_single_select_field(
                    &schema.project_id,
                    &item_id,
                    field_id,
                    option_id,
                )
                .await?;
            }
        }
        if let Some(priority) = input.priority.as_deref() {
            if let Some((field_id, option_id)) = schema.find_priority_option(priority) {
                self.set_project_single_select_field(
                    &schema.project_id,
                    &item_id,
                    field_id,
                    option_id,
                )
                .await?;
            }
        }

        let cleaned_assignees: Vec<String> = input
            .assignees
            .iter()
            .map(|login| login.trim().trim_start_matches('@').to_owned())
            .filter(|login| !login.is_empty())
            .collect();
        if !cleaned_assignees.is_empty() {
            self.add_issue_assignees(
                &format!("{repo_owner}/{repo_name}"),
                issue_number,
                &cleaned_assignees,
            )
            .await?;
        }

        Ok(CreatedProjectIssue {
            id: issue_id,
            item_id,
            number: issue_number,
            title: issue_title,
            url: issue_url,
            repository_full_name: format!("{repo_owner}/{repo_name}"),
        })
    }

    pub async fn update_project_item_fields(
        &self,
        input: &UpdateProjectItemInput,
    ) -> Result<UpdatedProjectItem, AppError> {
        let schema = self
            .inspect_project_schema(
                input.project_scope,
                &input.project_owner,
                input.project_number,
            )
            .await?;
        let (items, _, _, _) = self
            .list_project_items_with_fallback(
                schema.scope,
                &input.project_owner,
                input.project_number,
            )
            .await?;

        let wanted_repo = input
            .repository_full_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let mut candidates: Vec<GithubProjectItem> = items
            .into_iter()
            .filter(|item| {
                if item.number != input.issue_number {
                    return false;
                }
                match wanted_repo {
                    Some(want) => item
                        .infer_repository_full_name()
                        .as_deref()
                        .is_some_and(|actual| actual.eq_ignore_ascii_case(want)),
                    None => true,
                }
            })
            .collect();

        if wanted_repo.is_none() && candidates.len() > 1 {
            let distinct_repos: HashSet<String> = candidates
                .iter()
                .filter_map(GithubProjectItem::infer_repository_full_name)
                .map(|r| r.to_ascii_lowercase())
                .collect();
            if distinct_repos.len() > 1 {
                return Err(AppError::new(
                    ErrorCode::WorkspaceInvalid,
                    format!(
                        "동일한 번호(#{})의 이슈가 여러 저장소에 존재합니다. 대상 저장소(owner/repo)를 함께 지정해 주세요.",
                        input.issue_number
                    ),
                )
                .with_recovery(RecoveryAction::Retry));
            }
        }

        let Some(item) = candidates.drain(..).next() else {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                format!(
                    "활성 GitHub Project에서 이슈 #{}을(를) 찾을 수 없습니다.",
                    input.issue_number
                ),
            )
            .with_recovery(RecoveryAction::Retry));
        };

        let item_id = match item.item_id.clone() {
            Some(id) => id,
            None => {
                let content_id = item.content_id.as_deref().ok_or_else(|| {
                    AppError::new(
                        ErrorCode::WorkspaceInvalid,
                        "이슈의 Project 항목 ID를 확인할 수 없습니다.",
                    )
                })?;
                self.add_project_item(&schema.project_id, content_id)
                    .await?
            }
        };

        let mut status_out = item.status;
        let mut area_out = item.area;
        let mut kind_out = item.kind;
        let mut priority_out = item.priority;

        if let Some(status) = input.status {
            let (field_id, option_id) = schema.find_status_option(status).ok_or_else(|| {
                AppError::new(
                    ErrorCode::WorkspaceInvalid,
                    format!(
                        "선택한 GitHub Project에 Status '{}' 옵션이 없습니다.",
                        status.display_name()
                    ),
                )
            })?;
            self.set_project_single_select_field(&schema.project_id, &item_id, field_id, option_id)
                .await?;
            status_out = Some(status.display_name().to_owned());
        }
        if let Some(layer) = input.layer {
            if let Some((field_id, option_id)) = schema.find_layer_option(layer) {
                self.set_project_single_select_field(
                    &schema.project_id,
                    &item_id,
                    field_id,
                    option_id,
                )
                .await?;
                area_out = Some(layer.display_name().to_owned());
            }
        }
        if let Some(kind) = input.kind.as_deref() {
            if let Some((field_id, option_id)) = schema.find_kind_option(kind) {
                self.set_project_single_select_field(
                    &schema.project_id,
                    &item_id,
                    field_id,
                    option_id,
                )
                .await?;
                kind_out = Some(kind.trim().to_owned());
            }
        }
        if let Some(priority) = input.priority.as_deref() {
            if let Some((field_id, option_id)) = schema.find_priority_option(priority) {
                self.set_project_single_select_field(
                    &schema.project_id,
                    &item_id,
                    field_id,
                    option_id,
                )
                .await?;
                priority_out = Some(priority.trim().to_owned());
            }
        }

        Ok(UpdatedProjectItem {
            item_id,
            number: item.number,
            title: item.title,
            url: item.url,
            status: status_out,
            area: area_out,
            kind: kind_out,
            priority: priority_out,
        })
    }

    async fn resolve_issue_node_id(
        &self,
        project_scope: ProjectOwnerScope,
        project_owner: &str,
        project_number: u64,
        fallback_repository_full_name: &str,
        issue_number: u64,
    ) -> Result<Option<String>, AppError> {
        if let Ok((items, _, _, _)) = self
            .list_project_items_with_fallback(project_scope, project_owner, project_number)
            .await
        {
            let matching: Vec<_> = items
                .into_iter()
                .filter(|item| item.number == issue_number)
                .collect();
            if let Some(exact) = matching.iter().find(|item| {
                item.infer_repository_full_name()
                    .as_deref()
                    .is_some_and(|actual| {
                        actual.eq_ignore_ascii_case(fallback_repository_full_name)
                    })
            }) {
                if let Some(id) = exact.content_id.clone() {
                    return Ok(Some(id));
                }
            }
            if matching.len() == 1 {
                if let Some(id) = matching.into_iter().next().and_then(|item| item.content_id) {
                    return Ok(Some(id));
                }
            }
        }
        let (owner, name) = split_repository_full_name(fallback_repository_full_name)?;
        let data = self
            .graphql_value(
                "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){id}}}",
                json!({ "owner": owner, "name": name, "number": issue_number }),
            )
            .await?;
        Ok(data
            .get("repository")
            .and_then(|r| r.get("issue"))
            .and_then(|i| i.get("id"))
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned))
    }

    async fn add_project_item(
        &self,
        project_id: &str,
        content_id: &str,
    ) -> Result<String, AppError> {
        let data = self
            .graphql_value(
                "mutation($projectId:ID!,$contentId:ID!){addProjectV2ItemById(input:{projectId:$projectId,contentId:$contentId}){item{id}}}",
                json!({ "projectId": project_id, "contentId": content_id }),
            )
            .await?;
        data.get("addProjectV2ItemById")
            .and_then(|res| res.get("item"))
            .and_then(|item| item.get("id"))
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .ok_or_else(github_unavailable_error)
    }

    async fn set_project_single_select_field(
        &self,
        project_id: &str,
        item_id: &str,
        field_id: &str,
        option_id: &str,
    ) -> Result<(), AppError> {
        let _ = self
            .graphql_value(
                "mutation($projectId:ID!,$itemId:ID!,$fieldId:ID!,$optionId:String!){updateProjectV2ItemFieldValue(input:{projectId:$projectId,itemId:$itemId,fieldId:$fieldId,value:{singleSelectOptionId:$optionId}}){projectV2Item{id}}}",
                json!({
                    "projectId": project_id,
                    "itemId": item_id,
                    "fieldId": field_id,
                    "optionId": option_id,
                }),
            )
            .await?;
        Ok(())
    }

    pub(crate) const WORKSPACE_COMMIT_MUTATION:&'static str="mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){clientMutationId commit{oid}}}";
    async fn graphql_response(
        &self,
        query: &str,
        variables: serde_json::Value,
    ) -> Result<HttpResponse, AppError> {
        let request = self
            .prepare_http_request(
                HttpMethod::Post,
                &["graphql"],
                &[],
                Some(json!({
                    "query": query,
                    "variables": variables,
                })),
            )
            .await?;
        let response = self
            .transport
            .send(request)
            .await
            .map_err(|_| github_unavailable_error().with_detail("transportFailure", "true"))?;
        if !(200..300).contains(&response.status) {
            let error = if is_rate_limited(response.status, &response.headers) {
                github_unavailable_error().with_detail("reason", "rate_limited")
            } else {
                map_project_error(response.status)
            };
            return Err(error.with_detail("httpStatus", response.status.to_string()));
        }
        Ok(response)
    }

    pub(crate) async fn graphql_value(
        &self,
        query: &str,
        variables: serde_json::Value,
    ) -> Result<serde_json::Value, AppError> {
        let response = self.graphql_response(query, variables).await?;
        let parsed: serde_json::Value =
            deserialize_response(response).map_err(|_| github_unavailable_error())?;
        if let Some(errors) = parsed
            .get("errors")
            .and_then(serde_json::Value::as_array)
            .filter(|arr| !arr.is_empty())
        {
            // Only this one-field CAS mutation has a known, fail-closed rejection
            // contract. Partial commits, nested resolver errors and unknown types
            // still require history-based recovery; never infer from message text.
            if query == Self::WORKSPACE_COMMIT_MUTATION
                && parsed
                    .pointer("/data/createCommitOnBranch")
                    .is_none_or(serde_json::Value::is_null)
                && errors.iter().all(|error| {
                    error["path"] == json!(["createCommitOnBranch"])
                        && matches!(
                            error["type"].as_str(),
                            Some(
                                "STALE_DATA"
                                    | "FORBIDDEN"
                                    | "INSUFFICIENT_SCOPES"
                                    | "UNPROCESSABLE"
                                    | "NOT_FOUND"
                            )
                        )
                })
            {
                let kind = errors[0]["type"].as_str().unwrap_or_default();
                let (code, message) = match kind {
                    "STALE_DATA" => (
                        ErrorCode::WorkspaceChangedSincePreview,
                        "다른 변경이 먼저 반영됐어요. 최신 내용을 확인해 주세요.",
                    ),
                    "FORBIDDEN" | "INSUFFICIENT_SCOPES" => (
                        ErrorCode::GithubPermissionDenied,
                        "GitHub가 쓰기를 허용하지 않았어요. 권한과 브랜치 제한을 확인해 주세요.",
                    ),
                    _ => (
                        ErrorCode::WorkspaceInvalid,
                        "GitHub가 변경 조건을 거절했어요. 대상과 입력을 다시 확인해 주세요.",
                    ),
                };
                return Err(AppError::new(code, message)
                    .with_detail("mutationOutcome", "rejected")
                    .with_detail("graphqlErrorType", kind));
            }
            if query.trim_start().starts_with("mutation")
                && parsed.get("data").is_some_and(|data| !data.is_null())
            {
                return Err(AppError::new(ErrorCode::GithubUnavailable,"GitHub가 변경 결과 일부와 오류를 함께 반환했습니다. 중복 실행 전 실제 적용 여부를 확인해야 합니다.").with_detail("mutationOutcome","unknown"));
            }
            let mapped: Vec<GithubProjectLookupError> = errors
                .iter()
                .map(|err| GithubProjectLookupError {
                    kind: err
                        .get("type")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned),
                    message: err
                        .get("message")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("unknown GraphQL error")
                        .to_owned(),
                })
                .collect();
            return Err(map_project_lookup_errors(&mapped));
        }
        parsed
            .get("data")
            .cloned()
            .filter(|v| !v.is_null())
            .ok_or_else(github_unavailable_error)
    }

    pub(crate) async fn automation_get(
        &self,
        segments: &[&str],
        query: &[(&str, String)],
    ) -> Result<serde_json::Value, AppError> {
        let request = self
            .prepare_http_request(HttpMethod::Get, segments, query, None)
            .await?;
        let response = self.transport.send(request).await.map_err(|_| {
            AppError::new(
                ErrorCode::GithubNetworkError,
                "GitHub와 통신하지 못했습니다. 네트워크 연결을 확인한 뒤 다시 시도해 주세요.",
            )
            .with_recovery(RecoveryAction::Retry)
            .with_detail("reason", "network")
        })?;
        if !(200..300).contains(&response.status) {
            let mut error =
                automation_read_http_error(segments, response.status, &response.headers);
            if response.status == 409 && segments.get(3) == Some(&"commits") {
                let empty = serde_json::from_slice::<GithubErrorResponse>(&response.body)
                    .is_ok_and(|body| {
                        matches!(
                            body.message.as_str(),
                            "Git Repository is empty." | "This repository is empty."
                        )
                    });
                if empty {
                    error = error.with_detail("reason", "empty_repository");
                }
            }
            return Err(error);
        }
        deserialize_response(response).map_err(|_| {
            AppError::new(
                ErrorCode::GithubUnavailable,
                "GitHub 응답 형식을 해석할 수 없습니다.",
            )
            .with_detail("reason", "invalid_response")
        })
    }

    pub(crate) async fn automation_pr_mutation(
        &self,
        repository: &str,
        number: u64,
        operation: crate::github::model::AutomationPrMutation,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, AppError> {
        use crate::github::model::AutomationPrMutation::*;
        let (owner, name) = split_repository_full_name(repository)?;
        let number = number.to_string();
        let mut segments = vec!["repos", owner, name, "pulls", number.as_str()];
        let method = match operation {
            Update => HttpMethod::Patch,
            RequestReview => {
                segments.push("requested_reviewers");
                HttpMethod::Post
            }
            Review => {
                segments.push("reviews");
                HttpMethod::Post
            }
            Merge => {
                segments.push("merge");
                HttpMethod::Put
            }
        };
        let response = self.send(method, &segments, &[], Some(payload)).await?;
        if !(200..300).contains(&response.status) {
            return Err(map_http_error(
                HttpFailureContext::Repository,
                response.status,
                &response.headers,
            ));
        }
        deserialize_response(response).map_err(|_| github_unavailable_error())
    }

    pub(crate) async fn automation_update_issue(
        &self,
        repository: &str,
        number: u64,
        changes: serde_json::Value,
    ) -> Result<serde_json::Value, AppError> {
        let (owner, name) = split_repository_full_name(repository)?;
        let number = number.to_string();
        let response = self
            .send(
                HttpMethod::Patch,
                &["repos", owner, name, "issues", &number],
                &[],
                Some(changes),
            )
            .await?;
        if !(200..300).contains(&response.status) {
            return Err(map_http_error(
                HttpFailureContext::Repository,
                response.status,
                &response.headers,
            ));
        }
        deserialize_response(response).map_err(|_| github_unavailable_error())
    }

    pub(crate) async fn automation_approve_pr_at_commit(
        &self,
        repository: &str,
        number: u64,
        commit: &str,
        body: Option<&str>,
    ) -> Result<(), AppError> {
        let (owner, name) = split_repository_full_name(repository)?;
        let response = self
            .send(
                HttpMethod::Post,
                &[
                    "repos",
                    owner,
                    name,
                    "pulls",
                    &number.to_string(),
                    "reviews",
                ],
                &[],
                Some(json!({"event":"APPROVE","commit_id":commit,"body":body.unwrap_or_default()})),
            )
            .await?;
        if !(200..300).contains(&response.status) {
            return Err(map_http_error(
                HttpFailureContext::Repository,
                response.status,
                &response.headers,
            ));
        }
        Ok(())
    }

    async fn list_installations(&self) -> Result<Vec<u64>, AppError> {
        let mut page = 1_u32;
        let mut installation_ids = Vec::new();
        loop {
            let response: GithubInstallationsPageResponse = self
                .get_json(
                    &["user", "installations"],
                    &[("per_page", "100".to_owned()), ("page", page.to_string())],
                    HttpFailureContext::Installation,
                )
                .await?;
            let returned = response.installations.len();
            installation_ids.extend(response.installations.into_iter().map(|item| item.id));
            if installation_ids.len() >= response.total_count || returned == 0 {
                break;
            }
            page = page.checked_add(1).ok_or_else(github_unavailable_error)?;
        }
        Ok(installation_ids)
    }

    pub(crate) async fn find_installation_for_repository(
        &self,
        repository_full_name: &str,
    ) -> Result<Option<u64>, AppError> {
        let target = repository_full_name.trim();
        if target.is_empty() {
            return Ok(None);
        }
        let installations = self.list_installations().await?;
        for installation_id in installations {
            let mut page = 1_u32;
            loop {
                let response: GithubRepositoryPageResponse = self
                    .get_json(
                        &[
                            "user",
                            "installations",
                            &installation_id.to_string(),
                            "repositories",
                        ],
                        &[("per_page", "100".to_owned()), ("page", page.to_string())],
                        HttpFailureContext::Installation,
                    )
                    .await?;
                if response
                    .repositories
                    .iter()
                    .any(|repo| repo.full_name.eq_ignore_ascii_case(target))
                {
                    return Ok(Some(installation_id));
                }
                if u128::from(page) * 100 >= response.total_count as u128
                    || response.repositories.is_empty()
                {
                    break;
                }
                page = page.checked_add(1).ok_or_else(github_unavailable_error)?;
            }
        }
        Ok(None)
    }

    async fn repository_is_empty(&self, owner: &str, name: &str) -> Result<bool, AppError> {
        let response = self
            .send(
                HttpMethod::Get,
                &["repos", owner, name, "contents"],
                &[],
                None,
            )
            .await?;
        if (200..300).contains(&response.status) {
            return Ok(false);
        }
        if response.status == 404 && is_empty_repository_response(&response.body) {
            return Ok(true);
        }
        Err(map_http_error(
            HttpFailureContext::Repository,
            response.status,
            &response.headers,
        ))
    }

    async fn get_json<T: DeserializeOwned>(
        &self,
        path_segments: &[&str],
        query: &[(&str, String)],
        context: HttpFailureContext,
    ) -> Result<T, AppError> {
        let response = self
            .send(HttpMethod::Get, path_segments, query, None)
            .await?;
        if !(200..300).contains(&response.status) {
            return Err(map_http_error(context, response.status, &response.headers));
        }
        deserialize_response(response).map_err(|_| github_unavailable_error())
    }

    async fn send(
        &self,
        method: HttpMethod,
        path_segments: &[&str],
        query: &[(&str, String)],
        body: Option<serde_json::Value>,
    ) -> Result<HttpResponse, AppError> {
        let request = self
            .prepare_http_request(method, path_segments, query, body)
            .await?;
        self.transport
            .send(request)
            .await
            .map_err(|_| github_unavailable_error())
    }

    async fn prepare_http_request(
        &self,
        method: HttpMethod,
        path_segments: &[&str],
        query: &[(&str, String)],
        body: Option<serde_json::Value>,
    ) -> Result<HttpRequest, AppError> {
        let mut url = self.api_base_url.clone();
        {
            let mut segments = url
                .path_segments_mut()
                .map_err(|_| github_unavailable_error())?;
            segments.pop_if_empty();
            segments.extend(path_segments.iter().copied());
        }
        if !query.is_empty() {
            let mut pairs = url.query_pairs_mut();
            for (name, value) in query {
                pairs.append_pair(name, value);
            }
        }
        let access_token = self.auth.valid_access_token().await?;
        Ok(HttpRequest {
            method,
            url: url.into(),
            headers: headers(&[
                ("accept", "application/vnd.github+json"),
                ("x-github-api-version", "2026-03-10"),
                ("user-agent", concat!("OkHub/", env!("CARGO_PKG_VERSION"))),
            ]),
            access_token,
            body,
        })
    }
}

fn parse_issue_assignees_response(response: HttpResponse) -> Result<Vec<BoardAssignee>, AppError> {
    if !(200..300).contains(&response.status) {
        return Err(map_http_error(
            HttpFailureContext::Repository,
            response.status,
            &response.headers,
        ));
    }
    let parsed: GithubIssueAssigneesResponse =
        deserialize_response(response).map_err(|_| github_unavailable_error())?;
    Ok(parsed
        .assignees
        .into_iter()
        .filter_map(|item| {
            let login = item.login.trim().to_owned();
            if login.is_empty() {
                return None;
            }
            let avatar_url = item
                .avatar_url
                .map(|raw| raw.trim().to_owned())
                .filter(|s| !s.is_empty());
            Some(BoardAssignee {
                login,
                avatar_url,
                name: None,
            })
        })
        .collect())
}

fn deserialize_response<T: DeserializeOwned>(
    response: HttpResponse,
) -> Result<T, serde_json::Error> {
    serde_json::from_slice(&response.body)
}

fn is_empty_repository_response(body: &[u8]) -> bool {
    serde_json::from_slice::<GithubErrorResponse>(body)
        .is_ok_and(|response| response.message == "This repository is empty.")
}

fn split_repository_full_name(value: &str) -> Result<(&str, &str), AppError> {
    let mut parts = value.split('/');
    let owner = parts.next().unwrap_or_default();
    let name = parts.next().unwrap_or_default();
    if owner.is_empty() || name.is_empty() || parts.next().is_some() {
        return Err(invalid_repository_reference());
    }
    Ok((owner, name))
}

fn parse_github_remote(value: &str) -> Result<(String, String), AppError> {
    if let Some(path) = value.strip_prefix("git@github.com:") {
        return split_remote_path(path);
    }
    let parsed = Url::parse(value).map_err(|_| invalid_repository_reference())?;
    if parsed.host_str() != Some("github.com")
        || !matches!(parsed.scheme(), "https" | "ssh")
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(invalid_repository_reference());
    }
    split_remote_path(parsed.path().trim_start_matches('/'))
}

fn split_remote_path(path: &str) -> Result<(String, String), AppError> {
    let path = path.strip_suffix(".git").unwrap_or(path);
    let (owner, name) = split_repository_full_name(path)?;
    Ok((owner.to_owned(), name.to_owned()))
}

fn invalid_repository_reference() -> AppError {
    AppError::new(
        ErrorCode::RepositoryRemoteMismatch,
        "GitHub 저장소 주소가 올바르지 않습니다.",
    )
}

fn ensure_repository_identity(
    detail: GithubRepositoryDetail,
    expected_repository_id: &str,
) -> Result<GithubRepositoryDetail, AppError> {
    if detail.id != expected_repository_id {
        return Err(AppError::new(
            ErrorCode::RepositoryRemoteMismatch,
            "선택한 GitHub 저장소와 확인한 저장소가 다릅니다.",
        )
        .with_detail("expectedRepositoryId", expected_repository_id)
        .with_detail("actualRepositoryId", &detail.id)
        .with_detail("actualRepository", &detail.full_name));
    }
    Ok(detail)
}

fn draft_pull_request_invalid_response(branch: &str) -> AppError {
    AppError::new(
        ErrorCode::DraftPullRequestFailed,
        "branch는 push되었지만 Draft PR 응답을 확인하지 못했습니다.",
    )
    .with_recovery(RecoveryAction::Retry)
    .with_detail("branch", branch)
}

#[cfg(test)]
pub(crate) mod automation_test_support {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    pub(crate) type Requests = Arc<Mutex<Vec<(String, Option<serde_json::Value>)>>>;
    pub(crate) type Replies = Vec<(&'static str, serde_json::Value)>;
    struct FixtureAuth;
    #[async_trait]
    impl AccessTokenProvider for FixtureAuth {
        async fn valid_access_token(&self) -> Result<AccessToken, AppError> {
            Ok(AccessToken::from_secret(secrecy::SecretString::new(
                "fixture-token".into(),
            )))
        }
    }
    struct FixtureTransport {
        queue: Mutex<VecDeque<(&'static str, u16, serde_json::Value)>>,
        requests: Requests,
    }
    #[async_trait]
    impl HttpTransport for FixtureTransport {
        async fn send(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            let (path, status, response) = self
                .queue
                .lock()
                .unwrap()
                .pop_front()
                .expect("unexpected GitHub request");
            let url = Url::parse(&request.url).unwrap();
            assert_eq!(url.path(), path);
            if let Some(query) = request
                .body
                .as_ref()
                .and_then(|body| body["query"].as_str())
            {
                graphql_parser::parse_query::<String>(query)
                    .expect("actual outgoing GraphQL must parse");
            }
            self.requests
                .lock()
                .unwrap()
                .push((request.url, request.body));
            Ok(HttpResponse::new(
                status,
                HeaderMap::new(),
                serde_json::to_vec(&response).unwrap(),
            ))
        }
    }
    pub(crate) fn fixture(replies: Replies) -> (GithubService, Requests) {
        fixture_http(
            replies
                .into_iter()
                .map(|(path, value)| (path, 200, value))
                .collect(),
        )
    }
    pub(crate) fn fixture_http(
        replies: Vec<(&'static str, u16, serde_json::Value)>,
    ) -> (GithubService, Requests) {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let transport = FixtureTransport {
            queue: Mutex::new(replies.into()),
            requests: requests.clone(),
        };
        (
            GithubService::with_base_url(FixtureAuth, transport, "https://fixture.invalid/")
                .unwrap(),
            requests,
        )
    }

    pub(crate) fn network_failure_fixture() -> GithubService {
        struct Offline;
        #[async_trait]
        impl HttpTransport for Offline {
            async fn send(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
                Err(TransportError::unavailable())
            }
        }
        GithubService::with_base_url(FixtureAuth, Offline, "https://fixture.invalid/").unwrap()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    use async_trait::async_trait;
    use secrecy::SecretString;

    use super::*;
    use crate::auth::model::AccessToken;
    use crate::error::{ErrorCode, RecoveryAction};

    #[derive(Clone, Default)]
    struct SequenceTokenProvider {
        next: Arc<Mutex<usize>>,
    }

    impl SequenceTokenProvider {
        fn issued(&self) -> usize {
            *self.next.lock().unwrap()
        }
    }

    #[async_trait]
    impl AccessTokenProvider for SequenceTokenProvider {
        async fn valid_access_token(&self) -> Result<AccessToken, AppError> {
            let mut next = self.next.lock().unwrap();
            *next += 1;
            Ok(AccessToken::from_secret(SecretString::new(format!(
                "ghu_test_{}",
                *next
            ))))
        }
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    struct RequestSnapshot {
        method: HttpMethod,
        url: String,
        accept: String,
        api_version: String,
        user_agent: String,
        bearer_token: String,
        body: Option<serde_json::Value>,
    }

    #[derive(Clone, Default)]
    struct RecordingTransport {
        responses: Arc<Mutex<VecDeque<Result<HttpResponse, TransportError>>>>,
        requests: Arc<Mutex<Vec<RequestSnapshot>>>,
    }

    impl RecordingTransport {
        fn with_responses(responses: Vec<HttpResponse>) -> Self {
            Self {
                responses: Arc::new(Mutex::new(
                    responses.into_iter().map(Ok).collect::<VecDeque<_>>(),
                )),
                requests: Arc::new(Mutex::new(Vec::new())),
            }
        }

        fn with_network_failure() -> Self {
            Self {
                responses: Arc::new(Mutex::new(VecDeque::from([Err(
                    TransportError::unavailable(),
                )]))),
                requests: Arc::new(Mutex::new(Vec::new())),
            }
        }

        fn requests(&self) -> Vec<RequestSnapshot> {
            self.requests.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl HttpTransport for RecordingTransport {
        async fn send(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            self.requests.lock().unwrap().push(RequestSnapshot {
                method: request.method(),
                url: request.url().to_owned(),
                accept: request.header("accept").unwrap().to_owned(),
                api_version: request.header("x-github-api-version").unwrap().to_owned(),
                user_agent: request.header("user-agent").unwrap().to_owned(),
                bearer_token: request.bearer_token().to_owned(),
                body: request.body().cloned(),
            });
            self.responses
                .lock()
                .unwrap()
                .pop_front()
                .expect("test response")
        }
    }

    fn client(tokens: SequenceTokenProvider, transport: RecordingTransport) -> GithubHttpClient {
        GithubHttpClient::with_base_url(tokens, transport, "https://api.example.test/").unwrap()
    }

    fn response(status: u16, body: &str) -> HttpResponse {
        HttpResponse::new(status, headers(&[]), body.as_bytes().to_vec())
    }

    fn response_with_headers(status: u16, values: &[(&str, &str)]) -> HttpResponse {
        HttpResponse::new(status, headers(values), Vec::new())
    }

    #[tokio::test]
    async fn mcp_read_error_classifies_http_resources_without_exposing_response_bodies() {
        let cases: Vec<(u16, Vec<&str>, &str, &str)> = vec![
            (
                404,
                vec!["repos", "acme", "docs", "git", "trees", "missing"],
                "commit_not_found",
                "not_found_or_inaccessible",
            ),
            (
                422,
                vec!["repos", "acme", "docs", "git", "trees", "missing"],
                "commit_not_found",
                "invalid_commit_or_tree",
            ),
            (
                404,
                vec!["repos", "acme", "docs", "contents", "docs", "prd.md"],
                "document_not_found",
                "not_found_or_inaccessible",
            ),
            (
                401,
                vec!["repos", "acme", "docs"],
                "reauthentication_required",
                "authentication_required",
            ),
            (
                403,
                vec!["repos", "acme", "docs"],
                "github_permission_denied",
                "permission_denied",
            ),
            (
                404,
                vec!["repos", "acme", "docs"],
                "github_resource_not_found",
                "not_found_or_inaccessible",
            ),
            (
                503,
                vec!["repos", "acme", "docs"],
                "github_unavailable",
                "server_error",
            ),
        ];
        for (status, path, code, reason) in cases {
            let c = client(
                SequenceTokenProvider::default(),
                RecordingTransport::with_responses(vec![response(
                    status,
                    r#"{"message":"sensitive upstream text ghu_do_not_expose"}"#,
                )]),
            );
            let e = c.automation_get(&path, &[]).await.unwrap_err();
            let public = serde_json::to_value(&e).unwrap();
            assert_eq!(public["code"], code, "HTTP {status}, {path:?}");
            assert_eq!(public["details"]["reason"], reason);
            assert_eq!(public["details"]["httpStatus"], status.to_string());
            assert!(!public.to_string().contains("ghu_do_not_expose"));
            if status == 404 {
                assert!(e.message.contains("권한"));
            }
            if status == 422 {
                assert!(e.message.contains("SHA"));
                assert!(
                    !e.message.contains("권한"),
                    "422 commit lookup is not a permission denial"
                );
            }
        }
    }

    #[tokio::test]
    async fn mcp_read_error_network_rate_limit_and_invalid_response_are_not_permissions() {
        let c = client(
            SequenceTokenProvider::default(),
            RecordingTransport::with_network_failure(),
        );
        let e = c
            .automation_get(&["repos", "acme", "docs"], &[])
            .await
            .unwrap_err();
        assert_eq!(
            serde_json::to_value(&e).unwrap()["code"],
            "github_network_error"
        );
        assert_eq!(e.details.get("reason").map(String::as_str), Some("network"));
        for status in [403, 429] {
            let c = client(
                SequenceTokenProvider::default(),
                RecordingTransport::with_responses(vec![response_with_headers(
                    status,
                    &[("x-ratelimit-remaining", "0")],
                )]),
            );
            let e = c
                .automation_get(&["repos", "acme", "docs"], &[])
                .await
                .unwrap_err();
            assert_eq!(e.code, ErrorCode::GithubUnavailable);
            assert_eq!(
                e.details.get("reason").map(String::as_str),
                Some("rate_limited")
            );
        }
        let c = client(
            SequenceTokenProvider::default(),
            RecordingTransport::with_responses(vec![response(200, "invalid JSON")]),
        );
        let e = c
            .automation_get(&["repos", "acme", "docs"], &[])
            .await
            .unwrap_err();
        assert_eq!(
            e.details.get("reason").map(String::as_str),
            Some("invalid_response")
        );
    }

    #[test]
    fn maps_installation_repositories_to_public_summaries() {
        let response: GithubRepositoryPageResponse =
            serde_json::from_str(include_str!("fixtures/repository-page.json")).unwrap();

        let page = response.into_page(Some("installation:42:page:2".into()));
        assert_eq!(page.items[0].id, "R_kgDOExample");
        assert_eq!(page.items[0].full_name, "Mockly-Company/mockly-knowledge");
        assert_eq!(page.next_cursor.as_deref(), Some("installation:42:page:2"));
        assert!(serde_json::to_string(&page)
            .unwrap()
            .find("token")
            .is_none());
    }

    #[test]
    fn maps_a_repository_without_a_default_branch_as_empty() {
        let response: GithubRepositoryPageResponse = serde_json::from_str(
            r#"{
              "total_count": 1,
              "repositories": [{
                "id": 3001,
                "node_id": "R_empty",
                "name": "empty-knowledge",
                "full_name": "Mockly-Company/empty-knowledge",
                "private": true,
                "owner": {"login": "Mockly-Company"},
                "html_url": "https://github.com/Mockly-Company/empty-knowledge",
                "clone_url": "https://github.com/Mockly-Company/empty-knowledge.git",
                "ssh_url": "git@github.com:Mockly-Company/empty-knowledge.git",
                "default_branch": null,
                "size": 0,
                "archived": false,
                "disabled": false,
                "visibility": "private"
              }]
            }"#,
        )
        .unwrap();

        let page = response.into_page(None);
        assert!(page.items[0].is_empty);
        assert_eq!(page.items[0].default_branch, None);
    }

    #[test]
    fn authentication_installation_and_rate_limit_failures_have_stable_codes() {
        let authentication = map_http_error(HttpFailureContext::Repository, 401, &headers(&[]));
        assert_eq!(authentication.code, ErrorCode::ReauthenticationRequired);
        assert_eq!(authentication.recovery, Some(RecoveryAction::RestartLogin));

        let forbidden = map_http_error(HttpFailureContext::Installation, 403, &headers(&[]));
        assert_eq!(forbidden.code, ErrorCode::GithubPermissionDenied);
        assert_eq!(forbidden.recovery, Some(RecoveryAction::ReinstallGithubApp));

        let missing = map_http_error(HttpFailureContext::Repository, 404, &headers(&[]));
        assert_eq!(missing.code, ErrorCode::GithubPermissionDenied);

        let limited = map_http_error(
            HttpFailureContext::Repository,
            403,
            &headers(&[("x-ratelimit-remaining", "0")]),
        );
        assert_eq!(limited.code, ErrorCode::GithubUnavailable);
        assert_eq!(limited.recovery, Some(RecoveryAction::Retry));
    }

    #[test]
    fn draft_pull_request_failure_reports_only_the_pushed_branch() {
        let error = map_draft_pull_request_error(422, &headers(&[]), "okf/init-workspace");

        assert_eq!(error.code, ErrorCode::DraftPullRequestFailed);
        assert_eq!(error.recovery, Some(RecoveryAction::Retry));
        assert_eq!(error.details["branch"], "okf/init-workspace");
        assert!(!serde_json::to_string(&error)
            .unwrap()
            .contains("authorization"));
    }

    #[test]
    fn initialization_draft_pull_request_uses_the_approved_convention() {
        let mut request = DraftPullRequestRequest::initialize_workspace(
            "Mockly-Company/mockly-knowledge",
            "okf/init-workspace",
            "main",
        );
        request.title = "caller supplied title".into();
        request.body = "caller supplied body".into();
        let payload = request.payload();

        assert_eq!(payload["title"], "Initialize OkHub workspace");
        assert_eq!(payload["body"], INITIALIZATION_DRAFT_PR_BODY);
        assert_eq!(payload["head"], "okf/init-workspace");
        assert_eq!(payload["base"], "main");
        assert_eq!(payload["draft"], true);
    }

    #[test]
    fn maps_draft_pull_request_response_without_private_request_data() {
        let response: DraftPullRequestResponse = serde_json::from_str(
            r#"{
              "number": 18,
              "html_url": "https://github.com/Mockly-Company/mockly-knowledge/pull/18",
              "draft": true,
              "node_id": "PR_kwDOExample"
            }"#,
        )
        .unwrap();

        let result = response.into_public();
        assert_eq!(result.number, 18);
        assert!(result.is_draft);
        assert!(!serde_json::to_string(&result).unwrap().contains("token"));
    }

    #[test]
    fn cursor_rejects_malformed_or_zero_pages() {
        assert!(RepositoryCursor::parse("installation:42:page:2").is_ok());
        assert!(RepositoryCursor::parse("installation:42:page:0").is_err());
        assert!(RepositoryCursor::parse("page:2").is_err());
        assert!(RepositoryCursor::parse("installation:x:page:2").is_err());
    }

    #[tokio::test]
    async fn current_user_is_public_and_each_request_uses_fresh_standard_headers() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"{"id":1002,"login":"hyeeun","avatar_url":"https://avatars.example/hyeeun"}"#,
        )]);
        let service = client(tokens.clone(), transport.clone());

        let user = service.current_user().await.unwrap();

        assert_eq!(user.login, "hyeeun");
        assert_eq!(tokens.issued(), 1);
        let requests = transport.requests();
        assert_eq!(requests[0].method, HttpMethod::Get);
        assert_eq!(requests[0].url, "https://api.example.test/user");
        assert_eq!(requests[0].accept, "application/vnd.github+json");
        assert_eq!(requests[0].api_version, "2026-03-10");
        assert_eq!(requests[0].user_agent, "OkHub/0.1.0");
        assert_eq!(requests[0].bearer_token, "ghu_test_1");
        assert!(!serde_json::to_string(&user).unwrap().contains("ghu_test"));
    }

    #[tokio::test]
    async fn project_lookup_posts_graphql_and_returns_the_node_id() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"{"data":{"organization":{"projectV2":{"id":"PVT_kwDOExample","title":"Mockly Board"}}}}"#,
        )]);
        let service = client(tokens, transport.clone());

        let project = service
            .resolve_project(ProjectOwnerScope::Organization, "Mockly-Company", 1)
            .await
            .unwrap();

        assert_eq!(project.id, "PVT_kwDOExample");
        assert_eq!(project.owner, "Mockly-Company");
        assert_eq!(project.number, 1);
        assert_eq!(project.title, "Mockly Board");
        assert!(!serde_json::to_string(&project)
            .unwrap()
            .contains("ghu_test"));
        let sent = &transport.requests()[0];
        assert_eq!(sent.method, HttpMethod::Post);
        assert_eq!(sent.url, "https://api.example.test/graphql");
        assert!(sent
            .body
            .as_ref()
            .unwrap()
            .to_string()
            .contains("projectV2"));
    }

    #[tokio::test]
    async fn project_lookup_scope_errors_ask_for_reinstallation() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"{"data":null,"errors":[{"type":"FORBIDDEN","message":"INSUFFICIENT_SCOPES"}]}"#,
        )]);
        let service = client(tokens, transport);

        let error = service
            .resolve_project(ProjectOwnerScope::Organization, "Mockly-Company", 1)
            .await
            .unwrap_err();

        assert_eq!(error.code, ErrorCode::GithubPermissionDenied);
        assert_eq!(error.recovery, Some(RecoveryAction::ReinstallGithubApp));
    }

    #[tokio::test]
    async fn project_lookup_unrelated_scope_mention_is_not_a_permission_error() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"{"data":null,"errors":[{"type":"INTERNAL","message":"telescope query exceeded scopes limit"}]}"#,
        )]);
        let service = client(tokens, transport);

        let error = service
            .resolve_project(ProjectOwnerScope::Organization, "Mockly-Company", 1)
            .await
            .unwrap_err();

        assert_eq!(error.code, ErrorCode::GithubUnavailable);
    }

    #[tokio::test]
    async fn project_lookup_empty_errors_do_not_fail() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"{"data":{"organization":{"projectV2":{"id":"PVT_kwDOExample","number":1,"title":"Mockly"}}},"errors":[]}"#,
        )]);
        let service = client(tokens, transport);

        let summary = service
            .resolve_project(ProjectOwnerScope::Organization, "Mockly-Company", 1)
            .await
            .unwrap();

        assert_eq!(summary.id, "PVT_kwDOExample");
    }

    #[tokio::test]
    async fn project_lookup_missing_project_is_not_found() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"{"data":{"organization":{"projectV2":null}}}"#,
        )]);
        let service = client(tokens, transport);

        let error = service
            .resolve_project(ProjectOwnerScope::Organization, "Mockly-Company", 9)
            .await
            .unwrap_err();

        assert_eq!(error.code, ErrorCode::GithubPermissionDenied);
        assert_eq!(error.recovery, Some(RecoveryAction::ReinstallGithubApp));
    }

    #[tokio::test]
    async fn project_lookup_surfaces_unexpected_graphql_errors() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"{"data":null,"errors":[{"type":"ARGUMENT_ERROR","message":"after does not appear to be a valid cursor"}]}"#,
        )]);
        let service = client(tokens, transport);

        let error = service
            .list_project_items(ProjectOwnerScope::Organization, "Mockly-Company", 1)
            .await
            .unwrap_err();

        assert_eq!(error.code, ErrorCode::GithubUnavailable);
    }

    #[test]
    fn project_items_query_is_balanced_graphql() {
        for root in ["organization", "user"] {
            let query = super::project_items_query(root);
            assert_eq!(
                query.matches('{').count(),
                query.matches('}').count(),
                "unbalanced braces in project items query"
            );
            assert!(query.contains("projectV2(number:$number)"));
            assert!(query.contains("after:$after"));
            assert!(
                query.contains("on PullRequest{number title url body"),
                "PR dependencies need the body field just like issues"
            );
        }
    }

    #[tokio::test]
    async fn project_items_report_truncation_at_page_cap() {
        let page = |cursor: &str| {
            response(
                200,
                &format!(
                    r#"{{"data":{{"organization":{{"projectV2":{{"items":{{"pageInfo":{{"hasNextPage":true,"endCursor":"{cursor}"}},"nodes":[{{"content":{{"__typename":"Issue","number":1,"title":"t","url":"https://example.test/issues/1","labels":{{"nodes":[]}}}},"fieldValues":{{"nodes":[]}}}}]}}}}}}}}}}"#,
                ),
            )
        };
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![
            page("c1"),
            page("c2"),
            page("c3"),
            page("c4"),
            page("c5"),
        ]);
        let service = client(tokens, transport.clone());

        let (items, truncated, dropped) = service
            .list_project_items(ProjectOwnerScope::Organization, "Mockly-Company", 1)
            .await
            .unwrap();

        assert!(truncated);
        assert_eq!(dropped, 0);
        assert_eq!(items.len(), 5);
        assert_eq!(transport.requests().len(), 5);
    }

    #[tokio::test]
    async fn project_items_come_with_status_and_labels_across_pages() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![
            response(
                200,
                r#"{"data":{"organization":{"projectV2":{"items":{"pageInfo":{"hasNextPage":true,"endCursor":"cursor-1"},"nodes":[{"content":{"__typename":"Issue","number":12,"title":"기획서 초안","url":"https://example.test/issues/12","labels":{"nodes":[{"name":"layer:planning"}]},"subIssues":{"nodes":[{"number":13,"title":"하위 작업","url":"https://example.test/issues/13"}]}},"fieldValues":{"nodes":[{"__typename":"ProjectV2ItemFieldSingleSelectValue","name":"In progress","field":{"name":"Status"}},{"__typename":"ProjectV2ItemFieldSingleSelectValue","name":"백엔드","field":{"name":"영역"}}]}},{"content":{"__typename":"PullRequest","number":34,"title":"홈 화면 시안","url":"https://example.test/pulls/34","body":"이전 단계: #12","labels":{"nodes":[]}},"fieldValues":null}]}}}}}"#,
            ),
            response(
                200,
                r#"{"data":{"organization":{"projectV2":{"items":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"content":{"__typename":"DraftIssue"},"fieldValues":{"nodes":[]}}]}}}}}"#,
            ),
        ]);
        let service = client(tokens, transport.clone());

        let (items, truncated, dropped) = service
            .list_project_items(ProjectOwnerScope::Organization, "Mockly-Company", 1)
            .await
            .unwrap();

        assert!(!truncated);
        assert_eq!(dropped, 1);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].number, 12);
        assert_eq!(items[0].labels, vec!["layer:planning"]);
        assert_eq!(items[0].status.as_deref(), Some("In progress"));
        assert_eq!(items[0].area.as_deref(), Some("백엔드"));
        assert_eq!(items[0].sub_issues.len(), 1);
        assert_eq!(items[0].sub_issues[0].number, 13);
        assert_eq!(items[1].number, 34);
        assert!(items[1].status.is_none());
        assert_eq!(items[1].depends_on, Some(12));
        let bodies: Vec<_> = transport
            .requests()
            .iter()
            .map(|request| request.body.clone().unwrap().to_string())
            .collect();
        assert_eq!(bodies.len(), 2);
        assert!(!bodies[0].contains("\"after\""));
        assert!(bodies[1].contains("\"after\":\"cursor-1\""));
    }

    #[tokio::test]
    async fn project_items_fetch_remaining_sub_issues_after_first_page() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![
            response(
                200,
                r#"{"data":{"organization":{"projectV2":{"items":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"content":{"__typename":"Issue","id":"I_epic","number":1,"title":"에픽","url":"https://example.test/issues/1","labels":{"nodes":[]},"subIssues":{"pageInfo":{"hasNextPage":true,"endCursor":"s1"},"nodes":[{"number":2,"title":"a","url":"https://example.test/issues/2"}]}},"fieldValues":{"nodes":[]}}]}}}}}"#,
            ),
            response(
                200,
                r#"{"data":{"node":{"subIssues":{"pageInfo":{"hasNextPage":true,"endCursor":"s2"},"nodes":[{"number":3,"title":"b","url":"https://example.test/issues/3"},null]}}}}"#,
            ),
            response(
                200,
                r#"{"data":{"node":{"subIssues":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"number":4,"title":"c","url":"https://example.test/issues/4"}]}}}}"#,
            ),
        ]);
        let service = client(tokens, transport.clone());

        let (items, truncated, dropped) = service
            .list_project_items(ProjectOwnerScope::Organization, "Mockly-Company", 1)
            .await
            .unwrap();

        assert!(!truncated);
        assert_eq!(dropped, 1);
        let numbers: Vec<_> = items[0].sub_issues.iter().map(|sub| sub.number).collect();
        assert_eq!(numbers, vec![2, 3, 4]);
        let bodies: Vec<_> = transport
            .requests()
            .iter()
            .map(|request| request.body.clone().unwrap().to_string())
            .collect();
        assert_eq!(bodies.len(), 3);
        assert!(bodies[1].contains("\"id\":\"I_epic\""));
        assert!(bodies[1].contains("\"after\":\"s1\""));
        assert!(bodies[2].contains("\"after\":\"s2\""));
    }

    #[test]
    fn sub_issues_query_is_balanced_graphql() {
        let query = super::sub_issues_query();
        assert_eq!(query.matches('{').count(), query.matches('}').count());
        assert!(query.contains("after:$after"));
    }

    #[tokio::test]
    async fn project_listing_combines_organization_and_user_projects() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"{"data":{"viewer":{"login":"hyeeun","organizations":{"nodes":[{"login":"Mockly-Company","projectsV2":{"nodes":[{"id":"PVT_kwDOExample","number":1,"title":"Mockly","closed":false}]}}]},"projectsV2":{"nodes":[{"id":"PVT_kwDOUser","number":3,"title":"개인 정리","closed":true}]}}}}"#,
        )]);
        let service = client(tokens, transport.clone());

        let (projects, truncated) = service.list_projects().await.unwrap();

        assert!(!truncated);
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].id, "PVT_kwDOExample");
        assert_eq!(projects[0].owner, "Mockly-Company");
        assert_eq!(projects[0].number, 1);
        assert!(!projects[0].closed);
        assert!(projects[0].organization);
        assert_eq!(
            transport.requests()[0].url,
            "https://api.example.test/graphql"
        );
    }

    #[tokio::test]
    async fn closed_project_lookup_returns_only_closed_projects() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"{"data":{"nodes":[{"id":"PVT_open","closed":false},{"id":"PVT_closed","closed":true},null,{}]},"errors":[{"type":"NOT_FOUND"}]}"#,
        )]);
        let service = client(tokens, transport.clone());
        let ids = ["PVT_open", "PVT_closed", "PVT_gone", "I_issue"].map(String::from);

        let closed = service.closed_project_ids(&ids).await.unwrap();

        assert_eq!(closed, HashSet::from(["PVT_closed".to_owned()]));
        let body = transport.requests()[0].body.clone().unwrap().to_string();
        assert!(body.contains("\"ids\":[\"PVT_open\",\"PVT_closed\",\"PVT_gone\",\"I_issue\"]"));
    }

    #[tokio::test]
    async fn project_listing_skips_empty_login_and_closed_projects() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"{"data":{"viewer":{"login":null,"organizations":{"nodes":[]},"projectsV2":{"nodes":[{"id":"PVT_kwDOUser","number":3,"title":"개인 정리","closed":false}]}}}}"#,
        )]);
        let service = client(tokens, transport.clone());

        let (projects, truncated) = service.list_projects().await.unwrap();

        assert!(!truncated);
        assert!(projects.is_empty());
    }

    #[tokio::test]
    async fn project_listing_tolerates_null_nodes_and_missing_fields() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"{"data":{"viewer":{"login":"hyeeun","organizations":{"nodes":[null,{"login":"Mockly-Company","projectsV2":{"nodes":[null,{"id":"","number":0,"title":"","closed":false},{"id":"PVT_kwDOExample","number":1,"closed":true},{"id":"PVT_kwDOValid","number":2,"title":"유효","closed":false}]}}]},"projectsV2":{"nodes":[]}}}}"#,
        )]);
        let service = client(tokens, transport.clone());

        let (projects, truncated) = service.list_projects().await.unwrap();

        assert!(!truncated);
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].id, "PVT_kwDOValid");
    }

    #[tokio::test]
    async fn project_listing_reports_truncation() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"{"data":{"viewer":{"login":"hyeeun","organizations":{"nodes":[]},"projectsV2":{"pageInfo":{"hasNextPage":true},"nodes":[]}}}}"#,
        )]);
        let service = client(tokens, transport.clone());

        let (projects, truncated) = service.list_projects().await.unwrap();

        assert!(truncated);
        assert!(projects.is_empty());
    }

    #[tokio::test]
    async fn repository_listing_pages_across_accessible_installations() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![
            response(200, include_str!("fixtures/installations-page.json")),
            response(200, include_str!("fixtures/repository-page.json")),
        ]);
        let service = client(tokens.clone(), transport.clone());

        let page = service.list_repositories(None).await.unwrap();

        assert_eq!(page.items.len(), 1);
        assert_eq!(page.next_cursor.as_deref(), Some("installation:77:page:1"));
        assert_eq!(tokens.issued(), 2);
        assert_eq!(
            transport
                .requests()
                .iter()
                .map(|request| request.url.as_str())
                .collect::<Vec<_>>(),
            vec![
                "https://api.example.test/user/installations?per_page=100&page=1",
                "https://api.example.test/user/installations/42/repositories?per_page=100&page=1",
            ]
        );
        assert_eq!(transport.requests()[0].bearer_token, "ghu_test_1");
        assert_eq!(transport.requests()[1].bearer_token, "ghu_test_2");
    }

    #[tokio::test]
    async fn repository_listing_cursor_resumes_the_installation_page() {
        let tokens = SequenceTokenProvider::default();
        let transport = RecordingTransport::with_responses(vec![
            response(200, include_str!("fixtures/installations-page.json")),
            response(200, r#"{"total_count":250,"repositories":[]}"#),
        ]);
        let service = client(tokens, transport.clone());

        let page = service
            .list_repositories(Some("installation:42:page:2"))
            .await
            .unwrap();

        assert_eq!(page.next_cursor.as_deref(), Some("installation:42:page:3"));
        assert_eq!(
            transport.requests()[1].url,
            "https://api.example.test/user/installations/42/repositories?per_page=100&page=2"
        );
    }

    #[tokio::test]
    async fn repository_listing_rejects_a_cursor_page_overflow() {
        let transport = RecordingTransport::with_responses(vec![
            response(200, include_str!("fixtures/installations-page.json")),
            response(
                200,
                &format!(r#"{{"total_count":{},"repositories":[]}}"#, usize::MAX),
            ),
        ]);
        let service = client(SequenceTokenProvider::default(), transport);

        let error = service
            .list_repositories(Some(&format!("installation:42:page:{}", u32::MAX)))
            .await
            .unwrap_err();

        assert_eq!(error.code, ErrorCode::GithubUnavailable);
        assert_eq!(error.recovery, Some(RecoveryAction::Retry));
    }

    #[tokio::test]
    async fn repository_list_request_maps_auth_permission_and_rate_limit_responses() {
        let cases = [
            (
                response_with_headers(401, &[]),
                ErrorCode::ReauthenticationRequired,
                RecoveryAction::RestartLogin,
            ),
            (
                response_with_headers(403, &[]),
                ErrorCode::GithubPermissionDenied,
                RecoveryAction::ReinstallGithubApp,
            ),
            (
                response_with_headers(404, &[]),
                ErrorCode::GithubPermissionDenied,
                RecoveryAction::ReinstallGithubApp,
            ),
            (
                response_with_headers(403, &[("x-ratelimit-remaining", "0")]),
                ErrorCode::GithubUnavailable,
                RecoveryAction::Retry,
            ),
            (
                response_with_headers(403, &[("retry-after", "60")]),
                ErrorCode::GithubUnavailable,
                RecoveryAction::Retry,
            ),
        ];

        for (response, expected_code, expected_recovery) in cases {
            let service = client(
                SequenceTokenProvider::default(),
                RecordingTransport::with_responses(vec![response]),
            );
            let error = service.list_repositories(None).await.unwrap_err();
            assert_eq!(error.code, expected_code);
            assert_eq!(error.recovery, Some(expected_recovery));
        }

        let service = client(
            SequenceTokenProvider::default(),
            RecordingTransport::with_network_failure(),
        );
        let error = service.list_repositories(None).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::GithubUnavailable);
        assert_eq!(error.recovery, Some(RecoveryAction::Retry));
    }

    #[tokio::test]
    async fn repository_detail_maps_clone_information_without_credentials() {
        let transport = RecordingTransport::with_responses(vec![
            response(
                200,
                &serde_json::to_string(
                    &serde_json::from_str::<serde_json::Value>(include_str!(
                        "fixtures/repository-page.json"
                    ))
                    .unwrap()["repositories"][0],
                )
                .unwrap(),
            ),
            response(200, r#"[{"name":"README.md"}]"#),
        ]);
        let service = client(SequenceTokenProvider::default(), transport);

        let detail = service
            .repository_detail("R_kgDOExample", "Mockly-Company/mockly-knowledge")
            .await
            .unwrap();

        assert_eq!(detail.id, "R_kgDOExample");
        assert_eq!(
            detail.https_url,
            "https://github.com/Mockly-Company/mockly-knowledge.git"
        );
        assert!(!detail.is_empty);
        assert!(!serde_json::to_string(&detail).unwrap().contains("token"));
    }

    #[tokio::test]
    async fn repository_detail_detects_an_empty_repository_even_with_a_default_branch_name() {
        let repository = r#"{
          "id":2001,
          "node_id":"R_kgDOExample",
          "name":"okhub-empty-test",
          "full_name":"Mockly-Company/okhub-empty-test",
          "owner":{"login":"Mockly-Company"},
          "clone_url":"https://github.com/Mockly-Company/okhub-empty-test.git",
          "default_branch":"main"
        }"#;
        let transport = RecordingTransport::with_responses(vec![
            response(200, repository),
            response(404, r#"{"message":"This repository is empty."}"#),
        ]);
        let service = client(SequenceTokenProvider::default(), transport);

        let detail = service
            .repository_detail("R_kgDOExample", "Mockly-Company/okhub-empty-test")
            .await
            .unwrap();

        assert!(detail.is_empty);
        assert_eq!(detail.default_branch.as_deref(), Some("main"));
    }

    #[tokio::test]
    async fn repository_detail_does_not_treat_a_generic_not_found_response_as_empty() {
        let repository = r#"{
          "id":2001,
          "node_id":"R_kgDOExample",
          "name":"mockly-knowledge",
          "full_name":"Mockly-Company/mockly-knowledge",
          "owner":{"login":"Mockly-Company"},
          "clone_url":"https://github.com/Mockly-Company/mockly-knowledge.git",
          "default_branch":"main"
        }"#;
        let transport = RecordingTransport::with_responses(vec![
            response(200, repository),
            response(404, r#"{"message":"Not Found"}"#),
        ]);
        let service = client(SequenceTokenProvider::default(), transport);

        let error = service
            .repository_detail("R_kgDOExample", "Mockly-Company/mockly-knowledge")
            .await
            .unwrap_err();

        assert_eq!(error.code, ErrorCode::GithubPermissionDenied);
        assert_eq!(error.recovery, Some(RecoveryAction::ReinstallGithubApp));
    }

    #[tokio::test]
    async fn repository_detail_rejects_a_full_name_that_resolves_to_another_node_id() {
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"{
              "id":2002,
              "node_id":"R_other",
              "name":"mockly-knowledge",
              "full_name":"Other/mockly-knowledge",
              "owner":{"login":"Other"},
              "clone_url":"https://github.com/Other/mockly-knowledge.git",
              "default_branch":"main"
            }"#,
        )]);
        let service = client(SequenceTokenProvider::default(), transport);

        let error = service
            .repository_detail("R_kgDOExample", "Mockly-Company/mockly-knowledge")
            .await
            .unwrap_err();

        assert_eq!(error.code, ErrorCode::RepositoryRemoteMismatch);
    }

    #[tokio::test]
    async fn remote_resolution_accepts_a_renamed_repository_only_by_node_id() {
        let renamed = r#"{
          "id":2001,
          "node_id":"R_kgDOExample",
          "name":"knowledge",
          "full_name":"Mockly-Company/knowledge",
          "owner":{"login":"Mockly-Company"},
          "clone_url":"https://github.com/Mockly-Company/knowledge.git",
          "default_branch":"main"
        }"#;
        let transport = RecordingTransport::with_responses(vec![response(200, renamed)]);
        let service = client(SequenceTokenProvider::default(), transport.clone());

        let detail = service
            .resolve_remote_repository(
                "git@github.com:Mockly-Company/mockly-knowledge.git",
                "R_kgDOExample",
            )
            .await
            .unwrap();

        assert_eq!(detail.full_name, "Mockly-Company/knowledge");
        assert_eq!(
            transport.requests()[0].url,
            "https://api.example.test/repos/Mockly-Company/mockly-knowledge"
        );
    }

    #[tokio::test]
    async fn remote_resolution_rejects_a_different_repository_identity() {
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"{
              "id":2002,
              "node_id":"R_other",
              "name":"mockly-knowledge",
              "full_name":"Other/mockly-knowledge",
              "owner":{"login":"Other"},
              "clone_url":"https://github.com/Other/mockly-knowledge.git",
              "default_branch":"main"
            }"#,
        )]);
        let service = client(SequenceTokenProvider::default(), transport);

        let error = service
            .resolve_remote_repository(
                "https://github.com/Mockly-Company/mockly-knowledge.git",
                "R_kgDOExample",
            )
            .await
            .unwrap_err();

        assert_eq!(error.code, ErrorCode::RepositoryRemoteMismatch);
        assert_eq!(error.details["expectedRepositoryId"], "R_kgDOExample");
        assert_eq!(error.details["actualRepositoryId"], "R_other");
    }

    #[tokio::test]
    async fn create_draft_pull_request_sends_the_fixed_payload_and_maps_result() {
        let transport = RecordingTransport::with_responses(vec![response(
            201,
            r#"{"number":18,"html_url":"https://github.com/Mockly-Company/mockly-knowledge/pull/18","draft":true}"#,
        )]);
        let service = client(SequenceTokenProvider::default(), transport.clone());
        let request = DraftPullRequestRequest::initialize_workspace(
            "Mockly-Company/mockly-knowledge",
            "okf/init-workspace",
            "main",
        );

        let pull_request = service.create_draft_pull_request(&request).await.unwrap();

        assert_eq!(pull_request.number, 18);
        let sent = &transport.requests()[0];
        assert_eq!(sent.method, HttpMethod::Post);
        assert_eq!(
            sent.url,
            "https://api.example.test/repos/Mockly-Company/mockly-knowledge/pulls"
        );
        assert_eq!(
            sent.body.as_ref().unwrap()["title"],
            "Initialize OkHub workspace"
        );
        assert_eq!(
            sent.body.as_ref().unwrap()["body"],
            INITIALIZATION_DRAFT_PR_BODY
        );
        assert_eq!(sent.body.as_ref().unwrap()["draft"], true);
    }

    #[tokio::test]
    async fn finds_an_existing_open_initialization_pull_request_without_posting() {
        let transport = RecordingTransport::with_responses(vec![response(
            200,
            r#"[{"number":18,"html_url":"https://github.com/Mockly-Company/mockly-knowledge/pull/18","draft":true}]"#,
        )]);
        let service = client(SequenceTokenProvider::default(), transport.clone());
        let request = DraftPullRequestRequest::initialize_workspace(
            "Mockly-Company/mockly-knowledge",
            "okf/init-workspace",
            "main",
        );

        let pull_request = service
            .find_open_pull_request(&request)
            .await
            .unwrap()
            .unwrap();

        assert_eq!(pull_request.number, 18);
        let sent = &transport.requests()[0];
        assert_eq!(sent.method, HttpMethod::Get);
        assert_eq!(
            sent.url,
            "https://api.example.test/repos/Mockly-Company/mockly-knowledge/pulls?state=open&head=Mockly-Company%3Aokf%2Finit-workspace&base=main"
        );
        assert!(sent.body.is_none());
    }

    #[tokio::test]
    async fn draft_pull_request_maps_every_post_push_failure_and_preserves_the_branch() {
        let cases = [
            (
                response_with_headers(401, &[]),
                ErrorCode::ReauthenticationRequired,
                RecoveryAction::RestartLogin,
            ),
            (
                response_with_headers(403, &[]),
                ErrorCode::GithubPermissionDenied,
                RecoveryAction::ReinstallGithubApp,
            ),
            (
                response_with_headers(404, &[]),
                ErrorCode::GithubPermissionDenied,
                RecoveryAction::ReinstallGithubApp,
            ),
            (
                response_with_headers(403, &[("x-ratelimit-remaining", "0")]),
                ErrorCode::GithubUnavailable,
                RecoveryAction::Retry,
            ),
            (
                response_with_headers(403, &[("retry-after", "60")]),
                ErrorCode::GithubUnavailable,
                RecoveryAction::Retry,
            ),
            (
                response_with_headers(422, &[]),
                ErrorCode::DraftPullRequestFailed,
                RecoveryAction::Retry,
            ),
        ];
        let request = DraftPullRequestRequest::initialize_workspace(
            "Mockly-Company/mockly-knowledge",
            "okf/init-workspace",
            "main",
        );

        for (response, expected_code, expected_recovery) in cases {
            let service = client(
                SequenceTokenProvider::default(),
                RecordingTransport::with_responses(vec![response]),
            );
            let error = service
                .create_draft_pull_request(&request)
                .await
                .unwrap_err();
            assert_eq!(error.code, expected_code);
            assert_eq!(error.recovery, Some(expected_recovery));
            assert_eq!(error.details["branch"], "okf/init-workspace");
        }

        let service = client(
            SequenceTokenProvider::default(),
            RecordingTransport::with_network_failure(),
        );
        let error = service
            .create_draft_pull_request(&request)
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::GithubUnavailable);
        assert_eq!(error.recovery, Some(RecoveryAction::Retry));
        assert_eq!(error.details["branch"], "okf/init-workspace");
    }

    #[tokio::test]
    async fn malformed_draft_pull_request_repository_preserves_the_pushed_branch() {
        let service = client(
            SequenceTokenProvider::default(),
            RecordingTransport::default(),
        );
        let request = DraftPullRequestRequest {
            repository_full_name: "missing-owner-or-name".into(),
            head: "okf/init-workspace".into(),
            base: "main".into(),
            title: "ignored caller title".into(),
            body: "ignored caller body".into(),
        };

        let error = service
            .create_draft_pull_request(&request)
            .await
            .unwrap_err();

        assert_eq!(error.code, ErrorCode::RepositoryRemoteMismatch);
        assert_eq!(error.recovery, Some(RecoveryAction::Retry));
        assert_eq!(error.details["branch"], "okf/init-workspace");
    }

    #[tokio::test]
    async fn transport_failure_is_publicly_retryable_without_transport_details() {
        let service = client(
            SequenceTokenProvider::default(),
            RecordingTransport::with_network_failure(),
        );

        let error = service.current_user().await.unwrap_err();

        assert_eq!(error.code, ErrorCode::GithubUnavailable);
        assert_eq!(error.recovery, Some(RecoveryAction::Retry));
        assert!(error.details.is_empty());
    }

    #[tokio::test]
    async fn planning_pull_request_operations_target_selected_docs_repository() {
        use base64::Engine as _;
        let encoded_md = base64::engine::general_purpose::STANDARD.encode("# 기획안\n\n본문\n");
        let transport = RecordingTransport::with_responses(vec![
            // 1. list_open_pull_requests
            response(
                200,
                r#"[{"number":12,"title":"docs: 기획안 제안","body":"변경 요약","html_url":"https://github.com/Acme-Org/acme-docs/pull/12","draft":false,"updated_at":"2026-11-14T00:00:00Z","user":{"login":"alice"},"head":{"ref":"draft/alice/plan","sha":"headsha123"},"base":{"ref":"main","sha":"basesha000"}}]"#,
            ),
            // 2. get_pull_request
            response(
                200,
                r#"{"number":12,"title":"docs: 기획안 제안","body":"변경 요약","html_url":"https://github.com/Acme-Org/acme-docs/pull/12","draft":false,"mergeable":true,"updated_at":"2026-11-14T00:00:00Z","user":{"login":"alice"},"head":{"ref":"draft/alice/plan","sha":"headsha123"},"base":{"ref":"main","sha":"basesha000"}}"#,
            ),
            // 3. list_pull_request_files
            response(
                200,
                r#"[{"filename":"docs/product/spec.md","status":"modified"},{"filename":"docs/product/spec.html","status":"added"}]"#,
            ),
            // 4. read_repository_text_file_at_ref
            response(
                200,
                &format!(r#"{{"encoding":"base64","content":"{encoded_md}\n"}}"#),
            ),
            // 5. approve_pull_request
            response(200, r#"{"id":99,"state":"APPROVED"}"#),
            // 6. squash_merge_pull_request
            response(200, r#"{"merged":true,"sha":"mergedsha999"}"#),
        ]);
        let service = client(SequenceTokenProvider::default(), transport.clone());

        let prs = service
            .list_open_pull_requests("Acme-Org/acme-docs")
            .await
            .unwrap();
        assert_eq!(prs.len(), 1);
        assert_eq!(prs[0].number, 12);
        assert_eq!(prs[0].author_login, "alice");

        let pr = service
            .get_pull_request("Acme-Org/acme-docs", 12)
            .await
            .unwrap();
        assert_eq!(pr.mergeable, Some(true));
        assert_eq!(pr.head_sha, "headsha123");

        let files = service
            .list_pull_request_files("Acme-Org/acme-docs", 12)
            .await
            .unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].filename, "docs/product/spec.md");

        let md = service
            .read_repository_text_file_at_ref(
                "Acme-Org/acme-docs",
                "docs/product/spec.md",
                "headsha123",
            )
            .await
            .unwrap();
        assert_eq!(md.as_deref(), Some("# 기획안\n\n본문\n"));

        service
            .approve_pull_request("Acme-Org/acme-docs", 12, Some("LGTM"))
            .await
            .unwrap();
        let merged_sha = service
            .squash_merge_pull_request(
                "Acme-Org/acme-docs",
                12,
                Some("docs: 기획안 제안 (#12)"),
                Some("headsha123"),
            )
            .await
            .unwrap();
        assert_eq!(merged_sha.as_deref(), Some("mergedsha999"));

        let urls: Vec<_> = transport
            .requests()
            .into_iter()
            .map(|r| (r.method, r.url))
            .collect();
        assert_eq!(
            urls[0].1,
            "https://api.example.test/repos/Acme-Org/acme-docs/pulls?state=open&per_page=30"
        );
        assert_eq!(urls[4].0, HttpMethod::Post);
        assert_eq!(
            urls[4].1,
            "https://api.example.test/repos/Acme-Org/acme-docs/pulls/12/reviews"
        );
        assert_eq!(urls[5].0, HttpMethod::Put);
        assert_eq!(
            urls[5].1,
            "https://api.example.test/repos/Acme-Org/acme-docs/pulls/12/merge"
        );
    }

    #[tokio::test]
    async fn project_schema_introspection_issue_creation_and_field_updates_are_dynamic() {
        use crate::project_board::model::BoardLayer;

        let schema_json = r#"{"data":{"organization":{"projectV2":{"id":"PVT_acme_9","title":"Acme Roadmap","fields":{"nodes":[
          {"__typename":"ProjectV2SingleSelectField","id":"FLD_status","name":"Status","options":[{"id":"OPT_backlog","name":"Backlog"},{"id":"OPT_progress","name":"In progress"},{"id":"OPT_done","name":"Done"}]},
          {"__typename":"ProjectV2SingleSelectField","id":"FLD_area","name":"영역","options":[{"id":"OPT_plan","name":"기획"},{"id":"OPT_back","name":"백엔드"}]},
          {"__typename":"ProjectV2SingleSelectField","id":"FLD_kind","name":"타입","options":[{"id":"OPT_task","name":"작업"}]}
        ]}}}}}"#;

        let transport = RecordingTransport::with_responses(vec![
            // 1. inspect_project_schema
            response(200, schema_json),
            // 2. repository lookup + labels
            response(
                200,
                r#"{"data":{"repository":{"id":"R_acme_api","labels":{"nodes":[{"id":"LBL_back","name":"layer:backend"}]}}}}"#,
            ),
            // 3. list_project_items_with_fallback (to resolve parent issue #10 even across repos)
            response(
                200,
                r#"{"data":{"organization":{"projectV2":{"items":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"id":"PVTI_10","content":{"__typename":"Issue","id":"I_parent_10","number":10,"title":"[기획] 결제 개편","url":"https://github.com/Acme-Org/acme-docs/issues/10","body":"기획안","repository":{"nameWithOwner":"Acme-Org/acme-docs"},"labels":{"nodes":[]}},"fieldValues":{"nodes":[{"__typename":"ProjectV2ItemFieldSingleSelectValue","name":"Done","field":{"name":"Status"}}]}}]}}}}}"#,
            ),
            // 4. createIssue
            response(
                200,
                r#"{"data":{"createIssue":{"issue":{"id":"I_new_21","number":21,"title":"[백엔드] 결제 API 구현","url":"https://github.com/Acme-Org/acme-api/issues/21"}}}}"#,
            ),
            // 5. addSubIssue
            response(
                200,
                r#"{"data":{"addSubIssue":{"issue":{"id":"I_parent_10"},"subIssue":{"id":"I_new_21"}}}}"#,
            ),
            // 6. addProjectV2ItemById
            response(
                200,
                r#"{"data":{"addProjectV2ItemById":{"item":{"id":"PVTI_21"}}}}"#,
            ),
            // 7..9. Status + 영역 + 타입 updates
            response(
                200,
                r#"{"data":{"updateProjectV2ItemFieldValue":{"projectV2Item":{"id":"PVTI_21"}}}}"#,
            ),
            response(
                200,
                r#"{"data":{"updateProjectV2ItemFieldValue":{"projectV2Item":{"id":"PVTI_21"}}}}"#,
            ),
            response(
                200,
                r#"{"data":{"updateProjectV2ItemFieldValue":{"projectV2Item":{"id":"PVTI_21"}}}}"#,
            ),
            // 10. update_project_item_fields -> inspect_project_schema
            response(200, schema_json),
            // 11. update_project_item_fields -> list_project_items
            response(
                200,
                r#"{"data":{"organization":{"projectV2":{"items":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"id":"PVTI_21","content":{"__typename":"Issue","id":"I_new_21","number":21,"title":"[백엔드] 결제 API 구현","url":"https://github.com/Acme-Org/acme-api/issues/21","body":"이전 단계: #10","repository":{"nameWithOwner":"Acme-Org/acme-api"},"labels":{"nodes":[]}},"fieldValues":{"nodes":[{"__typename":"ProjectV2ItemFieldSingleSelectValue","name":"Backlog","field":{"name":"Status"}}]}}]}}}}}"#,
            ),
            // 12. update Status -> In progress
            response(
                200,
                r#"{"data":{"updateProjectV2ItemFieldValue":{"projectV2Item":{"id":"PVTI_21"}}}}"#,
            ),
        ]);
        let service = client(SequenceTokenProvider::default(), transport.clone());

        let created = service
            .create_project_issue(&CreateProjectIssueInput {
                project_scope: ProjectOwnerScope::Organization,
                project_owner: "Acme-Org".to_owned(),
                project_number: 9,
                repository_full_name: "Acme-Org/acme-api".to_owned(),
                title: "[백엔드] 결제 API 구현".to_owned(),
                body: "이전 단계: #10\n\n상세 스펙".to_owned(),
                layer: Some(BoardLayer::Backend),
                status: Some(BoardStatus::Backlog),
                kind: Some("작업".to_owned()),
                priority: None,
                parent_issue_number: Some(10),
                parent_issue_repository: None,
                assignees: Vec::new(),
            })
            .await
            .unwrap();

        assert_eq!(created.number, 21);
        assert_eq!(created.item_id, "PVTI_21");
        assert_eq!(created.repository_full_name, "Acme-Org/acme-api");

        let updated = service
            .update_project_item_fields(&UpdateProjectItemInput {
                project_scope: ProjectOwnerScope::Organization,
                project_owner: "Acme-Org".to_owned(),
                project_number: 9,
                issue_number: 21,
                repository_full_name: Some("Acme-Org/acme-api".to_owned()),
                status: Some(BoardStatus::InProgress),
                layer: None,
                kind: None,
                priority: None,
            })
            .await
            .unwrap();

        assert_eq!(updated.number, 21);
        assert_eq!(updated.status.as_deref(), Some("In progress"));

        let bodies: Vec<String> = transport
            .requests()
            .into_iter()
            .map(|r| r.body.unwrap().to_string())
            .collect();
        assert!(bodies[3].contains("\"LBL_back\""));
        assert!(bodies[4].contains("\"I_parent_10\""));
        assert!(bodies[6].contains("\"OPT_backlog\""));
        assert!(bodies[7].contains("\"OPT_back\""));
        assert!(bodies[8].contains("\"OPT_task\""));
        assert!(bodies[11].contains("\"OPT_progress\""));
    }

    #[tokio::test]
    async fn project_items_include_assignees_timestamps_and_recent_merged_prs() {
        let transport = RecordingTransport::with_responses(vec![
            response(
                200,
                r#"{"data":{"organization":{"projectV2":{"items":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"id":"PVTI_1","content":{"__typename":"Issue","id":"I_1","number":74,"title":"[프론트엔드] 대시보드","url":"https://github.com/Acme-Org/acme-web/issues/74","body":"본문","createdAt":"2026-11-10T01:00:00Z","updatedAt":"2026-11-14T02:00:00Z","repository":{"nameWithOwner":"Acme-Org/acme-web"},"labels":{"nodes":[{"name":"frontend"}]},"assignees":{"nodes":[{"login":"YoonDongGeun","avatarUrl":"https://avatars.githubusercontent.com/u/1?v=4","name":"DongGeun Yoon"}]},"subIssues":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}},"fieldValues":{"nodes":[{"__typename":"ProjectV2ItemFieldSingleSelectValue","name":"Ready","field":{"name":"Status"}}]}}]}}}}}"#,
            ),
            response(
                200,
                r###"[
                    {"number":16,"title":"docs: 대시보드 설계","body":"## 이번 변경 요약\n- `내 대시보드` 화면 명세 추가\n","html_url":"https://github.com/Acme-Org/acme-docs/pull/16","draft":false,"updated_at":"2026-11-14T05:00:00Z","merged_at":"2026-11-14T05:00:00Z","user":{"login":"alice"},"head":{"ref":"docs/dashboard","sha":"sha16"},"base":{"ref":"main","sha":"sha0"}},
                    {"number":15,"title":"docs: 닫힌 초안","body":"","html_url":"https://github.com/Acme-Org/acme-docs/pull/15","draft":true,"updated_at":"2026-11-14T04:00:00Z","merged_at":null,"user":{"login":"alice"},"head":{"ref":"docs/closed","sha":"sha15"},"base":{"ref":"main","sha":"sha0"}},
                    {"number":10,"title":"docs: 2주전 머지","body":"## 이번 변경 요약\n- 예전 변경\n","html_url":"https://github.com/Acme-Org/acme-docs/pull/10","draft":false,"updated_at":"2026-10-20T05:00:00Z","merged_at":"2026-10-20T05:00:00Z","user":{"login":"alice"},"head":{"ref":"docs/old","sha":"sha10"},"base":{"ref":"main","sha":"sha0"}}
                ]"###,
            ),
        ]);
        let service = client(SequenceTokenProvider::default(), transport.clone());

        let (items, _, _) = service
            .list_project_items(ProjectOwnerScope::Organization, "Acme-Org", 1)
            .await
            .unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].created_at.as_deref(), Some("2026-11-10T01:00:00Z"));
        assert_eq!(items[0].updated_at.as_deref(), Some("2026-11-14T02:00:00Z"));
        assert_eq!(items[0].assignees.len(), 1);
        assert_eq!(items[0].assignees[0].login, "YoonDongGeun");
        assert_eq!(
            items[0].assignees[0].avatar_url.as_deref(),
            Some("https://avatars.githubusercontent.com/u/1?v=4")
        );
        assert_eq!(items[0].assignees[0].name.as_deref(), Some("DongGeun Yoon"));

        let cutoff = time::OffsetDateTime::parse(
            "2026-11-07T00:00:00Z",
            &time::format_description::well_known::Rfc3339,
        )
        .unwrap()
        .unix_timestamp();
        let merged = service
            .list_recent_merged_pull_requests("Acme-Org/acme-docs", cutoff)
            .await
            .unwrap();
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].number, 16);
        assert_eq!(merged[0].merged_at.as_deref(), Some("2026-11-14T05:00:00Z"));
    }

    #[tokio::test]
    async fn list_recent_merged_pull_requests_paginates_past_100_items_until_cutoff() {
        let mut page1 = Vec::new();
        for n in 2..=101 {
            page1.push(serde_json::json!({
                "number": n,
                "title": format!("docs: closed #{n}"),
                "body": "",
                "html_url": format!("https://github.com/Acme-Org/acme-docs/pull/{n}"),
                "draft": false,
                "updated_at": "2026-11-14T01:00:00Z",
                "merged_at": null,
                "user": { "login": "alice" },
                "head": { "ref": "docs/a", "sha": "sha" },
                "base": { "ref": "main", "sha": "base" }
            }));
        }
        let page2 = serde_json::json!([
            {
                "number": 201,
                "title": "docs: 2페이지 최근 머지",
                "body": "## 이번 변경 요약\n- 페이지2\n",
                "html_url": "https://github.com/Acme-Org/acme-docs/pull/201",
                "draft": false,
                "updated_at": "2026-11-10T01:00:00Z",
                "merged_at": "2026-11-10T01:00:00Z",
                "user": { "login": "alice" },
                "head": { "ref": "docs/p2", "sha": "sha201" },
                "base": { "ref": "main", "sha": "base" }
            },
            {
                "number": 10,
                "title": "docs: cutoff 이전",
                "body": "",
                "html_url": "https://github.com/Acme-Org/acme-docs/pull/10",
                "draft": false,
                "updated_at": "2026-10-20T05:00:00Z",
                "merged_at": "2026-10-20T05:00:00Z",
                "user": { "login": "alice" },
                "head": { "ref": "docs/old", "sha": "sha10" },
                "base": { "ref": "main", "sha": "base" }
            }
        ]);

        let transport = RecordingTransport::with_responses(vec![
            response(200, &serde_json::to_string(&page1).unwrap()),
            response(200, &page2.to_string()),
        ]);
        let service = client(SequenceTokenProvider::default(), transport.clone());

        let cutoff = time::OffsetDateTime::parse(
            "2026-11-07T00:00:00Z",
            &time::format_description::well_known::Rfc3339,
        )
        .unwrap()
        .unix_timestamp();
        let merged = service
            .list_recent_merged_pull_requests("Acme-Org/acme-docs", cutoff)
            .await
            .unwrap();
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].number, 201);
        let reqs = transport.requests();
        assert_eq!(reqs.len(), 2);
        assert!(reqs[0].url.contains("per_page=100") && reqs[0].url.contains("page=1"));
        assert!(reqs[1].url.contains("per_page=100") && reqs[1].url.contains("page=2"));
    }

    #[tokio::test]
    async fn viewer_can_push_repository_checks_rest_permissions_and_graphql_fallback() {
        let transport = RecordingTransport::with_responses(vec![
            response(
                200,
                r#"{"node_id":"R_1","name":"docs","full_name":"Acme-Org/docs","owner":{"login":"Acme-Org"},"default_branch":"main","clone_url":"https://github.com/Acme-Org/docs.git","permissions":{"admin":false,"maintain":false,"push":true,"triage":true,"pull":true}}"#,
            ),
            response(
                200,
                r#"{"node_id":"R_2","name":"readonly","full_name":"Acme-Org/readonly","owner":{"login":"Acme-Org"},"default_branch":"main","clone_url":"https://github.com/Acme-Org/readonly.git","permissions":{"admin":false,"maintain":false,"push":false,"triage":false,"pull":true}}"#,
            ),
            response(
                200,
                r#"{"node_id":"R_3","name":"fallback","full_name":"Acme-Org/fallback","owner":{"login":"Acme-Org"},"default_branch":"main","clone_url":"https://github.com/Acme-Org/fallback.git"}"#,
            ),
            response(
                200,
                r#"{"data":{"repository":{"viewerPermission":"WRITE"}}}"#,
            ),
        ]);
        let service = client(SequenceTokenProvider::default(), transport);

        assert!(service
            .viewer_can_push_repository("Acme-Org/docs")
            .await
            .unwrap());
        assert!(!service
            .viewer_can_push_repository("Acme-Org/readonly")
            .await
            .unwrap());
        assert!(service
            .viewer_can_push_repository("Acme-Org/fallback")
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn list_assignable_team_members_combines_repo_assignees_and_org_members_and_enriches_names(
    ) {
        let transport = RecordingTransport::with_responses(vec![
            // GET /repos/Acme-Org/docs/assignees?per_page=100&page=1
            response(
                200,
                r#"[
                    {"login":"bob","node_id":"U_bob","avatar_url":"https://avatars.example/bob","type":"User"},
                    {"login":"dependabot[bot]","node_id":"B_1","avatar_url":"https://avatars.example/bot","type":"Bot"}
                ]"#,
            ),
            // GET /orgs/Acme-Org/members?per_page=100&page=1
            response(
                200,
                r#"[
                    {"login":"alice","node_id":"U_alice","avatar_url":"https://avatars.example/alice","type":"User"},
                    {"login":"Bob","node_id":"U_bob","avatar_url":"https://avatars.example/bob","type":"User"}
                ]"#,
            ),
            // GraphQL nodes(ids) enrichment
            response(
                200,
                r#"{"data":{"nodes":[
                    {"login":"bob","name":"밥","avatarUrl":"https://avatars.example/bob-hd"},
                    {"login":"alice","name":"가람","avatarUrl":"https://avatars.example/alice"}
                ]}}"#,
            ),
        ]);
        let service = client(SequenceTokenProvider::default(), transport.clone());

        let members = service
            .list_assignable_team_members(&["Acme-Org/docs".into()], Some("Acme-Org"))
            .await
            .unwrap();

        assert_eq!(members.len(), 2);
        // Sorted by name ("가람" < "밥")
        assert_eq!(members[0].login, "alice");
        assert_eq!(members[0].name.as_deref(), Some("가람"));
        assert_eq!(members[1].login, "bob");
        assert_eq!(members[1].name.as_deref(), Some("밥"));
        assert_eq!(
            members[1].avatar_url.as_deref(),
            Some("https://avatars.example/bob-hd")
        );

        let reqs = transport.requests();
        assert_eq!(reqs.len(), 3);
        assert!(reqs[0].url.contains("/repos/Acme-Org/docs/assignees"));
        assert!(reqs[1].url.contains("/orgs/Acme-Org/members"));
        assert!(reqs[2].url.ends_with("/graphql"));
    }

    #[tokio::test]
    async fn add_issue_assignees_posts_logins_and_returns_updated_assignees() {
        let transport = RecordingTransport::with_responses(vec![response(
            201,
            r#"{"assignees":[{"login":"YoonCarrot","avatar_url":"https://avatars.example/yc"}]}"#,
        )]);
        let service = client(SequenceTokenProvider::default(), transport.clone());

        let updated = service
            .add_issue_assignees("Acme-Org/acme-web", 77, &["YoonCarrot".into()])
            .await
            .unwrap();

        assert_eq!(updated.len(), 1);
        assert_eq!(updated[0].login, "YoonCarrot");
        let reqs = transport.requests();
        assert_eq!(reqs[0].method, HttpMethod::Post);
        assert_eq!(
            reqs[0].url,
            "https://api.example.test/repos/Acme-Org/acme-web/issues/77/assignees"
        );
        assert_eq!(
            reqs[0].body,
            Some(serde_json::json!({ "assignees": ["YoonCarrot"] }))
        );
    }

    #[tokio::test]
    async fn add_issue_assignees_rejects_empty_logins_without_network_call() {
        let transport = RecordingTransport::with_responses(Vec::new());
        let service = client(SequenceTokenProvider::default(), transport.clone());

        let err = service
            .add_issue_assignees("Acme-Org/acme-web", 77, &["  ".into(), "@".into()])
            .await
            .unwrap_err();

        assert_eq!(err.code, ErrorCode::WorkspaceInvalid);
        assert!(transport.requests().is_empty());
    }

    #[tokio::test]
    async fn update_issue_patches_fields_and_create_comment_posts_body() {
        let transport = RecordingTransport::with_responses(vec![
            response(
                200,
                r#"{"number":77,"title":"새 제목","html_url":"https://github.com/Acme-Org/acme-web/issues/77","state":"closed"}"#,
            ),
            response(
                201,
                r#"{"id":501,"html_url":"https://github.com/Acme-Org/acme-web/issues/77#issuecomment-501","body":"검토 코멘트"}"#,
            ),
        ]);
        let service = client(SequenceTokenProvider::default(), transport.clone());

        let updated = service
            .update_issue(
                "Acme-Org/acme-web",
                77,
                Some("새 제목"),
                Some("수정 본문"),
                Some("closed"),
            )
            .await
            .unwrap();
        assert_eq!(updated.number, 77);
        assert_eq!(updated.title, "새 제목");
        assert_eq!(updated.state, "closed");

        let commented = service
            .create_issue_comment("Acme-Org/acme-web", 77, "  검토 코멘트  ")
            .await
            .unwrap();
        assert_eq!(commented.id, 501);
        assert_eq!(commented.body, "검토 코멘트");

        let empty_patch_err = service
            .update_issue("Acme-Org/acme-web", 77, None, Some("   "), None)
            .await
            .unwrap_err();
        assert_eq!(empty_patch_err.code, ErrorCode::WorkspaceInvalid);

        let reqs = transport.requests();
        assert_eq!(reqs.len(), 2);
        assert_eq!(reqs[0].method, HttpMethod::Patch);
        assert_eq!(
            reqs[0].url,
            "https://api.example.test/repos/Acme-Org/acme-web/issues/77"
        );
        assert_eq!(
            reqs[0].body,
            Some(serde_json::json!({
                "title": "새 제목",
                "body": "수정 본문",
                "state": "closed"
            }))
        );
        assert_eq!(reqs[1].method, HttpMethod::Post);
        assert_eq!(
            reqs[1].url,
            "https://api.example.test/repos/Acme-Org/acme-web/issues/77/comments"
        );
        assert_eq!(
            reqs[1].body,
            Some(serde_json::json!({ "body": "검토 코멘트" }))
        );
    }

    #[tokio::test]
    async fn set_issue_assignees_replaces_and_clears_via_patch() {
        let transport = RecordingTransport::with_responses(vec![
            response(
                200,
                r#"{"assignees":[{"login":"KANCHOEUN","avatar_url":null}]}"#,
            ),
            response(200, r#"{"assignees":[]}"#),
        ]);
        let service = client(SequenceTokenProvider::default(), transport.clone());

        let replaced = service
            .set_issue_assignees(
                "Acme-Org/acme-web",
                77,
                &[" @KANCHOEUN ".into(), "kanchoeun".into()],
            )
            .await
            .unwrap();
        assert_eq!(replaced.len(), 1);
        assert_eq!(replaced[0].login, "KANCHOEUN");

        let cleared = service
            .set_issue_assignees("Acme-Org/acme-web", 77, &[])
            .await
            .unwrap();
        assert!(cleared.is_empty());

        let reqs = transport.requests();
        assert_eq!(reqs.len(), 2);
        assert_eq!(reqs[0].method, HttpMethod::Patch);
        assert_eq!(
            reqs[0].body,
            Some(serde_json::json!({ "assignees": ["KANCHOEUN"] }))
        );
        assert_eq!(reqs[1].method, HttpMethod::Patch);
        assert_eq!(reqs[1].body, Some(serde_json::json!({ "assignees": [] })));
    }
}

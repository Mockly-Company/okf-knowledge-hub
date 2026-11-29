pub mod cli;
pub mod context_pack;
pub mod doc_validator;
pub mod mcp;
mod mcp_board;
#[cfg(test)]
mod mcp_document_tests;
mod mcp_documents;
mod mcp_paging;
mod mcp_pr;
#[cfg(test)]
mod mcp_registered_tests;
mod mcp_rules;
mod mcp_sdk;
mod mcp_sources;
mod mcp_workspace;
mod mcp_write;
pub use mcp_workspace::inspect_shared_workspace_definition;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::{Arc, Mutex};

use secrecy::SecretString;
use serde::Serialize;

use crate::auth::keyring_store::KeyringCredentialStore;
use crate::auth::ports::{NoopAuthEvents, SystemClock, TokioDelay};
use crate::auth::reqwest_api::ReqwestDeviceFlowApi;
use crate::auth::service::AuthService;
use crate::automation::context_pack::{
    assemble_issue_context_pack, compute_ready_board_items, map_item_layer, map_item_status,
    IssueContextPack, ReadyBoardItem,
};
use crate::automation::doc_validator::{
    update_doc_impl_status, AutomationDocDetail, AutomationDocEntry, DocImplStatusUpdateResult,
    DocValidationReport,
};
use crate::commands::code_repositories::resolve_code_repositories_for_workspace;
use crate::error::{AppError, ErrorCode, RecoveryAction};
use crate::github::model::{
    BoardAssignee, CreateProjectIssueInput, CreatePullRequestInput, CreatedIssueComment,
    CreatedProjectIssue, DocsPullRequestSummary, GithubProjectItem, GithubProjectSchema,
    UpdateProjectItemInput, UpdatedIssue, UpdatedProjectItem,
};
use crate::github::GithubService;
use crate::project_board::model::{parse_project_url, BoardLayer, BoardStatus, ProjectOwnerScope};
use crate::repository::managed::managed_clone_dir;
use crate::settings::ai_runner::{
    ActiveProjectRuleInfo, ActiveWorkspaceAiContext, LinkedCodeRepoRuleInfo,
};
use crate::settings::service::{LocalSettingsService, LocalSettingsStore, DISPLAY_DENSITY_KEY};
use crate::settings::store_adapter::SETTINGS_FILE_NAME;
use crate::workspace::model::{WorkspaceAssignees, WorkspaceConfigV1};

const APP_IDENTIFIER: &str = "com.okhub.desktop";

#[derive(Debug, Clone, Default)]
pub struct AutomationOverrides {
    pub app_data_dir: Option<PathBuf>,
    pub workspace_id: Option<String>,
    pub workspace_dir: Option<PathBuf>,
    pub docs_repo: Option<String>,
    pub project_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationConnectedWorkspaceSummary {
    pub id: String,
    pub title: String,
    pub active: bool,
    pub docs_repository_full_name: Option<String>,
    pub project: Option<AutomationProjectSummary>,
    pub project_url: Option<String>,
    pub workspace_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveAutomationContextSummary {
    pub app_data_dir: String,
    pub workspace_dir: Option<String>,
    pub docs_root: String,
    pub workspace_title: Option<String>,
    pub docs_repository_full_name: Option<String>,
    pub project: Option<AutomationProjectSummary>,
    pub code_repositories: Vec<AutomationCodeRepoSummary>,
    pub rules: String,
    pub rule_sources: Vec<mcp_rules::RuleSource>,
    pub rule_warnings: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignees: Option<WorkspaceAssignees>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub connected_workspaces: Vec<AutomationConnectedWorkspaceSummary>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatedBoardIssueResult {
    pub issue_number: u64,
    pub repository_full_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_issue: Option<UpdatedIssue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_comment: Option<CreatedIssueComment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignees: Option<Vec<BoardAssignee>>,
}

#[derive(Debug, Clone)]
pub struct BacklogTreeItemInput {
    pub repository_full_name: Option<String>,
    pub title: String,
    pub body: String,
    pub layer: Option<BoardLayer>,
    pub status: Option<BoardStatus>,
    pub kind: Option<String>,
    pub priority: Option<String>,
    pub parent_issue_number: Option<u64>,
    pub parent_issue_repository: Option<String>,
    pub parent_batch_index: Option<usize>,
    pub depends_on: Option<u64>,
    pub depends_on_batch_index: Option<usize>,
    pub assignees: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationProjectSummary {
    pub id: String,
    pub owner: String,
    pub number: u64,
    pub title: String,
    pub scope: ProjectOwnerScope,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationCodeRepoSummary {
    pub key: String,
    pub label: String,
    pub full_name: String,
    pub local_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApproveMergeOutcome {
    pub number: u64,
    pub repository_full_name: String,
    pub approved: bool,
    pub merged: bool,
    pub merge_commit_sha: Option<String>,
}

pub struct JsonFileSettingsStore {
    path: PathBuf,
    lock: Mutex<()>,
}

impl JsonFileSettingsStore {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            lock: Mutex::new(()),
        }
    }

    fn read_map(&self) -> Result<BTreeMap<String, serde_json::Value>, AppError> {
        if !self.path.exists() {
            return Ok(BTreeMap::new());
        }
        let raw = fs::read_to_string(&self.path).map_err(|err| {
            AppError::new(
                ErrorCode::LocalSettingsUnavailable,
                "OkHub 로컬 설정 파일을 읽을 수 없습니다.",
            )
            .with_detail("reason", err.to_string())
        })?;
        if raw.trim().is_empty() {
            return Ok(BTreeMap::new());
        }
        serde_json::from_str(&raw).map_err(|err| {
            AppError::new(
                ErrorCode::LocalSettingsUnavailable,
                "OkHub 로컬 설정 JSON 형식이 올바르지 않습니다.",
            )
            .with_detail("reason", err.to_string())
        })
    }

    fn write_map(&self, map: &BTreeMap<String, serde_json::Value>) -> Result<(), AppError> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                AppError::new(
                    ErrorCode::LocalSettingsUnavailable,
                    "로컬 설정 폴더를 생성할 수 없습니다.",
                )
                .with_detail("reason", err.to_string())
            })?;
        }
        let encoded = serde_json::to_string_pretty(map).map_err(|err| {
            AppError::new(
                ErrorCode::LocalSettingsUnavailable,
                "로컬 설정을 직렬화할 수 없습니다.",
            )
            .with_detail("reason", err.to_string())
        })?;
        fs::write(&self.path, encoded).map_err(|err| {
            AppError::new(
                ErrorCode::LocalSettingsUnavailable,
                "로컬 설정 파일을 저장할 수 없습니다.",
            )
            .with_detail("reason", err.to_string())
        })
    }
}

impl LocalSettingsStore for JsonFileSettingsStore {
    fn read(&self, key: &str) -> Result<Option<String>, AppError> {
        let _guard = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let map = self.read_map()?;
        match map.get(key) {
            None => Ok(None),
            Some(serde_json::Value::String(value)) => Ok(Some(value.clone())),
            Some(_) if key == DISPLAY_DENSITY_KEY => Ok(None),
            Some(_) => Ok(None),
        }
    }

    fn write(&self, key: &str, value: &str) -> Result<(), AppError> {
        let _guard = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut map = self.read_map()?;
        map.insert(key.to_owned(), serde_json::Value::String(value.to_owned()));
        self.write_map(&map)
    }

    fn remove(&self, key: &str) -> Result<(), AppError> {
        let _guard = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut map = self.read_map()?;
        map.remove(key);
        self.write_map(&map)
    }
}

pub fn default_app_data_dir() -> PathBuf {
    if let Some(override_dir) = std::env::var_os("OKHUB_APP_DATA_DIR")
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
    {
        return override_dir;
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            return PathBuf::from(appdata).join(APP_IDENTIFIER);
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join(APP_IDENTIFIER);
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME") {
            return PathBuf::from(xdg).join(APP_IDENTIFIER);
        }
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home)
                .join(".local")
                .join("share")
                .join(APP_IDENTIFIER);
        }
    }
    std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join(".okhub-data")
}

pub struct AutomationRuntime {
    mcp_workspace_id: String,
    mcp_target_fingerprint: String,
    mcp_document_roots: Option<Vec<String>>,
    mcp_document_scopes: Option<Vec<crate::workspace::model::DocumentRepository>>,
    mcp_remote_rules: Option<(String, String)>,
    mcp_projects: Vec<AutomationProjectSummary>,
    app_data_dir: PathBuf,
    workspace_dir: Option<PathBuf>,
    docs_root_rel: String,
    active_project: Option<AutomationProjectSummary>,
    ai_context: ActiveWorkspaceAiContext,
    #[cfg(test)]
    test_github: Option<GithubService>,
    connected_workspaces: Vec<AutomationConnectedWorkspaceSummary>,
}

impl AutomationRuntime {
    pub fn load(overrides: &AutomationOverrides) -> Result<Self, AppError> {
        let app_data_dir = overrides
            .app_data_dir
            .clone()
            .unwrap_or_else(default_app_data_dir);
        let settings = LocalSettingsService::new(JsonFileSettingsStore::new(
            app_data_dir.join(SETTINGS_FILE_NAME),
        ));

        let env_workspace_dir = std::env::var("OKHUB_WORKSPACE_DIR")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let env_docs_repo = std::env::var("OKHUB_DOCS_REPO")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let env_project_url = std::env::var("OKHUB_PROJECT_URL")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());

        let mcp_explicit_target = overrides.workspace_dir.is_some()
            || overrides.docs_repo.is_some()
            || overrides.project_url.is_some()
            || env_workspace_dir.is_some()
            || env_docs_repo.is_some()
            || env_project_url.is_some();

        let requested_workspace_id = overrides
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        use crate::settings::workspace_registry::RegistrationLookup;
        let registry = settings.workspace_registry();
        let registered_default = registry
            .snapshot()?
            .active_workspace_id
            .map(|id| id.to_string());
        let candidate = requested_workspace_id.or(if mcp_explicit_target {
            None
        } else {
            registered_default.as_deref()
        });
        if let Some(id) = candidate {
            match registry.lookup_id(id)? {
                RegistrationLookup::Registered(entry) => {
                    // Resolve actual targets per call. Never borrow the current clone,
                    // legacy Project, or local YAML while bootstrapping a registration.
                    return Ok(Self {
                        mcp_workspace_id: entry.workspace_id.to_string(),
                        mcp_target_fingerprint: String::new(),
                        mcp_document_roots: None,
                        mcp_document_scopes: None,
                        mcp_remote_rules: None,
                        mcp_projects: vec![],
                        app_data_dir,
                        workspace_dir: None,
                        docs_root_rel: String::new(),
                        active_project: None,
                        ai_context: ActiveWorkspaceAiContext {
                            workspace_title: None,
                            docs_repository_full_name: None,
                            project: None,
                            code_repositories: vec![],
                            current_user_login: None,
                            assignees: None,
                        },
                        connected_workspaces: vec![],
                        #[cfg(test)]
                        test_github: None,
                    });
                }
                RegistrationLookup::Removed => {
                    return Err(AppError::new(
                        ErrorCode::WorkspaceMissing,
                        "해제된 워크스페이스입니다.",
                    ))
                }
                RegistrationLookup::Unregistered => {}
            }
        }
        let all_hub_workspaces = settings
            // The shared registry above is authoritative and fail-closed.
            // Malformed optional legacy records must not prevent explicit launches.
            .load_hub_workspaces()
            .unwrap_or_default()
            .into_iter()
            .map(|workspace| {
                registry
                    .lookup_id(&workspace.id)
                    .map(|lookup| (workspace, lookup))
            })
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .filter_map(|(workspace, lookup)| {
                matches!(lookup, RegistrationLookup::Unregistered).then_some(workspace)
            })
            .collect::<Vec<_>>();
        let active_hub_workspace_id = settings.load_active_hub_workspace_id().ok().flatten();

        let selected_hub_workspace = if let Some(target_id) = requested_workspace_id {
            let matched = all_hub_workspaces
                .iter()
                .find(|ws| ws.id == target_id)
                .cloned()
                .ok_or_else(|| {
                    AppError::new(
                        ErrorCode::WorkspaceInvalid,
                        format!(
                            "지정한 워크스페이스 ID(`{target_id}`)를 OkHub 앱 설정에서 찾을 수 없습니다."
                        ),
                    )
                })?;
            Some(matched)
        } else {
            all_hub_workspaces
                .iter()
                .find(|workspace| Some(&workspace.id) == active_hub_workspace_id.as_ref())
                .cloned()
        };

        let connected_workspaces: Vec<AutomationConnectedWorkspaceSummary> = all_hub_workspaces
            .iter()
            .map(|ws| {
                let project = ws.project.as_ref().map(|proj| AutomationProjectSummary {
                    id: proj.id.clone(),
                    owner: proj.owner.clone(),
                    number: proj.number,
                    title: proj.title.clone(),
                    scope: proj.scope,
                });
                let project_url = ws
                    .project
                    .as_ref()
                    .and_then(|proj| format_project_url(proj.scope, &proj.owner, proj.number));
                let ws_dir = ws
                    .docs_repository
                    .as_ref()
                    .and_then(|repo| managed_clone_dir(&app_data_dir, &repo.full_name).ok())
                    .filter(|dir| dir.exists())
                    .map(|dir| dir.display().to_string());
                AutomationConnectedWorkspaceSummary {
                    id: ws.id.clone(),
                    title: ws.title.clone(),
                    active: active_hub_workspace_id.as_deref() == Some(ws.id.as_str()),
                    docs_repository_full_name: ws
                        .docs_repository
                        .as_ref()
                        .map(|repo| repo.full_name.clone()),
                    project,
                    project_url,
                    workspace_dir: ws_dir,
                }
            })
            .collect();

        let active_linked_project = settings.load_active_project().ok().flatten();
        let current_workspace = settings.load_current().ok().flatten();

        let managed_clone_dir_candidate = selected_hub_workspace
            .as_ref()
            .and_then(|ws| ws.docs_repository.as_ref())
            .and_then(|repo| managed_clone_dir(&app_data_dir, &repo.full_name).ok());
        // `workspaceId`가 명시적으로 지정된 경우 다른 저장소의 CWD보다 선택한 워크스페이스 폴더를 우선한다.
        let cwd_candidate = if requested_workspace_id.is_some() {
            None
        } else {
            std::env::current_dir().ok()
        };
        let workspace_dir = resolve_workspace_dir_priority(
            overrides.workspace_dir.clone(),
            env_workspace_dir,
            cwd_candidate,
            managed_clone_dir_candidate,
            current_workspace.as_ref().map(|ws| ws.path.clone()),
        );

        let mut docs_root_rel = "docs".to_owned();
        let mut workspace_title = selected_hub_workspace.as_ref().map(|ws| ws.title.clone());
        let docs_repository_full_name = overrides
            .docs_repo
            .clone()
            .or(env_docs_repo)
            .or_else(|| {
                selected_hub_workspace
                    .as_ref()
                    .and_then(|ws| ws.docs_repository.as_ref())
                    .map(|repo| repo.full_name.clone())
            })
            .or_else(|| {
                current_workspace
                    .as_ref()
                    .and_then(|ws| ws.repository.as_ref())
                    .map(|repo| repo.full_name.clone())
            });

        let mut active_project = overrides
            .project_url
            .as_deref()
            .or(env_project_url.as_deref())
            .and_then(|url| parse_project_url(url).ok())
            .map(|parsed| AutomationProjectSummary {
                id: String::new(),
                owner: parsed.owner,
                number: parsed.number,
                title: String::new(),
                scope: parsed.scope,
            })
            .or_else(|| {
                selected_hub_workspace
                    .as_ref()
                    .and_then(|ws| ws.project.as_ref())
                    .map(|proj| AutomationProjectSummary {
                        id: proj.id.clone(),
                        owner: proj.owner.clone(),
                        number: proj.number,
                        title: proj.title.clone(),
                        scope: proj.scope,
                    })
            })
            .or_else(|| {
                if requested_workspace_id.is_none() {
                    active_linked_project.map(|proj| AutomationProjectSummary {
                        id: proj.id,
                        owner: proj.owner,
                        number: proj.number,
                        title: proj.title,
                        scope: proj.scope,
                    })
                } else {
                    None
                }
            });

        let mut code_repositories = Vec::new();
        let mut assignees: Option<WorkspaceAssignees> = None;

        if let Some(root) = workspace_dir.as_deref() {
            if let Ok(raw_cfg) = fs::read_to_string(root.join(".okf").join("workspace.yml")) {
                if let Ok(cfg) = serde_yaml_ng::from_str::<WorkspaceConfigV1>(&raw_cfg) {
                    if let Some(first_root) = cfg.documents.roots.first() {
                        if !first_root.path.trim().is_empty() {
                            docs_root_rel = first_root.path.trim().to_owned();
                        }
                    }
                    if workspace_title.is_none() {
                        workspace_title = Some(cfg.workspace.name.clone());
                    }
                    if active_project.is_none() {
                        if let Some(proj) = cfg.github.as_ref().and_then(|g| g.active_project()) {
                            active_project = Some(AutomationProjectSummary {
                                id: proj.id,
                                owner: proj.owner,
                                number: proj.number,
                                title: String::new(),
                                scope: proj.scope.unwrap_or(ProjectOwnerScope::Organization),
                            });
                        }
                    }
                    assignees = cfg
                        .assignees
                        .map(|raw| raw.normalized())
                        .filter(|norm| !norm.is_empty());
                }
            }
            if let Ok(resolved) = resolve_code_repositories_for_workspace(&settings, root) {
                for repo in resolved {
                    code_repositories.push(LinkedCodeRepoRuleInfo {
                        key: repo.key,
                        label: repo.label,
                        full_name: repo.full_name,
                        local_path: repo.local_path,
                    });
                }
            }
        }

        let ai_context = ActiveWorkspaceAiContext {
            workspace_title,
            docs_repository_full_name,
            project: active_project.as_ref().map(|proj| ActiveProjectRuleInfo {
                id: proj.id.clone(),
                owner: proj.owner.clone(),
                number: proj.number,
                title: proj.title.clone(),
                scope: match proj.scope {
                    ProjectOwnerScope::Organization => "organization".to_owned(),
                    ProjectOwnerScope::User => "user".to_owned(),
                },
            }),
            code_repositories,
            assignees,
            current_user_login: None,
        };

        let mcp_workspace_id = selected_hub_workspace
            .as_ref()
            .filter(|_| !mcp_explicit_target)
            .map(|workspace| workspace.id.clone())
            .unwrap_or_else(|| mcp_workspace::launch_id(&workspace_dir, &ai_context));

        Ok(Self {
            mcp_projects: active_project.clone().into_iter().collect(),
            mcp_document_roots: None,
            mcp_document_scopes: None,
            mcp_remote_rules: None,
            mcp_target_fingerprint: mcp_workspace_id.clone(),
            mcp_workspace_id,
            app_data_dir,
            workspace_dir,
            docs_root_rel,
            active_project,
            ai_context,
            #[cfg(test)]
            test_github: None,
            connected_workspaces,
        })
    }

    pub fn active_context_summary(&self) -> ActiveAutomationContextSummary {
        let (rules, rule_sources, rule_warnings) = mcp_rules::read_rules(self);
        ActiveAutomationContextSummary {
            app_data_dir: self.app_data_dir.display().to_string(),
            workspace_dir: self.workspace_dir.as_ref().map(|p| p.display().to_string()),
            docs_root: self.docs_root_rel.clone(),
            workspace_title: self.ai_context.workspace_title.clone(),
            docs_repository_full_name: self.ai_context.docs_repository_full_name.clone(),
            project: self.active_project.clone(),
            code_repositories: self
                .ai_context
                .code_repositories
                .iter()
                .map(|repo| AutomationCodeRepoSummary {
                    key: repo.key.clone(),
                    label: repo.label.clone(),
                    full_name: repo.full_name.clone(),
                    local_path: repo.local_path.clone(),
                })
                .collect(),
            rules,
            rule_sources,
            rule_warnings,
            assignees: self.ai_context.assignees.clone(),
            connected_workspaces: self.connected_workspaces.clone(),
        }
    }

    pub fn default_assignees_for_layer(&self, layer: Option<BoardLayer>) -> Vec<String> {
        let Some(assignees) = self.ai_context.assignees.as_ref() else {
            return Vec::new();
        };
        let list = match layer {
            Some(BoardLayer::Planning) => &assignees.planning,
            Some(BoardLayer::Design) => &assignees.design,
            Some(BoardLayer::Frontend) => &assignees.frontend,
            Some(BoardLayer::Backend) => &assignees.backend,
            Some(BoardLayer::Unassigned) | None => return Vec::new(),
        };
        clean_assignee_list(list)
    }

    pub fn require_workspace_dir(&self) -> Result<&Path, AppError> {
        self.workspace_dir.as_deref().ok_or_else(|| {
            AppError::new(
                ErrorCode::WorkspaceInvalid,
                "연결된 문서 워크스페이스 폴더를 찾을 수 없습니다. OkHub에서 워크스페이스를 선택하거나 `--workspace-dir`을 지정해 주세요.",
            )
            .with_recovery(RecoveryAction::Retry)
        })
    }

    pub fn require_project(&self) -> Result<&AutomationProjectSummary, AppError> {
        if self.active_project.is_none() && self.mcp_projects.len() > 1 {
            return Err(mcp_sdk::error(
                "연결 Project가 여러 개입니다. projectId를 지정하세요.",
            ));
        }
        self.active_project.as_ref().ok_or_else(|| {
            AppError::new(
                ErrorCode::WorkspaceInvalid,
                "선택된 GitHub Project가 없습니다. OkHub에서 프로젝트를 연결하거나 `--project` URL을 지정해 주세요.",
            )
            .with_recovery(RecoveryAction::Retry)
        })
    }

    pub fn resolve_target_repository(
        &self,
        explicit_repo: Option<&str>,
    ) -> Result<String, AppError> {
        if let Some(repo) = explicit_repo.map(str::trim).filter(|s| !s.is_empty()) {
            return Ok(repo.to_owned());
        }
        self.ai_context
            .docs_repository_full_name
            .clone()
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::WorkspaceInvalid,
                    "대상 GitHub 저장소가 지정되지 않았습니다. OkHub에서 문서 저장소를 연결하거나 `--repo`를 지정해 주세요.",
                )
                .with_recovery(RecoveryAction::Retry)
            })
    }

    pub fn resolve_issue_target_repository(
        &self,
        explicit_repo: Option<&str>,
        layer: Option<BoardLayer>,
    ) -> Result<String, AppError> {
        if let Some(repo) = explicit_repo.map(str::trim).filter(|s| !s.is_empty()) {
            return Ok(repo.to_owned());
        }
        if matches!(layer, Some(BoardLayer::Frontend | BoardLayer::Backend)) {
            let aliases = if layer == Some(BoardLayer::Frontend) {
                ["frontend", "front", "fe", "web"]
            } else {
                ["backend", "back", "be", "api"]
            };
            let candidates: Vec<_> = self
                .ai_context
                .code_repositories
                .iter()
                .filter(|repo| {
                    aliases.contains(&repo.key.to_ascii_lowercase().as_str())
                        || repo.label.to_ascii_lowercase().contains(aliases[0])
                })
                .collect();
            if candidates.len() == 1 {
                return Ok(candidates[0].full_name.clone());
            }
            if self.ai_context.code_repositories.len() == 1 {
                return Ok(self.ai_context.code_repositories[0].full_name.clone());
            }
            return Err(mcp_sdk::error(
                "직군별 저장소 연결이 없거나 모호합니다. repository를 지정하세요.",
            ));
        }
        self.resolve_target_repository(None)
    }

    pub fn build_github_service(&self) -> Result<GithubService, AppError> {
        #[cfg(test)]
        if let Some(github) = &self.test_github {
            return Ok(github.clone());
        }
        let client_id = crate::github_client_id();
        let env_token = std::env::var("GH_TOKEN")
            .ok()
            .or_else(|| std::env::var("GITHUB_TOKEN").ok())
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());

        let auth = if let Some(token) = env_token {
            Arc::new(AuthService::with_static_token(
                client_id,
                SecretString::from(token),
            ))
        } else {
            let credentials = KeyringCredentialStore::new().map_err(|_| {
                AppError::new(
                    ErrorCode::ReauthenticationRequired,
                    "GitHub 인증 토큰을 읽을 수 없습니다. OkHub에 로그인하거나 `GH_TOKEN` 환경 변수를 설정해 주세요.",
                )
                .with_recovery(RecoveryAction::RestartLogin)
            })?;
            Arc::new(AuthService::new(
                client_id,
                ReqwestDeviceFlowApi::new(),
                credentials,
                SystemClock,
                TokioDelay,
                NoopAuthEvents,
            ))
        };
        GithubService::production(auth)
    }

    pub fn list_docs(&self) -> Result<Vec<AutomationDocEntry>, AppError> {
        let root = self.require_workspace_dir()?;
        let scope = self.document_scope(self.ai_context.docs_repository_full_name.as_deref())?;
        let docs = doc_validator::list_scoped_workspace_docs(root, &scope)?;
        Ok(docs)
    }

    pub(super) fn document_roots(&self) -> Result<Vec<String>, AppError> {
        let config_path = self
            .workspace_dir
            .as_ref()
            .map(|root| root.join(".okf/workspace.yml"));
        let roots = if let Some(roots) = &self.mcp_document_roots {
            roots.clone()
        } else if let Some(config_path) = config_path.filter(|p| p.exists()) {
            let source =
                fs::read_to_string(config_path).map_err(|e| mcp_sdk::error(e.to_string()))?;
            let config = crate::workspace::model::WorkspaceDocument::parse(&source)?.config;
            let source = crate::workspace::model::GithubRepositoryRef {
                id: "local-source".into(),
                full_name: self
                    .ai_context
                    .docs_repository_full_name
                    .clone()
                    .unwrap_or_else(|| "local/workspace".into()),
                extra: Default::default(),
            };
            config
                .documents
                .resolved_repositories(&source)
                .first()
                .map(|scope| scope.scope_policy().discovery_roots())
                .unwrap_or_default()
        } else {
            vec![self.docs_root_rel.clone()]
        };
        for path in &roots {
            if path != "." {
                mcp_sources::safe_path(path.trim_end_matches('/'))?;
            }
        }
        Ok(roots)
    }

    pub fn read_doc(&self, doc_path: &str) -> Result<AutomationDocDetail, AppError> {
        let root = self.require_workspace_dir()?;
        mcp_sources::safe_path(doc_path)?;
        let scope = self.document_scope(self.ai_context.docs_repository_full_name.as_deref())?;
        if !scope.includes_path(doc_path) {
            return Err(mcp_sdk::error("문서 조회 범위에서 제외된 경로입니다."));
        }
        let canonical_root = root
            .canonicalize()
            .map_err(|e| mcp_sdk::error(e.to_string()))?;
        let canonical_file = root
            .join(doc_path)
            .canonicalize()
            .map_err(|e| mcp_sdk::error(e.to_string()))?;
        let relative = canonical_file
            .strip_prefix(&canonical_root)
            .map_err(|_| mcp_sdk::error("워크스페이스 밖 경로입니다."))?;
        let relative = mcp_sources::relative_git_path(relative)?;
        if !relative.ends_with(".md")
            || !scope.includes_path(&relative)
            || !mcp_sources::in_document_roots(&relative, &self.document_roots()?)
        {
            return Err(mcp_sdk::error(
                "설정된 문서 루트의 Markdown 파일만 읽을 수 있습니다.",
            ));
        }
        doc_validator::read_scoped_workspace_doc(root, doc_path, &scope)
    }

    pub fn validate_docs(&self) -> Result<DocValidationReport, AppError> {
        let root = self.require_workspace_dir()?;
        let scope = self.document_scope(self.ai_context.docs_repository_full_name.as_deref())?;
        doc_validator::validate_scoped_workspace_docs(root, &scope)
    }

    pub fn update_doc_impl_status(
        &self,
        doc_path: &str,
        impl_status: &str,
        impl_note: Option<&str>,
        checked_at: Option<&str>,
    ) -> Result<DocImplStatusUpdateResult, AppError> {
        let root = self.require_workspace_dir()?;
        update_doc_impl_status(root, doc_path, impl_status, impl_note, checked_at)
    }

    pub async fn list_pull_requests(
        &self,
        explicit_repo: Option<&str>,
    ) -> Result<Vec<DocsPullRequestSummary>, AppError> {
        let repo = self.resolve_target_repository(explicit_repo)?;
        let github = self.build_github_service()?;
        github.list_open_pull_requests(&repo).await
    }

    pub async fn create_pull_request(
        &self,
        explicit_repo: Option<&str>,
        head: &str,
        base: Option<&str>,
        title: &str,
        body: &str,
        draft: bool,
    ) -> Result<DocsPullRequestSummary, AppError> {
        let repo = self.resolve_target_repository(explicit_repo)?;
        let github = self.build_github_service()?;
        github
            .create_pull_request(&CreatePullRequestInput {
                repository_full_name: repo,
                head: head.trim().to_owned(),
                base: base
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("main")
                    .to_owned(),
                title: title.trim().to_owned(),
                body: body.to_owned(),
                draft,
            })
            .await
    }

    pub async fn approve_and_merge_pull_request(
        &self,
        explicit_repo: Option<&str>,
        number: u64,
        comment: Option<&str>,
    ) -> Result<ApproveMergeOutcome, AppError> {
        let repo = self.resolve_target_repository(explicit_repo)?;
        let github = self.build_github_service()?;
        let viewer = github.current_user().await?;
        let pr = github.get_pull_request(&repo, number).await?;
        let mut approved = false;
        if !viewer.login.eq_ignore_ascii_case(&pr.author_login) {
            github.approve_pull_request(&repo, number, comment).await?;
            approved = true;
        }
        let merge_commit_sha = github
            .squash_merge_pull_request(
                &repo,
                number,
                Some(&format!("{} (#{})", pr.title, pr.number)),
                Some(&pr.head_sha),
            )
            .await?;
        Ok(ApproveMergeOutcome {
            number,
            repository_full_name: repo,
            approved,
            merged: true,
            merge_commit_sha,
        })
    }

    pub async fn list_board_items(
        &self,
        layer_filter: Option<BoardLayer>,
        status_filter: Option<BoardStatus>,
    ) -> Result<Vec<GithubProjectItem>, AppError> {
        let project = self.require_project()?;
        let github = self.build_github_service()?;
        let (items, _, _, _) = github
            .list_project_items_with_fallback(project.scope, &project.owner, project.number)
            .await?;
        Ok(items
            .into_iter()
            .filter(|item| match layer_filter {
                Some(want) => map_item_layer(item.area.as_deref(), &item.labels) == want,
                None => true,
            })
            .filter(|item| match status_filter {
                Some(want) => map_item_status(item.status.as_deref()) == Some(want),
                None => true,
            })
            .collect())
    }

    pub async fn list_ready_items(
        &self,
        layer_filter: Option<BoardLayer>,
    ) -> Result<Vec<ReadyBoardItem>, AppError> {
        let project = self.require_project()?;
        let github = self.build_github_service()?;
        let (items, _, _, _) = github
            .list_project_items_with_fallback(project.scope, &project.owner, project.number)
            .await?;
        Ok(compute_ready_board_items(&items, layer_filter))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create_board_issue(
        &self,
        explicit_repo: Option<&str>,
        title: &str,
        body: &str,
        layer: Option<BoardLayer>,
        status: Option<BoardStatus>,
        kind: Option<String>,
        priority: Option<String>,
        parent_issue_number: Option<u64>,
        parent_issue_repository: Option<String>,
        depends_on: Option<u64>,
        assignees: Option<Vec<String>>,
    ) -> Result<CreatedProjectIssue, AppError> {
        let project = self.require_project()?;
        let repo = self.resolve_issue_target_repository(explicit_repo, layer)?;
        let final_body = inject_depends_on_line(body, depends_on);
        let resolved_assignees = resolve_effective_assignees(assignees.as_deref(), || {
            self.default_assignees_for_layer(layer)
        });
        let github = self.build_github_service()?;
        github
            .create_project_issue(&CreateProjectIssueInput {
                project_scope: project.scope,
                project_owner: project.owner.clone(),
                project_number: project.number,
                repository_full_name: repo,
                title: title.to_owned(),
                body: final_body,
                layer,
                status,
                kind,
                priority,
                parent_issue_number,
                parent_issue_repository: parent_issue_repository
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty()),
                assignees: resolved_assignees,
            })
            .await
    }

    pub async fn inspect_board_schema(&self) -> Result<GithubProjectSchema, AppError> {
        let project = self.require_project()?;
        let github = self.build_github_service()?;
        github
            .inspect_project_schema(project.scope, &project.owner, project.number)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update_board_issue(
        &self,
        issue_number: u64,
        explicit_repo: Option<&str>,
        title: Option<&str>,
        body: Option<&str>,
        state: Option<&str>,
        comment: Option<&str>,
        assignees: Option<Vec<String>>,
    ) -> Result<UpdatedBoardIssueResult, AppError> {
        let has_issue_patch = title.map(str::trim).is_some_and(|s| !s.is_empty())
            || body.map(str::trim).is_some_and(|s| !s.is_empty())
            || state.map(str::trim).is_some_and(|s| !s.is_empty());
        let trimmed_comment = comment.map(str::trim).filter(|s| !s.is_empty());
        let cleaned_assignees = assignees.as_deref().map(clean_assignee_list);

        if !has_issue_patch && trimmed_comment.is_none() && cleaned_assignees.is_none() {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                "수정할 제목, 본문, 상태, 코멘트 또는 담당자 중 하나 이상을 입력해 주세요.",
            ));
        }

        let project = self.require_project()?;
        let github = self.build_github_service()?;

        let repo = match explicit_repo.map(str::trim).filter(|s| !s.is_empty()) {
            Some(explicit) => explicit.to_owned(),
            None => {
                let (items, _, _, _) = github
                    .list_project_items_with_fallback(project.scope, &project.owner, project.number)
                    .await?;
                let matches: Vec<_> = items
                    .into_iter()
                    .filter(|item| item.number == issue_number)
                    .collect();
                let mut inferred_repos = std::collections::HashSet::new();
                for item in &matches {
                    if let Some(inferred) = item.infer_repository_full_name() {
                        inferred_repos.insert(inferred);
                    }
                }
                if inferred_repos.len() > 1 {
                    return Err(AppError::new(
                        ErrorCode::WorkspaceInvalid,
                        format!(
                            "이슈 #{issue_number}가 여러 저장소에 존재합니다. `repo` 인자로 대상 저장소(owner/repo)를 지정해 주세요."
                        ),
                    ));
                }
                match inferred_repos.into_iter().next() {
                    Some(found) => found,
                    None => {
                        return Err(AppError::new(
                            ErrorCode::WorkspaceInvalid,
                            format!(
                                "선택된 GitHub Project에서 이슈 #{issue_number}을(를) 찾을 수 없습니다. 다른 저장소의 이슈라면 `repo`(owner/repo)를 지정해 주세요."
                            ),
                        )
                        .with_recovery(RecoveryAction::Retry));
                    }
                }
            }
        };

        let updated_issue = if has_issue_patch {
            Some(
                github
                    .update_issue(&repo, issue_number, title, body, state)
                    .await?,
            )
        } else {
            None
        };

        let created_comment = if let Some(comment_text) = trimmed_comment {
            Some(
                github
                    .create_issue_comment(&repo, issue_number, comment_text)
                    .await?,
            )
        } else {
            None
        };

        let updated_assignees = match cleaned_assignees {
            Some(ref list) => Some(
                github
                    .set_issue_assignees(&repo, issue_number, list)
                    .await?,
            ),
            None => None,
        };

        Ok(UpdatedBoardIssueResult {
            issue_number,
            repository_full_name: repo,
            updated_issue,
            created_comment,
            assignees: updated_assignees,
        })
    }

    pub async fn create_backlog_tree(
        &self,
        items: Vec<BacklogTreeItemInput>,
    ) -> Result<Vec<CreatedProjectIssue>, AppError> {
        if items.is_empty() {
            return Err(AppError::new(
                ErrorCode::WorkspaceInvalid,
                "생성할 백로그 항목 목록(`items`)을 1개 이상 입력해 주세요.",
            ));
        }

        let project = self.require_project()?;
        let mut resolved_repos = Vec::with_capacity(items.len());
        for (idx, item) in items.iter().enumerate() {
            if item.title.trim().is_empty() {
                return Err(AppError::new(
                    ErrorCode::WorkspaceInvalid,
                    format!("items[{idx}]의 제목(`title`)을 입력해 주세요."),
                ));
            }
            if let Some(parent_idx) = item.parent_batch_index {
                if item.parent_issue_number.is_some() {
                    return Err(AppError::new(
                        ErrorCode::WorkspaceInvalid,
                        format!(
                            "items[{idx}]에는 `parentIssueNumber`와 `parentBatchIndex` 중 하나만 지정해 주세요."
                        ),
                    ));
                }
                if parent_idx >= idx {
                    return Err(AppError::new(
                        ErrorCode::WorkspaceInvalid,
                        format!(
                            "items[{idx}]의 `parentBatchIndex`({parent_idx})는 현재 항목보다 앞선 인덱스(< {idx})여야 합니다."
                        ),
                    ));
                }
            }
            if let Some(dep_idx) = item.depends_on_batch_index {
                if item.depends_on.is_some() {
                    return Err(AppError::new(
                        ErrorCode::WorkspaceInvalid,
                        format!(
                            "items[{idx}]에는 `dependsOn`과 `dependsOnBatchIndex` 중 하나만 지정해 주세요."
                        ),
                    ));
                }
                if dep_idx >= idx {
                    return Err(AppError::new(
                        ErrorCode::WorkspaceInvalid,
                        format!(
                            "items[{idx}]의 `dependsOnBatchIndex`({dep_idx})는 현재 항목보다 앞선 인덱스(< {idx})여야 합니다."
                        ),
                    ));
                }
            }
            let repo = self.resolve_issue_target_repository(
                item.repository_full_name.as_deref(),
                item.layer,
            )?;
            resolved_repos.push(repo);
        }

        let github = self.build_github_service()?;
        let mut created: Vec<CreatedProjectIssue> = Vec::with_capacity(items.len());
        for (item, target_repo) in items.into_iter().zip(resolved_repos) {
            let (parent_issue_number, parent_issue_repository) =
                if let Some(parent_idx) = item.parent_batch_index {
                    let parent = &created[parent_idx];
                    (
                        Some(parent.number),
                        Some(parent.repository_full_name.clone()),
                    )
                } else {
                    (
                        item.parent_issue_number,
                        item.parent_issue_repository
                            .map(|s| s.trim().to_owned())
                            .filter(|s| !s.is_empty()),
                    )
                };
            let depends_on = if let Some(dep_idx) = item.depends_on_batch_index {
                Some(created[dep_idx].number)
            } else {
                item.depends_on
            };
            let final_body = inject_depends_on_line(&item.body, depends_on);
            let resolved_assignees = resolve_effective_assignees(item.assignees.as_deref(), || {
                self.default_assignees_for_layer(item.layer)
            });
            let issue = match github
                .create_project_issue(&CreateProjectIssueInput {
                    project_scope: project.scope,
                    project_owner: project.owner.clone(),
                    project_number: project.number,
                    repository_full_name: target_repo,
                    title: item.title.trim().to_owned(),
                    body: final_body,
                    layer: item.layer,
                    status: item.status,
                    kind: item.kind,
                    priority: item.priority,
                    parent_issue_number,
                    parent_issue_repository,
                    assignees: resolved_assignees,
                })
                .await
            {
                Ok(issue) => issue,
                Err(err) => {
                    if created.is_empty() {
                        return Err(err);
                    }
                    let summary_refs: Vec<String> = created
                        .iter()
                        .map(|done| format!("#{}({})", done.number, done.repository_full_name))
                        .collect();
                    let summary_text = summary_refs.join(", ");
                    return Err(AppError::new(
                        err.code,
                        format!(
                            "백로그 트리 생성 중 일부 실패했습니다. 이미 {}개 이슈가 생성되었으며 멱등하지 않으므로 재시도 전 기존 항목을 정리해 주세요 ({summary_text}): {}",
                            created.len(),
                            err.message
                        ),
                    )
                    .with_detail("createdCount", created.len().to_string())
                    .with_detail("createdIssues", summary_text));
                }
            };
            created.push(issue);
        }

        Ok(created)
    }

    pub async fn derive_backlog_from_issue(
        &self,
        source_issue_number: u64,
        explicit_repo: Option<&str>,
        doc_path: Option<&str>,
    ) -> Result<Vec<CreatedProjectIssue>, AppError> {
        let project = self.require_project()?;
        let github = self.build_github_service()?;
        let (items, _, _, _) = github
            .list_project_items_with_fallback(project.scope, &project.owner, project.number)
            .await?;
        let source = items
            .iter()
            .find(|item| item.number == source_issue_number)
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::WorkspaceInvalid,
                    format!(
                        "선택된 GitHub Project에서 상위 이슈 #{source_issue_number}을(를) 찾을 수 없습니다."
                    ),
                )
                .with_recovery(RecoveryAction::Retry)
            })?;

        let source_layer = map_item_layer(source.area.as_deref(), &source.labels);
        let base_title = strip_layer_prefix(&source.title);
        let doc_note = doc_path
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|p| format!("\n\n## 관련 문서\n- `{p}`"))
            .unwrap_or_default();

        let mut created = Vec::new();
        match source_layer {
            BoardLayer::Design => {
                let fe_repo = self
                    .resolve_issue_target_repository(explicit_repo, Some(BoardLayer::Frontend))?;
                let fe = github
                    .create_project_issue(&CreateProjectIssueInput {
                        project_scope: project.scope,
                        project_owner: project.owner.clone(),
                        project_number: project.number,
                        repository_full_name: fe_repo,
                        title: format!("[프론트엔드] {base_title} 화면·컴포넌트 구현"),
                        body: format!(
                            "이전 단계: #{source_issue_number}\n\n상위 디자인 이슈(#{source_issue_number}) 산출물을 바탕으로 프론트엔드 UI 및 상호작용을 구현합니다.{doc_note}"
                        ),
                        layer: Some(BoardLayer::Frontend),
                        status: Some(BoardStatus::Backlog),
                        kind: Some("작업".to_owned()),
                        priority: source.priority.clone(),
                        parent_issue_number: Some(source_issue_number),
                        parent_issue_repository: source.infer_repository_full_name(),
                        assignees: self.default_assignees_for_layer(Some(BoardLayer::Frontend)),
                    })
                    .await?;
                created.push(fe);
            }
            _ => {
                let be_repo =
                    self.resolve_issue_target_repository(explicit_repo, Some(BoardLayer::Backend))?;
                let be = github
                    .create_project_issue(&CreateProjectIssueInput {
                        project_scope: project.scope,
                        project_owner: project.owner.clone(),
                        project_number: project.number,
                        repository_full_name: be_repo,
                        title: format!("[백엔드] {base_title} 도메인·API 구현"),
                        body: format!(
                            "이전 단계: #{source_issue_number}\n\n상위 기획 이슈(#{source_issue_number})의 확정 명세를 바탕으로 백엔드 로직과 계약을 구현합니다.{doc_note}"
                        ),
                        layer: Some(BoardLayer::Backend),
                        status: Some(BoardStatus::Backlog),
                        kind: Some("작업".to_owned()),
                        priority: source.priority.clone(),
                        parent_issue_number: Some(source_issue_number),
                        parent_issue_repository: source.infer_repository_full_name(),
                        assignees: self.default_assignees_for_layer(Some(BoardLayer::Backend)),
                    })
                    .await?;
                let be_num = be.number;
                created.push(be);

                let fe_repo = self
                    .resolve_issue_target_repository(explicit_repo, Some(BoardLayer::Frontend))?;
                let fe = github
                    .create_project_issue(&CreateProjectIssueInput {
                        project_scope: project.scope,
                        project_owner: project.owner.clone(),
                        project_number: project.number,
                        repository_full_name: fe_repo,
                        title: format!("[프론트엔드] {base_title} UI·상태 연동 구현"),
                        body: format!(
                            "이전 단계: #{be_num}\n\n상위 기획 이슈(#{source_issue_number}) 및 선행 백엔드 이슈(#{be_num})를 바탕으로 프론트엔드 UI와 연동을 완성합니다.{doc_note}"
                        ),
                        layer: Some(BoardLayer::Frontend),
                        status: Some(BoardStatus::Backlog),
                        kind: Some("작업".to_owned()),
                        priority: source.priority.clone(),
                        parent_issue_number: Some(source_issue_number),
                        parent_issue_repository: source.infer_repository_full_name(),
                        assignees: self.default_assignees_for_layer(Some(BoardLayer::Frontend)),
                    })
                    .await?;
                created.push(fe);
            }
        }
        Ok(created)
    }

    pub async fn update_board_item_status(
        &self,
        issue_number: u64,
        status: Option<BoardStatus>,
        layer: Option<BoardLayer>,
        kind: Option<String>,
        priority: Option<String>,
        explicit_repo: Option<&str>,
    ) -> Result<UpdatedProjectItem, AppError> {
        let project = self.require_project()?;
        let github = self.build_github_service()?;
        github
            .update_project_item_fields(&UpdateProjectItemInput {
                project_scope: project.scope,
                project_owner: project.owner.clone(),
                project_number: project.number,
                issue_number,
                repository_full_name: explicit_repo.map(str::to_owned),
                status,
                layer,
                kind,
                priority,
            })
            .await
    }

    pub async fn build_issue_context(
        &self,
        issue_number: u64,
    ) -> Result<IssueContextPack, AppError> {
        let project = self.require_project()?;
        let github = self.build_github_service()?;
        let (items, _, _, _) = github
            .list_project_items_with_fallback(project.scope, &project.owner, project.number)
            .await?;
        let target = items
            .iter()
            .find(|item| item.number == issue_number)
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::WorkspaceInvalid,
                    format!(
                        "선택된 GitHub Project에서 이슈 #{issue_number}을(를) 찾을 수 없습니다."
                    ),
                )
                .with_recovery(RecoveryAction::Retry)
            })?;
        Ok(assemble_issue_context_pack(
            target,
            &items,
            self.workspace_dir.as_deref(),
            &self.ai_context,
        ))
    }
}

pub fn inject_depends_on_line(body: &str, depends_on: Option<u64>) -> String {
    let mut final_body = body.to_owned();
    if let Some(dep) = depends_on.filter(|n| *n > 0) {
        let marker = format!("이전 단계: #{dep}");
        if !final_body.contains("이전 단계:")
            && !final_body.contains("이전단계:")
            && !final_body.to_ascii_lowercase().contains("depends-on:")
            && !final_body.to_ascii_lowercase().contains("depends on:")
        {
            if final_body.trim().is_empty() {
                final_body = marker;
            } else {
                final_body = format!("{marker}\n\n{final_body}");
            }
        }
    }
    final_body
}

pub fn strip_layer_prefix(title: &str) -> String {
    let trimmed = title.trim();
    for prefix in [
        "[기획]",
        "[디자인]",
        "[백엔드]",
        "[프론트엔드]",
        "[프론트]",
        "[Epic]",
    ] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            let clean = rest.trim();
            if !clean.is_empty() {
                return clean.to_owned();
            }
        }
    }
    trimmed.to_owned()
}

pub fn run_cli_from_env() -> ExitCode {
    cli::run_from_args(std::env::args().skip(1).collect())
}

fn format_project_url(scope: ProjectOwnerScope, owner: &str, number: u64) -> Option<String> {
    let trimmed = owner.trim();
    if trimmed.is_empty() || number == 0 {
        return None;
    }
    let segment = match scope {
        ProjectOwnerScope::Organization => "orgs",
        ProjectOwnerScope::User => "users",
    };
    Some(format!(
        "https://github.com/{segment}/{trimmed}/projects/{number}"
    ))
}

fn resolve_workspace_dir_priority(
    explicit: Option<PathBuf>,
    env_dir: Option<PathBuf>,
    cwd: Option<PathBuf>,
    managed_clone: Option<PathBuf>,
    current_workspace_path: Option<PathBuf>,
) -> Option<PathBuf> {
    explicit
        .or(env_dir)
        .or_else(|| {
            let cwd = cwd?;
            cwd.ancestors()
                .find(|dir| dir.join(".okf").join("workspace.yml").is_file())
                .map(Path::to_path_buf)
        })
        .or_else(|| managed_clone.filter(|dir| dir.exists()))
        .or(current_workspace_path)
}

fn clean_assignee_list(raw: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for item in raw {
        let login = item.trim().trim_start_matches('@').to_owned();
        if !login.is_empty() && seen.insert(login.to_ascii_lowercase()) {
            out.push(login);
        }
    }
    out
}

fn resolve_effective_assignees<F>(explicit: Option<&[String]>, fallback: F) -> Vec<String>
where
    F: FnOnce() -> Vec<String>,
{
    match explicit {
        Some(raw) => clean_assignee_list(raw),
        None => fallback(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_launch_survives_corrupt_legacy_settings_without_selecting_other_targets() {
        let dir = tempfile::tempdir().unwrap();
        let store = JsonFileSettingsStore::new(dir.path().join("settings.json"));
        store
            .write(crate::settings::service::HUB_WORKSPACES_KEY, "broken")
            .unwrap();
        let before = fs::read(dir.path().join("settings.json")).unwrap();
        let runtime = AutomationRuntime::load(&AutomationOverrides {
            app_data_dir: Some(dir.path().into()),
            docs_repo: Some("team/explicit".into()),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(
            runtime.ai_context.docs_repository_full_name.as_deref(),
            Some("team/explicit")
        );
        assert!(runtime.connected_workspaces.is_empty());
        assert!(AutomationRuntime::load(&AutomationOverrides {
            app_data_dir: Some(dir.path().into()),
            workspace_id: Some("missing".into()),
            ..Default::default()
        })
        .is_err());
        assert_eq!(fs::read(dir.path().join("settings.json")).unwrap(), before);
    }

    #[test]
    fn explicit_launch_still_rejects_a_corrupt_authoritative_registry() {
        let dir = tempfile::tempdir().unwrap();
        let store = JsonFileSettingsStore::new(dir.path().join("settings.json"));
        store
            .write(
                crate::settings::workspace_registry::WORKSPACE_REGISTRY_KEY,
                "broken",
            )
            .unwrap();
        assert!(AutomationRuntime::load(&AutomationOverrides {
            app_data_dir: Some(dir.path().into()),
            docs_repo: Some("team/explicit".into()),
            ..Default::default()
        })
        .is_err());
    }

    #[test]
    fn cwd_worktree_overrides_managed_clone() {
        let temp = tempfile::tempdir().unwrap();
        let worktree_dir = temp.path().join("worktree-docs");
        let worktree_nested = worktree_dir.join("docs").join("product");
        let managed_dir = temp.path().join("managed-clone");
        let current_dir = temp.path().join("current");

        fs::create_dir_all(worktree_dir.join(".okf")).unwrap();
        fs::create_dir_all(&worktree_nested).unwrap();
        fs::write(
            worktree_dir.join(".okf").join("workspace.yml"),
            "schema_version: 1\n",
        )
        .unwrap();
        fs::create_dir_all(&managed_dir).unwrap();
        fs::create_dir_all(&current_dir).unwrap();

        let resolved = resolve_workspace_dir_priority(
            None,
            None,
            Some(worktree_dir.clone()),
            Some(managed_dir.clone()),
            Some(current_dir.clone()),
        );
        assert_eq!(resolved.as_deref(), Some(worktree_dir.as_path()));

        let resolved_from_subdir = resolve_workspace_dir_priority(
            None,
            None,
            Some(worktree_nested),
            Some(managed_dir.clone()),
            Some(current_dir.clone()),
        );
        assert_eq!(
            resolved_from_subdir.as_deref(),
            Some(worktree_dir.as_path())
        );

        let plain_dir = temp.path().join("unrelated");
        fs::create_dir_all(&plain_dir).unwrap();
        let fallback = resolve_workspace_dir_priority(
            None,
            None,
            Some(plain_dir),
            Some(managed_dir.clone()),
            Some(current_dir),
        );
        assert_eq!(fallback.as_deref(), Some(managed_dir.as_path()));
    }

    #[test]
    fn default_assignees_for_layer_reads_role_mapping() {
        let assignees = WorkspaceAssignees {
            planning: vec!["@planner".to_owned()],
            design: vec!["designer".to_owned()],
            frontend: vec!["fe-dev".to_owned()],
            backend: vec!["be-dev".to_owned()],
            ..Default::default()
        };

        let runtime = AutomationRuntime {
            mcp_workspace_id: "test".into(),
            mcp_target_fingerprint: "test".into(),
            mcp_document_roots: None,
            mcp_document_scopes: None,
            mcp_remote_rules: None,
            mcp_projects: Vec::new(),
            test_github: None,
            app_data_dir: PathBuf::from("."),
            workspace_dir: None,
            docs_root_rel: "docs".to_owned(),
            active_project: None,
            ai_context: ActiveWorkspaceAiContext {
                assignees: Some(assignees),
                ..Default::default()
            },
            connected_workspaces: Vec::new(),
        };

        assert_eq!(
            runtime.default_assignees_for_layer(Some(BoardLayer::Planning)),
            vec!["planner"]
        );
        assert_eq!(
            runtime.default_assignees_for_layer(Some(BoardLayer::Design)),
            vec!["designer"]
        );
        assert_eq!(
            runtime.default_assignees_for_layer(Some(BoardLayer::Frontend)),
            vec!["fe-dev"]
        );
        assert_eq!(
            runtime.default_assignees_for_layer(Some(BoardLayer::Backend)),
            vec!["be-dev"]
        );
        assert!(runtime
            .default_assignees_for_layer(Some(BoardLayer::Unassigned))
            .is_empty());
        assert!(runtime.default_assignees_for_layer(None).is_empty());
    }

    #[test]
    fn connected_workspaces_and_workspace_id_override_read_from_settings() {
        use crate::settings::model::{DocsRepository, LinkedProject};

        let temp = tempfile::tempdir().unwrap();
        let app_data = temp.path().to_path_buf();
        let settings = LocalSettingsService::new(JsonFileSettingsStore::new(
            app_data.join(SETTINGS_FILE_NAME),
        ));

        settings
            .upsert_project_workspace(
                LinkedProject {
                    id: "PVT_alpha".to_owned(),
                    owner: "Mockly-Company".to_owned(),
                    number: 3,
                    title: "Project-OKF".to_owned(),
                    scope: ProjectOwnerScope::Organization,
                },
                Some(DocsRepository {
                    repository_id: "R_hub".to_owned(),
                    full_name: "Mockly-Company/hub-knowledge".to_owned(),
                }),
            )
            .unwrap();
        settings
            .upsert_project_workspace(
                LinkedProject {
                    id: "PVT_beta".to_owned(),
                    owner: "Mockly-Company".to_owned(),
                    number: 9,
                    title: "Beta Board".to_owned(),
                    scope: ProjectOwnerScope::Organization,
                },
                Some(DocsRepository {
                    repository_id: "R_beta".to_owned(),
                    full_name: "Mockly-Company/beta-docs".to_owned(),
                }),
            )
            .unwrap();
        settings.set_active_hub_workspace("PVT_alpha").unwrap();

        let runtime = AutomationRuntime::load(&AutomationOverrides {
            app_data_dir: Some(app_data.clone()),
            ..Default::default()
        })
        .unwrap();
        let summary = runtime.active_context_summary();
        assert_eq!(
            summary.docs_repository_full_name.as_deref(),
            Some("Mockly-Company/hub-knowledge")
        );
        assert_eq!(summary.connected_workspaces.len(), 2);
        assert!(summary
            .connected_workspaces
            .iter()
            .any(|ws| ws.id == "PVT_alpha"
                && ws.active
                && ws.project_url.as_deref()
                    == Some("https://github.com/orgs/Mockly-Company/projects/3")));
        assert!(summary
            .connected_workspaces
            .iter()
            .any(|ws| ws.id == "PVT_beta" && !ws.active));

        let switched = AutomationRuntime::load(&AutomationOverrides {
            app_data_dir: Some(app_data.clone()),
            workspace_id: Some("PVT_beta".to_owned()),
            ..Default::default()
        })
        .unwrap();
        let switched_summary = switched.active_context_summary();
        assert_eq!(
            switched_summary.docs_repository_full_name.as_deref(),
            Some("Mockly-Company/beta-docs")
        );
        assert_eq!(switched_summary.project.as_ref().map(|p| p.number), Some(9));

        let missing = AutomationRuntime::load(&AutomationOverrides {
            app_data_dir: Some(app_data),
            workspace_id: Some("PVT_missing".to_owned()),
            ..Default::default()
        });
        assert!(missing.is_err());
    }

    #[test]
    fn resolve_effective_assignees_distinguishes_omitted_from_explicit_empty() {
        let omitted = resolve_effective_assignees(None, || vec!["role-lead".to_owned()]);
        assert_eq!(omitted, vec!["role-lead"]);

        let cleared: Vec<String> = Vec::new();
        let explicit_empty =
            resolve_effective_assignees(Some(&cleared), || vec!["role-lead".to_owned()]);
        assert!(explicit_empty.is_empty());

        let explicit = vec![" @Alice ".to_owned(), "alice".to_owned()];
        assert_eq!(
            resolve_effective_assignees(Some(&explicit), || vec!["role-lead".to_owned()]),
            vec!["Alice"]
        );
    }
}

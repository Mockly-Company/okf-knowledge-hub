use super::*;
use crate::settings::{model::HubWorkspace, service::LocalSettingsService};

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ManagedWorkspaceStatus {
    Live,
    Stale,
    Unavailable,
    Legacy,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ManagedWorkspaceRead {
    Live {
        detail: Box<ManagedWorkspaceDetail>,
    },
    Stale {
        detail: Box<ManagedWorkspaceDetail>,
        error: AppError,
    },
    Unavailable {
        source: WorkspaceSourceRef,
        error: AppError,
    },
    Legacy {
        workspace: HubWorkspace,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedWorkspaceSummary {
    pub id: String,
    pub title: Option<String>,
    pub source: Option<WorkspaceSourceRef>,
    pub status: ManagedWorkspaceStatus,
    pub error: Option<AppError>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedWorkspaceList {
    pub workspaces: Vec<ManagedWorkspaceSummary>,
    pub legacy_error: Option<AppError>,
}

impl WorkspaceManagementService {
    pub(crate) async fn read_workspace(
        &self,
        github: &GithubService,
        settings: &LocalSettingsService,
        id: &str,
        authority: RegistrationAuthority,
    ) -> Result<ManagedWorkspaceRead, AppError> {
        let registration = match settings.workspace_registry().lookup_id(id)? {
            RegistrationLookup::Registered(entry) => entry,
            RegistrationLookup::Removed => return Err(not_registered()),
            RegistrationLookup::Unregistered => {
                return settings
                    .load_hub_workspaces()?
                    .into_iter()
                    .find(|entry| entry.id == id)
                    .map(|workspace| ManagedWorkspaceRead::Legacy { workspace })
                    .ok_or_else(not_registered);
            }
        };
        let resolved = super::super::registered_context::resolve_registered_workspace(
            github, settings, id,
        )
        .await;
        // An in-flight refresh cannot revive a removed/replaced registration.
        if !matches!(settings.workspace_registry().lookup_id(&registration.workspace_id.to_string())?, RegistrationLookup::Registered(ref current) if current == &registration)
        {
            return Err(stale_preview());
        }
        let result = resolved.and_then(|context| {
            context
                .map(|context| context.workspace)
                .ok_or_else(not_registered)
        });
        match result {
            Ok(mut workspace) => {
                workspace.registration_required =
                    workspace.target_fingerprint != registration.accepted_target_fingerprint;
                let detail = ManagedWorkspaceDetail {
                    workspace,
                    registration,
                };
                self.recent
                    .lock()
                    .map_err(|_| stale_preview())?
                    .insert((authority, detail.workspace.id), detail.clone());
                Ok(ManagedWorkspaceRead::Live {
                    detail: Box::new(detail),
                })
            }
            Err(error) => {
                let cached = self
                    .recent
                    .lock()
                    .map_err(|_| stale_preview())?
                    .get(&(authority, registration.workspace_id))
                    .filter(|detail| detail.registration == registration)
                    .cloned();
                if let Some(mut detail) = cached {
                    detail.workspace.provenance.freshness = "stale";
                    Ok(ManagedWorkspaceRead::Stale {
                        detail: Box::new(detail),
                        error,
                    })
                } else {
                    Ok(ManagedWorkspaceRead::Unavailable {
                        source: registration.source,
                        error,
                    })
                }
            }
        }
    }
    pub(crate) async fn list_workspaces(
        &self,
        github: &GithubService,
        settings: &LocalSettingsService,
        authority: RegistrationAuthority,
    ) -> Result<ManagedWorkspaceList, AppError> {
        let registry = settings.workspace_registry();
        let snapshot = registry.snapshot()?;
        let mut workspaces = Vec::new();
        for entry in &snapshot.registrations {
            let id = entry.workspace_id.to_string();
            let summary = match self.read_workspace(github, settings, &id, authority).await {
                Ok(ManagedWorkspaceRead::Live { detail }) => ManagedWorkspaceSummary {
                    id,
                    title: Some(detail.workspace.name),
                    source: Some(detail.workspace.source_repository),
                    status: ManagedWorkspaceStatus::Live,
                    error: None,
                },
                Ok(ManagedWorkspaceRead::Stale { detail, error }) => ManagedWorkspaceSummary {
                    id,
                    title: Some(detail.workspace.name),
                    source: Some(detail.workspace.source_repository),
                    status: ManagedWorkspaceStatus::Stale,
                    error: Some(error),
                },
                Ok(ManagedWorkspaceRead::Unavailable { source, error }) => {
                    ManagedWorkspaceSummary {
                        id,
                        title: None,
                        source: Some(source),
                        status: ManagedWorkspaceStatus::Unavailable,
                        error: Some(error),
                    }
                }
                Err(error) => ManagedWorkspaceSummary {
                    id,
                    title: None,
                    source: Some(entry.source.clone()),
                    status: ManagedWorkspaceStatus::Unavailable,
                    error: Some(error),
                },
                Ok(ManagedWorkspaceRead::Legacy { .. }) => return Err(stale_preview()),
            };
            workspaces.push(summary);
        }
        let legacy_error = match settings.load_hub_workspaces() {
            Ok(legacy) => {
                for entry in legacy {
                    if matches!(
                        registry.lookup_id(&entry.id)?,
                        RegistrationLookup::Unregistered
                    ) {
                        workspaces.push(ManagedWorkspaceSummary {
                            id: entry.id,
                            title: Some(entry.title),
                            source: entry.docs_repository.map(|repo| WorkspaceSourceRef {
                                repository_id: repo.repository_id,
                                full_name: repo.full_name,
                            }),
                            status: ManagedWorkspaceStatus::Legacy,
                            error: None,
                        });
                    }
                }
                None
            }
            Err(error) => Some(error),
        };
        if registry.snapshot()? != snapshot {
            return Err(stale_preview());
        }
        Ok(ManagedWorkspaceList {
            workspaces,
            legacy_error,
        })
    }
}

fn not_registered() -> AppError {
    AppError::new(
        ErrorCode::WorkspaceMissing,
        "등록되지 않았거나 해제된 워크스페이스예요.",
    )
}

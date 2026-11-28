import { invoke, isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { WorkspaceManagementGateway } from "@/features/workspace-management/WorkspaceManagementGateway";
import type { PendingWorkspaceChanges, SaveOutcome } from "@/features/workspace-management/workspace-save";
import type { WorkspaceChangePreview, WorkspaceEditDraft, WorkspaceEditSession, WorkspaceEditTarget } from "@/features/workspace-management/workspace-edit";
import type { FolderPage, FolderRequest, ProjectCandidate, ProjectCandidatePage, ProjectCandidateRequest } from "@/features/workspace-management/model";
import type { ManagedWorkspaceDetail, ManagedWorkspaceList, ManagedWorkspaceRead, RegistrationConfirmation, RegistrationPreview, RepositoryPage, WorkspaceSourceRef } from "@/features/workspace-management/model";

export type InvokeWorkspaceManagement = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

const invokeDesktop: InvokeWorkspaceManagement = async <T>(command: string, args?: Record<string, unknown>) => {
  if (!isTauri()) throw { code: "desktop_only", message: "데스크톱 앱에서 사용할 수 있어요.", recovery: null, details: {} };
  return invoke<T>(command, args);
};

export class TauriWorkspaceManagementGateway implements WorkspaceManagementGateway {
  previewSourceReplacement(workspaceId:string,source:WorkspaceSourceRef):Promise<RegistrationPreview>{return this.invokeCommand("preview_workspace_source_replacement",{workspaceId,source});}
  disconnectWorkspace(workspaceId:string,sourceRepositoryId:string):Promise<void>{return this.invokeCommand("disconnect_registered_workspace",{workspaceId,sourceRepositoryId});}
  prepareDocuments(workspaceId: string, requestId: string): Promise<void> { return this.invokeCommand("prepare_registered_workspace", { workspaceId, requestId }); }
  cancelDocumentPreparation(requestId: string): Promise<boolean> { return this.invokeCommand("cancel_repository_clone", { requestId }); }
  applyChange(previewId: string, requestId: string): Promise<SaveOutcome> { return this.invokeCommand("apply_workspace_change", { previewId, requestId, confirmed: true }); }
  resolveChange(requestId: string): Promise<SaveOutcome> { return this.invokeCommand("resolve_workspace_change", { requestId }); }
  listPendingChanges(): Promise<PendingWorkspaceChanges> { return this.invokeCommand("list_pending_workspace_changes"); }
  prepareChange(draftId: string, revision: number): Promise<WorkspaceChangePreview> { return this.invokeCommand("prepare_workspace_change", { draftId, revision }); }
  listProjectCandidates(draftId: string, continuation?: string): Promise<ProjectCandidatePage> { return this.invokeCommand("list_workspace_project_candidates", { draftId, continuation: continuation ?? null }); }
  resolveProjectCandidate(draftId: string, request: ProjectCandidateRequest): Promise<ProjectCandidate> { return this.invokeCommand("resolve_workspace_project_candidate", { draftId, request }); }
  listFolders(draftId: string, request: FolderRequest): Promise<FolderPage> { return this.invokeCommand("list_workspace_repository_folders", { draftId, request }); }
  beginEdit(target: WorkspaceEditTarget): Promise<WorkspaceEditSession> { return this.invokeCommand("begin_workspace_edit", { target }); }
  readEdit(draftId: string): Promise<WorkspaceEditSession> { return this.invokeCommand("read_workspace_edit", { draftId }); }
  updateEdit(draftId: string, revision: number, draft: WorkspaceEditDraft): Promise<WorkspaceEditSession> { return this.invokeCommand("update_workspace_edit", { draftId, revision, draft }); }
  cancelEdit(draftId: string): Promise<boolean> { return this.invokeCommand("cancel_workspace_edit", { draftId }); }
  constructor(private readonly invokeCommand: InvokeWorkspaceManagement = invokeDesktop, private readonly openExternal: (url: string) => Promise<void> = openUrl) {}
  openRepository(source: WorkspaceSourceRef): Promise<void> { return this.openExternal(`https://github.com/${source.fullName.split("/").map(encodeURIComponent).join("/")}`); }
  listWorkspaces(): Promise<ManagedWorkspaceList> { return this.invokeCommand("list_managed_workspaces"); }
  readWorkspace(workspaceId: string): Promise<ManagedWorkspaceRead> { return this.invokeCommand("read_managed_workspace", { workspaceId }); }
  listRepositories(cursor?: string): Promise<RepositoryPage> { return this.invokeCommand("list_github_repositories", { cursor: cursor ?? null }); }
  resolveSource(reference: string): Promise<WorkspaceSourceRef> { return this.invokeCommand("resolve_workspace_registration_source", { reference }); }
  previewRegistration(source: WorkspaceSourceRef): Promise<RegistrationPreview> { return this.invokeCommand("preview_workspace_registration", { source }); }
  confirmRegistration(previewId: string, confirmation: RegistrationConfirmation): Promise<ManagedWorkspaceDetail> { return this.invokeCommand("confirm_workspace_registration", { previewId, confirmation }); }
  cancelRegistration(previewId: string): Promise<boolean> { return this.invokeCommand("cancel_workspace_registration", { previewId }); }
}

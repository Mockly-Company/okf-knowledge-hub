import type { ManagedWorkspaceDetail, ManagedWorkspaceList, ManagedWorkspaceRead, RegistrationConfirmation, RegistrationPreview, RepositoryPage, WorkspaceSourceRef } from "./model";
import type { WorkspaceChangePreview, WorkspaceEditDraft, WorkspaceEditSession, WorkspaceEditTarget } from "./workspace-edit";
import type { FolderPage, FolderRequest, ProjectCandidate, ProjectCandidatePage, ProjectCandidateRequest } from "./model";
import type { PendingWorkspaceChanges, SaveOutcome } from "./workspace-save";

export interface WorkspaceManagementGateway {
  previewSourceReplacement(workspaceId:string,source:WorkspaceSourceRef):Promise<RegistrationPreview>;
  disconnectWorkspace(workspaceId:string,sourceRepositoryId:string):Promise<void>;
  prepareDocuments(workspaceId: string, requestId: string): Promise<void>;
  cancelDocumentPreparation(requestId: string): Promise<boolean>;
  applyChange(previewId: string, requestId: string): Promise<SaveOutcome>;
  resolveChange(requestId: string): Promise<SaveOutcome>;
  listPendingChanges(): Promise<PendingWorkspaceChanges>;
  prepareChange(draftId: string, revision: number): Promise<WorkspaceChangePreview>;
  listProjectCandidates(draftId: string, continuation?: string): Promise<ProjectCandidatePage>;
  resolveProjectCandidate(draftId: string, request: ProjectCandidateRequest): Promise<ProjectCandidate>;
  listFolders(draftId: string, request: FolderRequest): Promise<FolderPage>;
  beginEdit(target: WorkspaceEditTarget): Promise<WorkspaceEditSession>;
  readEdit(draftId: string): Promise<WorkspaceEditSession>;
  updateEdit(draftId: string, revision: number, draft: WorkspaceEditDraft): Promise<WorkspaceEditSession>;
  cancelEdit(draftId: string): Promise<boolean>;
  listWorkspaces(): Promise<ManagedWorkspaceList>;
  readWorkspace(workspaceId: string): Promise<ManagedWorkspaceRead>;
  openRepository(source: WorkspaceSourceRef): Promise<void>;
  listRepositories(cursor?: string): Promise<RepositoryPage>;
  resolveSource(reference: string): Promise<WorkspaceSourceRef>;
  previewRegistration(source: WorkspaceSourceRef): Promise<RegistrationPreview>;
  confirmRegistration(previewId: string, confirmation: RegistrationConfirmation): Promise<ManagedWorkspaceDetail>;
  cancelRegistration(previewId: string): Promise<boolean>;
}

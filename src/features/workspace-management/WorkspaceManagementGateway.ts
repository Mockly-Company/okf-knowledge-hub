import type { ManagedWorkspaceDetail, ManagedWorkspaceList, ManagedWorkspaceRead, RegistrationConfirmation, RegistrationPreview, RepositoryPage, WorkspaceSourceRef } from "./model";

export interface WorkspaceManagementGateway {
  listWorkspaces(): Promise<ManagedWorkspaceList>;
  readWorkspace(workspaceId: string): Promise<ManagedWorkspaceRead>;
  openRepository(source: WorkspaceSourceRef): Promise<void>;
  listRepositories(cursor?: string): Promise<RepositoryPage>;
  resolveSource(reference: string): Promise<WorkspaceSourceRef>;
  previewRegistration(source: WorkspaceSourceRef): Promise<RegistrationPreview>;
  confirmRegistration(previewId: string, confirmation: RegistrationConfirmation): Promise<ManagedWorkspaceDetail>;
  cancelRegistration(previewId: string): Promise<boolean>;
}

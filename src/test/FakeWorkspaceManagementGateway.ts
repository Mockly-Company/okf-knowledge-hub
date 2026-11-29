import type { WorkspaceManagementGateway } from "@/features/workspace-management/WorkspaceManagementGateway";
import type { ManagedWorkspaceDetail, ManagedWorkspaceList, ManagedWorkspaceRead, RegistrationConfirmation, RegistrationPreview, RepositoryPage, SharedWorkspaceDefinition, WorkspaceSourceRef } from "@/features/workspace-management/model";

export const managementSource: WorkspaceSourceRef = { repositoryId: "R_SOURCE", fullName: "example-team/knowledge" };
export const managementDefinition: SharedWorkspaceDefinition = {
  id: "d5b90530-6041-47e3-a348-2bff3642d5fb", name: "Example workspace", sourceRepository: managementSource,
  docsRepository: { id: "R_SOURCE", full_name: managementSource.fullName }, docsRepositoryInferred: true,
  documentRoots: ["docs"], documentRepositories: [{ repository: { id: "R_SOURCE", full_name: managementSource.fullName }, roots: [{ path: "docs" }] }],
  codeRepositories: [], projects: [], defaultProjectId: null,
  provenance: { source: managementSource, branch: "main", commit: "a".repeat(40), path: ".okf/workspace.yml", fetchedAtUnix: 1000, freshness: "live", sourceIsFork: false },
  configFingerprint: "b".repeat(64), targetFingerprint: "c".repeat(64), rules: null,
  targetAccess: [], warnings: [], registrationRequired: true,
};
export const managementPreview: RegistrationPreview = {
  previewId: "preview-example", expiresAtUnix: 1600, requiresForkConfirmation: false,
  lookup: { status: "found", workspace: managementDefinition },
};

export class FakeWorkspaceManagementGateway implements WorkspaceManagementGateway {
  workspaces: ManagedWorkspaceList = { workspaces: [{ id: managementDefinition.id, title: managementDefinition.name, source: managementSource, status: "live", error: null }], legacyError: null };
  readResult: ManagedWorkspaceRead = { status: "live", detail: this.detail() };
  readImplementation: ((id: string) => Promise<ManagedWorkspaceRead>) | null = null;
  async listWorkspaces(): Promise<ManagedWorkspaceList> { this.calls.push({ action: "workspaces", input: null }); return this.workspaces; }
  async readWorkspace(id: string): Promise<ManagedWorkspaceRead> { this.calls.push({ action: "read", input: id }); return this.readImplementation ? this.readImplementation(id) : this.readResult; }
  async openRepository(source: WorkspaceSourceRef): Promise<void> { this.calls.push({ action: "open", input: source }); }
  preview = managementPreview;
  previewFailure: unknown = null;
  confirmationFailure: unknown = null;
  previewImplementation: (() => Promise<RegistrationPreview>) | null = null;
  calls: Array<{ action: string; input: unknown }> = [];
  async listRepositories(cursor?: string): Promise<RepositoryPage> {
    this.calls.push({ action: "list", input: cursor });
    return { items: [{ id: managementSource.repositoryId, owner: "example-team", name: "knowledge", fullName: managementSource.fullName, defaultBranch: "main", isEmpty: false }], nextCursor: null };
  }
  async resolveSource(reference: string): Promise<WorkspaceSourceRef> {
    this.calls.push({ action: "resolve", input: reference });
    return managementSource;
  }
  async previewRegistration(source: WorkspaceSourceRef): Promise<RegistrationPreview> {
    this.calls.push({ action: "preview", input: source });
    if (this.previewFailure) throw this.previewFailure;
    return this.previewImplementation ? this.previewImplementation() : this.preview;
  }
  async confirmRegistration(previewId: string, confirmation: RegistrationConfirmation): Promise<ManagedWorkspaceDetail> {
    this.calls.push({ action: "confirm", input: { previewId, confirmation } });
    if (this.confirmationFailure) throw this.confirmationFailure;
    const detail = this.detail();
    if (!this.workspaces.workspaces.some(entry => entry.id === detail.workspace.id)) {
      this.workspaces = { ...this.workspaces, workspaces: [...this.workspaces.workspaces, { id: detail.workspace.id, title: detail.workspace.name, source: detail.workspace.sourceRepository, status: "live", error: null }] };
    }
    return detail;
  }
  private detail(): ManagedWorkspaceDetail {
    return {
      workspace: { ...managementDefinition, registrationRequired: false },
      registration: { workspaceId: managementDefinition.id, source: managementSource, acceptedCommit: managementDefinition.provenance.commit, acceptedConfigFingerprint: managementDefinition.configFingerprint, acceptedTargetFingerprint: managementDefinition.targetFingerprint, legacyIds: [] },
    };
  }
  async cancelRegistration(previewId: string): Promise<boolean> {
    this.calls.push({ action: "cancel", input: previewId });
    return true;
  }
}

import type { WorkspaceManagementGateway } from "@/features/workspace-management/WorkspaceManagementGateway";
import type { PendingWorkspaceChanges, SaveOutcome } from "@/features/workspace-management/workspace-save";
import type { WorkspaceChangePreview, WorkspaceEditDraft, WorkspaceEditSession, WorkspaceEditTarget } from "@/features/workspace-management/workspace-edit";
import type { FolderPage, FolderRequest, ProjectCandidate, ProjectCandidatePage, ProjectCandidateRequest } from "@/features/workspace-management/model";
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
  async previewSourceReplacement(workspaceId:string,source:WorkspaceSourceRef):Promise<RegistrationPreview>{this.calls.push({action:"previewReplacement",input:{workspaceId,source}});return this.previewRegistration(source);}
  async disconnectWorkspace(workspaceId:string,sourceRepositoryId:string):Promise<void>{this.calls.push({action:"disconnect",input:{workspaceId,sourceRepositoryId}});this.workspaces.workspaces=this.workspaces.workspaces.filter(item=>item.id!==workspaceId);}
  async prepareDocuments(workspaceId: string, requestId: string): Promise<void> {this.calls.push({action:"prepareDocuments",input:{workspaceId,requestId}});}
  async cancelDocumentPreparation(requestId: string): Promise<boolean> {this.calls.push({action:"cancelPreparation",input:requestId});return true;}
  saveScenario: "saved" | "unknown" | "conflict" | "local_failure" | "retryable_once" = "saved";
  private previewSequence = 0;
  private preparedChanges = new Map<string, WorkspaceChangePreview>();
  private savedChanges = new Map<string, { preview: WorkspaceChangePreview; result: SaveOutcome; workspaceName: string }>();
  async listPendingChanges(): Promise<PendingWorkspaceChanges> {
    this.calls.push({ action: "pendingChanges", input: null });
    return { items: [...this.savedChanges.entries()].filter(([, record]) => record.result.status === "unknown" || (record.result.status === "saved" && record.result.localRegistrationPending)).map(([requestId, record]) => ({ requestId, workspaceId: record.preview.workspaceId, source: record.preview.source })), hasMore: false };
  }
  async applyChange(previewId: string, requestId: string): Promise<SaveOutcome> {
    this.calls.push({ action: "applyChange", input: { previewId, requestId } });
    const previous = this.savedChanges.get(requestId); if (previous) { if (previous.preview.previewId !== previewId) throw new Error("request identity conflict"); return structuredClone(previous.result); }
    const preview = this.preparedChanges.get(previewId); if (!preview || this.nowUnix() >= preview.expiresAtUnix) throw new Error("preview expired");
    const result: SaveOutcome = this.saveScenario === "retryable_once" ? { status: "retryable_not_started", requestId, message: "GitHub에 연결하지 못했어요. 다시 시도해 주세요." } : this.saveScenario === "unknown" ? { status: "unknown", requestId, error: null } : this.saveScenario === "conflict" ? { status: "conflict", requestId, message: "다른 변경이 먼저 반영됐어요." } : { status: "saved", requestId, workspaceId: preview.workspaceId, commit: "c".repeat(40), localRegistrationPending: this.saveScenario === "local_failure", error: null };
    if (this.saveScenario === "retryable_once") this.saveScenario = "saved";
    const workspaceName = this.editSessions.get(preview.draftId)!.workspaceName;
    this.savedChanges.set(requestId, { preview: structuredClone(preview), result, workspaceName });
    if (result.status === "saved" && !result.localRegistrationPending) this.acceptSaved(preview,workspaceName);
    return structuredClone(result);
  }
  async resolveChange(requestId: string): Promise<SaveOutcome> {
    this.calls.push({ action: "resolveChange", input: requestId });
    const record = this.savedChanges.get(requestId); if (!record) throw new Error("save request missing");
    if (record.result.status !== "unknown" && record.result.status !== "saved") return structuredClone(record.result);
    record.result = { status: "saved", requestId, workspaceId: record.preview.workspaceId, commit: "c".repeat(40), localRegistrationPending: false, error: null };
    this.acceptSaved(record.preview,record.workspaceName); return structuredClone(record.result);
  }
  private acceptSaved(preview: WorkspaceChangePreview, workspaceName: string) {
    const before = this.readResult.status === "live" ? this.readResult.detail.workspace : managementDefinition;
    const documents = preview.draft.repositories.filter(row => row.uses.includes("document"));
    const workspace: SharedWorkspaceDefinition = { ...structuredClone(before), id: preview.workspaceId, name: workspaceName, sourceRepository: preview.source, documentRepositories: documents.map(row => ({ repository: row.repository, rules: row.folderRules })), docsRepository: documents[0].repository, documentRoots: documents[0].folderRules.filter(rule => rule.action === "include").map(rule => rule.path), codeRepositories: preview.draft.repositories.filter(row => row.uses.includes("code")).flatMap(row => row.codeEntries.length ? row.codeEntries : [{ key: row.repository.id, label: row.repository.full_name, github: row.repository, roles: [] }]), projects: preview.draft.projects, projectTitles: { ...before.projectTitles, ...Object.fromEntries(this.projectPage.items.map(p => [p.id,p.title])) }, defaultProjectId: preview.draft.defaultProjectId, provenance: { ...before.provenance, commit: "c".repeat(40) }, configFingerprint: "e".repeat(64), targetFingerprint: "f".repeat(64), registrationRequired: false };
    this.readResult = { status: "live", detail: { workspace, registration: { workspaceId: workspace.id, source: workspace.sourceRepository, acceptedCommit: workspace.provenance.commit, acceptedConfigFingerprint: workspace.configFingerprint, acceptedTargetFingerprint: workspace.targetFingerprint, legacyIds: [] } } };
    this.editDraftFixture = { workspaceId: workspace.id, baseCommit: workspace.provenance.commit, draft: structuredClone(preview.draft) };
    if (!this.workspaces.workspaces.some(item => item.id === workspace.id)) this.workspaces.workspaces.push({ id: workspace.id, title: workspace.name, source: workspace.sourceRepository, status: "live", error: null });
  }
  async prepareChange(draftId: string, revision: number): Promise<WorkspaceChangePreview> {
    const session = await this.readEdit(draftId);
    this.calls.push({ action: "prepareChange", input: { draftId, revision } });
    if (session.revision !== revision) throw new Error("edit session conflict");
    const preview = { reconfirmationRequired:session.reconfirmationRequired, previewId: `preview-${draftId}-${++this.previewSequence}`, draftId, revision, workspaceId: session.workspaceId, mode: session.mode, source: session.source, baseCommit: session.baseCommit, baseBranch: managementDefinition.provenance.branch, expiresAtUnix: session.expiresAtUnix, proposedDigest: "d".repeat(64), schemaVersionChange: null, initialDraft: structuredClone(session.initialDraft), draft: structuredClone(session.draft) };
    this.preparedChanges.set(preview.previewId,preview); return structuredClone(preview);
  }
  projectPage: ProjectCandidatePage = { items: [], hasMore: false, continuation: null, truncated: false };
  projectResolutions = new Map<string, ProjectCandidate>();
  async listProjectCandidates(draftId: string, continuation?: string): Promise<ProjectCandidatePage> { await this.readEdit(draftId); if (continuation) throw new Error("unconfigured project continuation"); this.calls.push({ action: "projectCandidates", input: draftId }); return structuredClone(this.projectPage); }
  async resolveProjectCandidate(draftId: string, request: ProjectCandidateRequest): Promise<ProjectCandidate> {
    await this.readEdit(draftId);
    const key = request.kind === "reference" ? request.url : request.project.id;
    const result = this.projectResolutions.get(key) ?? this.projectPage.items.find(item => item.id === key);
    if (!result || (request.kind === "selected" && result.id !== request.project.id)) throw new Error("project identity unavailable");
    this.calls.push({ action: "resolveProject", input: { draftId, request } }); return structuredClone(result);
  }
  folderPages = new Map<string, FolderPage>();
  async listFolders(draftId: string, request: FolderRequest): Promise<FolderPage> {
    const session = await this.readEdit(draftId);
    if (!session.draft.repositories.some(row => row.repository.id === request.repositoryId)) throw new Error("repository not selected");
    const page = this.folderPages.get(`${request.repositoryId}:${request.parent}:${request.continuation ?? ""}`);
    if (!page || (request.commit != null && request.commit !== page.commit)) throw new Error("folder fixture unavailable or stale");
    this.calls.push({ action: "folders", input: { draftId, request } });
    return structuredClone(page);
  }
  constructor(private readonly nowUnix = () => Math.floor(Date.now() / 1000)) {}
  // Explicit input for editor tests: never infer/migrate arbitrary read DTOs here.
  editDraftFixture = {
    workspaceId: managementDefinition.id,
    baseCommit: managementDefinition.provenance.commit,
    draft: { repositories: [{ repository: { id: managementSource.repositoryId, full_name: managementSource.fullName }, uses: ["document"], folderRules: [{ path: "docs", action: "include" }], codeEntries: [], documentExtra: {} }], projects: [], defaultProjectId: null } as WorkspaceEditDraft,
  };
  private editSessions = new Map<string, WorkspaceEditSession>();
  async beginEdit(target: WorkspaceEditTarget): Promise<WorkspaceEditSession> {
    this.calls.push({ action: "beginEdit", input: target });
    if (target.mode === "existing" && (this.readResult.status !== "live" || this.readResult.detail.workspace.id !== target.workspaceId)) throw new Error("edit source unavailable");
    const definition = this.readResult.status === "live" ? this.readResult.detail.workspace : managementDefinition;
    if (target.mode === "existing" && (this.editDraftFixture.workspaceId !== target.workspaceId || this.editDraftFixture.baseCommit !== definition.provenance.commit)) throw new Error("configure matching editDraftFixture");
    const draft: WorkspaceEditDraft = target.mode === "new" ? { repositories: [], projects: [], defaultProjectId: null } : structuredClone(this.editDraftFixture.draft);
    const session: WorkspaceEditSession = { reconfirmationRequired:target.mode==="latest",draftId: `draft-${this.calls.length}`, workspaceId: target.mode === "new" ? "new-workspace" : target.workspaceId, workspaceName: target.mode === "new" ? target.name : definition.name, mode: target.mode==="new"?"new":"existing", source: target.mode === "new" ? target.source : definition.sourceRepository, baseCommit: definition.provenance.commit, baseConfigFingerprint: target.mode === "new" ? null : definition.configFingerprint, expiresAtUnix: this.nowUnix() + 600, revision: 0, initialDraft: structuredClone(draft), draft: structuredClone(draft) };
    this.editSessions.set(session.draftId, structuredClone(session));
    return session;
  }
  async readEdit(draftId: string): Promise<WorkspaceEditSession> {
    this.calls.push({ action: "readEdit", input: draftId });
    const session = this.editSessions.get(draftId);
    if (!session || this.nowUnix() >= session.expiresAtUnix) { this.editSessions.delete(draftId); throw new Error("edit session unavailable"); }
    return structuredClone(session);
  }
  async updateEdit(draftId: string, revision: number, draft: WorkspaceEditDraft): Promise<WorkspaceEditSession> {
    this.calls.push({ action: "updateEdit", input: { draftId, revision, draft } });
    const session = this.editSessions.get(draftId);
    if (!session || this.nowUnix() >= session.expiresAtUnix || session.revision !== revision) throw new Error("edit session conflict");
    const next = { ...session, revision: revision + 1, draft: structuredClone(draft) };
    this.editSessions.set(draftId, next);
    return structuredClone(next);
  }
  async cancelEdit(draftId: string): Promise<boolean> {
    this.calls.push({ action: "cancelEdit", input: draftId });
    return this.editSessions.delete(draftId);
  }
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

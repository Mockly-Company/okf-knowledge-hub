import { describe, expect, it } from "vitest";
import { TauriWorkspaceManagementGateway, type InvokeWorkspaceManagement } from "./TauriWorkspaceManagementGateway";

describe("TauriWorkspaceManagementGateway", () => {
  it("prepares only a registered workspace and uses the existing cancellation endpoint",async()=>{
    const calls:unknown[]=[];
    const gateway=new TauriWorkspaceManagementGateway(async<T>(command:string,args?:Record<string,unknown>)=>{calls.push({command,args});return undefined as T;});
    await gateway.prepareDocuments("W1","REQUEST");await gateway.cancelDocumentPreparation("REQUEST");
    expect(calls).toEqual([{command:"prepare_registered_workspace",args:{workspaceId:"W1",requestId:"REQUEST"}},{command:"cancel_repository_clone",args:{requestId:"REQUEST"}}]);
  });
  it("submits only a confirmed preview identity and keeps result lookup read-only on GitHub", async () => {
    const calls: unknown[] = [];
    const gateway = new TauriWorkspaceManagementGateway(async <T>(command: string,args?:Record<string,unknown>) => {calls.push({command,args});return {} as T;});
    await gateway.applyChange("P1","REQUEST"); await gateway.resolveChange("REQUEST"); await gateway.listPendingChanges();
    expect(calls).toEqual([{command:"apply_workspace_change",args:{previewId:"P1",requestId:"REQUEST",confirmed:true}},{command:"resolve_workspace_change",args:{requestId:"REQUEST"}},{command:"list_pending_workspace_changes",args:undefined}]);
  });
  it("prepares the exact server draft revision without client YAML", async () => {
    const calls: unknown[] = [];
    const gateway = new TauriWorkspaceManagementGateway(async <T>(command: string, args?: Record<string, unknown>) => { calls.push({ command, args }); return {} as T; });
    await gateway.prepareChange("D1", 7);
    expect(calls).toEqual([{ command: "prepare_workspace_change", args: { draftId: "D1", revision: 7 } }]);
  });
  it("scopes project candidates and verification to the editing session", async () => {
    const calls: unknown[] = [];
    const gateway = new TauriWorkspaceManagementGateway(async <T>(command: string, args?: Record<string, unknown>) => { calls.push({ command, args }); return {} as T; });
    const request = { kind: "reference" as const, url: "https://github.com/orgs/team/projects/3" };
    await gateway.listProjectCandidates("D1");
    await gateway.resolveProjectCandidate("D1", request);
    expect(calls).toEqual([{ command: "list_workspace_project_candidates", args: { draftId: "D1", continuation: null } }, { command: "resolve_workspace_project_candidate", args: { draftId: "D1", request } }]);
  });
  it("keeps folder continuation bound to the draft, repository and commit", async () => {
    const calls: unknown[] = [];
    const gateway = new TauriWorkspaceManagementGateway(async <T>(command: string, args?: Record<string, unknown>) => { calls.push({ command, args }); return {} as T; });
    const request = { repositoryId: "R1", parent: "docs", commit: "a".repeat(40), continuation: "cursor" };
    await gateway.listFolders("D1", request);
    expect(calls).toEqual([{ command: "list_workspace_repository_folders", args: { draftId: "D1", request } }]);
  });
  it("maps common draft operations without exposing a save or registration mutation", async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const invoke: InvokeWorkspaceManagement = async <T>(command: string, args?: Record<string, unknown>) => { calls.push({ command, args }); return {} as T; };
    const gateway = new TauriWorkspaceManagementGateway(invoke);
    const target = { mode: "existing" as const, workspaceId: "W1" };
    const draft = { repositories: [], projects: [], defaultProjectId: null };
    await gateway.beginEdit(target);
    await gateway.readEdit("D1");
    await gateway.updateEdit("D1", 3, draft);
    await gateway.cancelEdit("D1");
    expect(calls).toEqual([
      { command: "begin_workspace_edit", args: { target } },
      { command: "read_workspace_edit", args: { draftId: "D1" } },
      { command: "update_workspace_edit", args: { draftId: "D1", revision: 3, draft } },
      { command: "cancel_workspace_edit", args: { draftId: "D1" } },
    ]);
  });
  it("reports a desktop-only error outside Tauri instead of leaking bridge errors", async () => {
    await expect(new TauriWorkspaceManagementGateway().listWorkspaces()).rejects.toMatchObject({ code: "desktop_only", message: "데스크톱 앱에서 사용할 수 있어요." });
  });
  it("maps registration calls to server-owned preview IDs, never client configuration", async () => {
    const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const invoke: InvokeWorkspaceManagement = async <T>(command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args });
      return { fixture: true } as T;
    };
    const gateway = new TauriWorkspaceManagementGateway(invoke);
    const source = { repositoryId: "R_docs", fullName: "team/docs" };
    await gateway.listWorkspaces();
    await gateway.readWorkspace("workspace-id");
    await gateway.listRepositories();
    await gateway.listRepositories("next-page");
    await gateway.resolveSource("https://github.com/team/docs");
    await gateway.previewRegistration(source);
    await gateway.confirmRegistration("preview-id", { accept: true, acknowledgeFork: false });
    await gateway.cancelRegistration("preview-id");
    expect(calls).toEqual([
      { command: "list_managed_workspaces", args: undefined },
      { command: "read_managed_workspace", args: { workspaceId: "workspace-id" } },
      { command: "list_github_repositories", args: { cursor: null } },
      { command: "list_github_repositories", args: { cursor: "next-page" } },
      { command: "resolve_workspace_registration_source", args: { reference: "https://github.com/team/docs" } },
      { command: "preview_workspace_registration", args: { source } },
      { command: "confirm_workspace_registration", args: { previewId: "preview-id", confirmation: { accept: true, acknowledgeFork: false } } },
      { command: "cancel_workspace_registration", args: { previewId: "preview-id" } },
    ]);
  });

  it("opens repository links only on GitHub with encoded path components", async () => {
    const opened: string[] = [];
    const invoke: InvokeWorkspaceManagement = async () => { throw new Error("unexpected native invocation"); };
    const gateway = new TauriWorkspaceManagementGateway(invoke, async url => { opened.push(url); });
    await gateway.openRepository({ repositoryId: "R_docs", fullName: "team/docs?redirect=elsewhere" });
    expect(opened).toEqual(["https://github.com/team/docs%3Fredirect%3Delsewhere"]);
  });
});

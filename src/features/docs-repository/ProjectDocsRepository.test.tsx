import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as ActiveProjectModule from "@/features/active-project/ActiveProjectProvider";
import { DocumentsProvider } from "@/features/documents/DocumentsProvider";
import * as DocumentsModule from "@/features/documents/DocumentsProvider";
import { aiKeys } from "@/features/ai/queryKeys";
import { FakeDocsRepositoryGateway } from "@/test/FakeDocsRepositoryGateway";
import { FakeDocumentsGateway } from "@/test/FakeDocumentsGateway";
import { FakeWorkspaceConnectionGateway } from "@/test/FakeWorkspaceConnectionGateway";
import { createTestQueryClient } from "@/test/queryTestUtils";
import {
  DocumentsFollowActiveProject,
  ProjectDocsRepositoryPicker,
  currentDocsRepositoryKey,
} from "./ProjectDocsRepository";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mockActiveProject(activeProjectId: string, selectProject = vi.fn(async () => {})) {
  vi.spyOn(ActiveProjectModule, "useOptionalActiveProject").mockReturnValue({
    activeProjectId,
    selectProject,
  } as unknown as ActiveProjectModule.ActiveProjectContextValue);
  return selectProject;
}

function documentsGateway() {
  const gateway = new FakeDocumentsGateway();
  gateway.sessionSnapshot.lastOpenedPath = null;
  return gateway;
}

describe("ProjectDocsRepositoryPicker", () => {
  it("reloads changed scopes without clearing the current editor buffer",()=>{
    const reset=vi.fn(),retry=vi.fn();
    vi.spyOn(DocumentsModule,"useDocuments").mockReturnValue({resetForWorkspaceSwitch:reset,retrySession:retry} as unknown as DocumentsModule.DocumentsContextValue);
    let revision="old";
    vi.spyOn(ActiveProjectModule,"useOptionalActiveProject").mockImplementation(()=>({activeWorkspaceId:"W1",configurationRevision:revision,isListing:false} as unknown as ActiveProjectModule.ActiveProjectContextValue));
    const client=createTestQueryClient();const view=render(<QueryClientProvider client={client}><DocumentsFollowActiveProject/></QueryClientProvider>);
    revision="new";view.rerender(<QueryClientProvider client={client}><DocumentsFollowActiveProject/></QueryClientProvider>);
    expect(retry).toHaveBeenCalledTimes(1);expect(reset).not.toHaveBeenCalled();
  });
  it("does not switch back to the project that started the clone", async () => {
    const user = userEvent.setup();
    const selectProject = mockActiveProject("project-b");
    const docs = new FakeDocsRepositoryGateway();
    docs.prepareResult = { parentDirectory: "/app/repos/Mockly-Company", alreadyCloned: true };
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <DocumentsProvider gateway={documentsGateway()} searchDebounceMs={0}>
          <ProjectDocsRepositoryPicker
            projectId="project-a"
            gateway={docs}
            repositoryGateway={FakeWorkspaceConnectionGateway.connected()}
          />
        </DocumentsProvider>
      </QueryClientProvider>,
    );

    await user.click(
      await screen.findByRole("button", { name: "Mockly-Company/mockly-knowledge" }),
    );

    await waitFor(() => expect(docs.connects).toHaveLength(1));
    expect(docs.connects[0].projectId).toBe("project-a");
    expect(selectProject).not.toHaveBeenCalled();
  });

  it("reselects the project when it is still active", async () => {
    const user = userEvent.setup();
    const selectProject = mockActiveProject("project-a");
    const docs = new FakeDocsRepositoryGateway();
    docs.prepareResult = { parentDirectory: "/app/repos/Mockly-Company", alreadyCloned: true };
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <DocumentsProvider gateway={documentsGateway()} searchDebounceMs={0}>
          <ProjectDocsRepositoryPicker
            projectId="project-a"
            gateway={docs}
            repositoryGateway={FakeWorkspaceConnectionGateway.connected()}
          />
        </DocumentsProvider>
      </QueryClientProvider>,
    );

    await user.click(
      await screen.findByRole("button", { name: "Mockly-Company/mockly-knowledge" }),
    );

    await waitFor(() => expect(selectProject).toHaveBeenCalledWith("project-a"));
  });
});

describe("DocumentsFollowActiveProject", () => {
  it("refreshes the current repository and AI context when the project changes", async () => {
    const client = createTestQueryClient();
    client.setQueryData(currentDocsRepositoryKey, { status: "connected" });
    client.setQueryData(aiKeys.agentsMd, { workspace_path: "a" });
    mockActiveProject("project-a");
    const documents = documentsGateway();
    const view = render(
      <QueryClientProvider client={client}>
        <DocumentsProvider gateway={documents} searchDebounceMs={0}>
          <DocumentsFollowActiveProject />
        </DocumentsProvider>
      </QueryClientProvider>,
    );
    expect(client.getQueryState(currentDocsRepositoryKey)?.isInvalidated).toBe(false);

    mockActiveProject("project-b");
    view.rerender(
      <QueryClientProvider client={client}>
        <DocumentsProvider gateway={documents} searchDebounceMs={0}>
          <DocumentsFollowActiveProject />
        </DocumentsProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(client.getQueryState(currentDocsRepositoryKey)?.isInvalidated).toBe(true),
    );
    expect(client.getQueryState(aiKeys.agentsMd)?.isInvalidated).toBe(true);
  });

  it("refreshes when switching between standalone document workspaces without a project", async () => {
    const client = createTestQueryClient();
    client.setQueryData(currentDocsRepositoryKey, { status: "connected" });
    client.setQueryData(aiKeys.agentsMd, { workspace_path: "a" });
    vi.spyOn(ActiveProjectModule, "useOptionalActiveProject").mockReturnValue({
      activeWorkspaceId: "repo:R_1",
      activeProjectId: null,
      activeWorkspace: {
        id: "repo:R_1",
        title: "specs",
        project: null,
        docsRepository: { repositoryId: "R_1", fullName: "Mockly/specs" },
      },
    } as unknown as ActiveProjectModule.ActiveProjectContextValue);
    const documents = documentsGateway();
    const view = render(
      <QueryClientProvider client={client}>
        <DocumentsProvider gateway={documents} searchDebounceMs={0}>
          <DocumentsFollowActiveProject />
        </DocumentsProvider>
      </QueryClientProvider>,
    );
    expect(client.getQueryState(currentDocsRepositoryKey)?.isInvalidated).toBe(false);

    vi.spyOn(ActiveProjectModule, "useOptionalActiveProject").mockReturnValue({
      activeWorkspaceId: "repo:R_2",
      activeProjectId: null,
      activeWorkspace: {
        id: "repo:R_2",
        title: "guides",
        project: null,
        docsRepository: { repositoryId: "R_2", fullName: "Mockly/guides" },
      },
    } as unknown as ActiveProjectModule.ActiveProjectContextValue);
    view.rerender(
      <QueryClientProvider client={client}>
        <DocumentsProvider gateway={documents} searchDebounceMs={0}>
          <DocumentsFollowActiveProject />
        </DocumentsProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(client.getQueryState(currentDocsRepositoryKey)?.isInvalidated).toBe(true),
    );
    expect(client.getQueryState(aiKeys.agentsMd)?.isInvalidated).toBe(true);
  });

  it("does not reset the initial Documents session when active workspace finishes initial hydration", async () => {
    const client = createTestQueryClient();
    client.setQueryData(currentDocsRepositoryKey, { status: "connected" });
    client.setQueryData(aiKeys.agentsMd, { workspace_path: "a" });

    vi.spyOn(ActiveProjectModule, "useOptionalActiveProject").mockReturnValue({
      isListing: true,
      activeWorkspaceId: null,
      activeProjectId: null,
      activeWorkspace: null,
    } as unknown as ActiveProjectModule.ActiveProjectContextValue);

    const documents = documentsGateway();
    const view = render(
      <QueryClientProvider client={client}>
        <DocumentsProvider gateway={documents} searchDebounceMs={0}>
          <DocumentsFollowActiveProject />
        </DocumentsProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(
        documents.calls.filter((call) => call.method === "startSession"),
      ).toHaveLength(1),
    );

    vi.spyOn(ActiveProjectModule, "useOptionalActiveProject").mockReturnValue({
      isListing: false,
      activeWorkspaceId: "repo:R_1",
      activeProjectId: null,
      activeWorkspace: {
        id: "repo:R_1",
        title: "specs",
        project: null,
        docsRepository: { repositoryId: "R_1", fullName: "Mockly/specs" },
      },
    } as unknown as ActiveProjectModule.ActiveProjectContextValue);
    view.rerender(
      <QueryClientProvider client={client}>
        <DocumentsProvider gateway={documents} searchDebounceMs={0}>
          <DocumentsFollowActiveProject />
        </DocumentsProvider>
      </QueryClientProvider>,
    );

    expect(client.getQueryState(currentDocsRepositoryKey)?.isInvalidated).toBe(false);
    expect(client.getQueryState(aiKeys.agentsMd)?.isInvalidated).toBe(false);
    expect(
      documents.calls.filter((call) => call.method === "startSession"),
    ).toHaveLength(1);

    vi.spyOn(ActiveProjectModule, "useOptionalActiveProject").mockReturnValue({
      isListing: false,
      activeWorkspaceId: "repo:R_2",
      activeProjectId: null,
      activeWorkspace: {
        id: "repo:R_2",
        title: "guides",
        project: null,
        docsRepository: { repositoryId: "R_2", fullName: "Mockly/guides" },
      },
    } as unknown as ActiveProjectModule.ActiveProjectContextValue);
    view.rerender(
      <QueryClientProvider client={client}>
        <DocumentsProvider gateway={documents} searchDebounceMs={0}>
          <DocumentsFollowActiveProject />
        </DocumentsProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(client.getQueryState(currentDocsRepositoryKey)?.isInvalidated).toBe(true),
    );
    expect(client.getQueryState(aiKeys.agentsMd)?.isInvalidated).toBe(true);
    await waitFor(() =>
      expect(
        documents.calls.filter((call) => call.method === "startSession"),
      ).toHaveLength(2),
    );
  });
});

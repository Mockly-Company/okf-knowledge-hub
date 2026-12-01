import { onlineManager } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActiveProjectProvider,
  useActiveProject,
} from "@/features/active-project/ActiveProjectProvider";
import { DocumentsFollowActiveProject } from "@/features/docs-repository/ProjectDocsRepository";
import { FakeDocsRepositoryGateway } from "@/test/FakeDocsRepositoryGateway";
import { FakeDocumentsGateway } from "@/test/FakeDocumentsGateway";
import { FakeProjectBoardGateway } from "@/test/FakeProjectBoardGateway";
import { TestQueryProvider } from "@/test/queryTestUtils";
import type { DocumentEventEnvelope } from "./model";
import { DocumentsProvider, useDocuments } from "./DocumentsProvider";

const SESSION_ID = "4b20eda7-09a0-46f9-bd3b-4de83d4b0157";
const SEARCH_ONE_ID = "34e1764e-4278-41f8-bcf8-9f74ff6f66e0";
const SEARCH_TWO_ID = "54bf90af-b193-4387-8618-ae168b775407";
const READ_API_ID = "7c9e6679-1234-4b5a-9c6d-abcdef123456";
const READ_GUIDE_ID = "8d0f778a-2345-4c6b-8d7e-bcdef1234567";

describe("document recovery after successful workspace reconnection", () => {
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("restarts a failed document session when the same workspace is successfully reconnected", async () => {
    const user = userEvent.setup();
    const repos = new FakeDocsRepositoryGateway();
    const documents = new FakeDocumentsGateway();
    const id = "7e5b5e88-725c-4e79-a594-0a4b9ca89354";
    repos.workspaces = [{
      id, title: "Team", project: null,
      docsRepository: { repositoryId: "R1", fullName: "team/docs" },
    }];
    repos.activeWorkspaceId = id;
    documents.startError = {
      code: "clone_failed", message: "Clone not ready", recovery: null, details: {},
    };
    documents.sessionSnapshot.lastOpenedPath = null;

    function RecoveryProbe() {
      const active = useActiveProject();
      const docs = useDocuments();
      return <>
        <DocumentsFollowActiveProject />
        <output data-testid="recovery-active">{active.activeWorkspaceId}</output>
        <output data-testid="recovery-status">{docs.state.status}</output>
        <output data-testid="recovery-docs">{docs.state.catalog.documents.map(doc => doc.title).join(",")}</output>
        <button onClick={() => void active.selectWorkspace(id)}>Reconnect same workspace</button>
      </>;
    }

    render(
      <TestQueryProvider>
        <ActiveProjectProvider projectGateway={FakeProjectBoardGateway.empty()} docsRepositoryGateway={repos}>
          <DocumentsProvider gateway={documents}><RecoveryProbe /></DocumentsProvider>
        </ActiveProjectProvider>
      </TestQueryProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("recovery-active")).toHaveTextContent(id));
    await waitFor(() => expect(screen.getByTestId("recovery-status")).toHaveTextContent("error"));

    documents.startError = null;
    await user.click(screen.getByRole("button", { name: "Reconnect same workspace" }));

    await waitFor(() => expect(screen.getByTestId("recovery-status")).toHaveTextContent("ready"));
    expect(screen.getByTestId("recovery-docs")).toHaveTextContent("Guide");
  });
});

function Probe() {
  const {
    state,
    authoringState,
    setSearchQuery,
    selectDocument,
    openNewDocument,
    createNewDocument,
    updateDraftMarkdown,
    showDocumentsHome,
    closeDraftEditor,
    switchDraft,
  } = useDocuments();
  return (
    <div>
      <output data-testid="status">{state.status}</output>
      <output data-testid="revision">{state.latestRevision}</output>
      <output data-testid="workspace">{state.workspaceId ?? "none"}</output>
      <output data-testid="documents">
        {state.catalog.documents.map((document) => document.title).join(",")}
      </output>
      <output data-testid="selected">{state.selectedPath ?? "none"}</output>
      <output data-testid="last-opened">{state.lastOpenedPath ?? "none"}</output>
      <output data-testid="document-notice">{state.documentNotice ?? "none"}</output>
      <output data-testid="search-results">
        {state.searchResults.map((result) => result.title).join(",")}
      </output>
      <output data-testid="templates">{authoringState.templateCatalog.templates.length}</output>
      <output data-testid="creation-status">{authoringState.creation.status}</output>
      <output data-testid="editor-path">{authoringState.editor?.document.path ?? "none"}</output>
      <output data-testid="save-status">{authoringState.editor?.saveStatus ?? "none"}</output>
      <button onClick={() => setSearchQuery("alpha")}>alpha</button>
      <button onClick={() => setSearchQuery("beta")}>beta</button>
      <button onClick={() => selectDocument("docs/guide.md")}>open-guide</button>
      <button onClick={() => selectDocument("docs/api.md")}>open-api</button>
      <button onClick={() => openNewDocument("docs/api")}>new-document</button>
      <button
        onClick={() =>
          createNewDocument({
            title: "지도 API",
            folder: "docs/api",
            fileName: "지도 API.md",
            templateId: "builtin:api_contract",
            separateChange: true,
          })
        }
      >
        create-document
      </button>
      <button onClick={() => updateDraftMarkdown("# changed")}>edit-document</button>
      <button onClick={showDocumentsHome}>documents-home</button>
      <button onClick={closeDraftEditor}>close-editor</button>
      <button onClick={() => switchDraft(null)}>switch-main</button>
    </div>
  );
}

function renderProvider(
  gateway: FakeDocumentsGateway,
  ids: string[] = [SESSION_ID],
  saveDebounceMs = 0,
) {
  const remainingIds = [...ids];
  return render(
    <TestQueryProvider>
      <DocumentsProvider
        gateway={gateway}
        createId={() => {
          const id = remainingIds.shift();
          if (!id) throw new Error("test did not provide enough UUIDs");
          return id;
        }}
        searchDebounceMs={0}
        saveDebounceMs={saveDebounceMs}
      >
        <Probe />
      </DocumentsProvider>
    </TestQueryProvider>,
  );
}

describe("DocumentsProvider", () => {
  afterEach(() => {
    cleanup();
    onlineManager.setOnline(true);
    vi.restoreAllMocks();
  });

  it("waits for listener registration before starting the owned session", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.deferSubscription = true;
    renderProvider(gateway);

    await waitFor(() =>
      expect(gateway.calls.map((call) => call.method)).toEqual([
        "onDocumentEvent",
      ]),
    );

    gateway.completeSubscription();

    await waitFor(() =>
      expect(gateway.calls.slice(0, 2)).toEqual([
        { method: "onDocumentEvent", args: [] },
        { method: "startSession", args: [SESSION_ID] },
      ]),
    );
  });

  it("keeps a newer event that arrives before the start result while merging metadata", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.eventBeforeStartResult = (sessionId): DocumentEventEnvelope => ({
      revision: 3,
      type: "tree_changed",
      sessionId,
      catalog: gateway.apiCatalog,
    });

    renderProvider(gateway);

    expect(await screen.findByText("API")).toBeInTheDocument();
    expect(screen.getByTestId("revision")).toHaveTextContent("3");
    expect(screen.getByTestId("workspace")).toHaveTextContent(
      gateway.sessionSnapshot.workspaceId,
    );
    expect(screen.getByTestId("status")).toHaveTextContent("ready");
    expect(screen.queryByText("Guide")).not.toBeInTheDocument();
  });

  it("does not read from an open-document event rejected by the reducer", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    renderProvider(gateway);
    await screen.findByText("ready");
    gateway.calls.length = 0;

    act(() => {
      gateway.emit({
        revision: 100,
        type: "open_document_changed",
        sessionId: "8631e51a-cdb2-4f39-968b-5c3196cac61a",
        path: "docs/stale.md",
      });
    });
    await act(async () => Promise.resolve());

    expect(gateway.calls.some((call) => call.method === "readDocument")).toBe(
      false,
    );
    expect(screen.getByTestId("selected")).toHaveTextContent("none");
  });

  it("does not navigate from an unexplained different-path open-document event", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    gateway.sessionSnapshot.catalog = {
      documents: [
        ...gateway.guideCatalog.documents,
        ...gateway.apiCatalog.documents,
      ],
      roots: [...gateway.guideCatalog.roots, ...gateway.apiCatalog.roots],
    };
    renderProvider(gateway);
    await screen.findByText("ready");
    gateway.calls.length = 0;

    act(() => {
      gateway.emit({
        revision: 1,
        type: "open_document_changed",
        sessionId: SESSION_ID,
        path: "docs/api.md",
      });
    });

    await act(async () => Promise.resolve());

    expect(
      gateway.calls.filter((call) => call.method === "readDocument"),
    ).toEqual([]);
    expect(screen.getByTestId("selected")).toHaveTextContent("none");
  });

  it("does not re-read or show an external-change notice for the same-path event emitted after the first read", async () => {
    const gateway = new FakeDocumentsGateway();
    renderProvider(gateway);
    await waitFor(() =>
      expect(
        gateway.calls.filter((call) => call.method === "readDocument"),
      ).toHaveLength(1),
    );
    gateway.calls.length = 0;

    act(() => {
      gateway.emit({
        revision: 1,
        type: "open_document_changed",
        sessionId: SESSION_ID,
        path: "docs/guide.md",
      });
    });
    await act(async () => Promise.resolve());

    expect(
      gateway.calls.filter((call) => call.method === "readDocument"),
    ).toEqual([]);
    expect(screen.getByTestId("document-notice")).toHaveTextContent("none");
  });

  it("re-reads and notifies when tree reconciliation changes the selected summary", async () => {
    const gateway = new FakeDocumentsGateway();
    renderProvider(gateway);
    await waitFor(() =>
      expect(
        gateway.calls.filter((call) => call.method === "readDocument"),
      ).toHaveLength(1),
    );
    gateway.calls.length = 0;
    const changedSummary = {
      ...gateway.guideCatalog.documents[0],
      modifiedAtUnixMs: gateway.guideCatalog.documents[0].modifiedAtUnixMs + 1,
      size: gateway.guideCatalog.documents[0].size + 10,
    };

    act(() => {
      gateway.emit({
        revision: 1,
        type: "tree_changed",
        sessionId: SESSION_ID,
        catalog: {
          documents: [changedSummary],
          roots: [{ kind: "document", summary: changedSummary }],
        },
      });
    });

    await waitFor(() =>
      expect(
        gateway.calls.filter((call) => call.method === "readDocument"),
      ).toEqual([
        {
          method: "readDocument",
          args: [SESSION_ID, `event:${SESSION_ID}:1`, "docs/guide.md"],
        },
      ]),
    );
    expect(screen.getByTestId("document-notice")).toHaveTextContent(
      "외부 변경사항을 반영했습니다.",
    );
  });

  it("serves a repeated document read from the query cache", async () => {
    const gateway = new FakeDocumentsGateway();
    const user = userEvent.setup();
    renderProvider(gateway, [SESSION_ID, READ_API_ID, READ_GUIDE_ID]);
    await waitFor(() =>
      expect(
        gateway.calls.filter((call) => call.method === "readDocument"),
      ).toHaveLength(1),
    );
    gateway.calls.length = 0;

    await user.click(screen.getByRole("button", { name: "open-api" }));
    await waitFor(() =>
      expect(screen.getByTestId("selected")).toHaveTextContent("docs/api.md"),
    );
    await user.click(screen.getByRole("button", { name: "open-guide" }));
    await waitFor(() =>
      expect(screen.getByTestId("selected")).toHaveTextContent(
        "docs/guide.md",
      ),
    );

    await waitFor(() =>
      expect(
        gateway.calls.filter((call) => call.method === "readDocument"),
      ).toEqual([
        {
          method: "readDocument",
          args: [SESSION_ID, READ_API_ID, "docs/api.md"],
        },
      ]),
    );
  });

  it("keeps B selected when an older A read emits after B completes", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    gateway.sessionSnapshot.catalog = {
      documents: [
        ...gateway.guideCatalog.documents,
        ...gateway.apiCatalog.documents,
      ],
      roots: [...gateway.guideCatalog.roots, ...gateway.apiCatalog.roots],
    };
    gateway.deferReads = true;
    const user = userEvent.setup();
    renderProvider(gateway, [SESSION_ID, SEARCH_ONE_ID, SEARCH_TWO_ID]);
    await screen.findByText("ready");

    await user.click(screen.getByRole("button", { name: "open-guide" }));
    await waitFor(() =>
      expect(gateway.calls).toContainEqual({
        method: "readDocument",
        args: [SESSION_ID, SEARCH_ONE_ID, "docs/guide.md"],
      }),
    );
    await user.click(screen.getByRole("button", { name: "open-api" }));
    await waitFor(() =>
      expect(gateway.calls).toContainEqual({
        method: "readDocument",
        args: [SESSION_ID, SEARCH_TWO_ID, "docs/api.md"],
      }),
    );

    act(() => {
      gateway.resolveRead(SEARCH_TWO_ID);
    });
    expect(await screen.findByTestId("selected")).toHaveTextContent(
      "docs/api.md",
    );

    act(() => {
      gateway.resolveRead(SEARCH_ONE_ID);
    });
    await act(async () => Promise.resolve());

    expect(screen.getByTestId("selected")).toHaveTextContent("docs/api.md");
    expect(screen.getByTestId("last-opened")).toHaveTextContent(
      "docs/api.md",
    );
    expect(gateway.sessionSnapshot.lastOpenedPath).toBe("docs/api.md");
  });

  it("stops the exact session, unlistens, and ignores a late start result", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.deferStart = true;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const rendered = renderProvider(gateway);
    await waitFor(() =>
      expect(gateway.calls.some((call) => call.method === "startSession")).toBe(
        true,
      ),
    );

    rendered.unmount();

    await waitFor(() =>
      expect(
        gateway.calls.filter((call) => call.method === "stopSession"),
      ).toEqual([{ method: "stopSession", args: [SESSION_ID] }]),
    );
    expect(gateway.listenerCount()).toBe(0);
    expect(gateway.unlistenCount).toBe(1);

    await act(async () => {
      gateway.resolveStart();
      await Promise.resolve();
    });
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("uses reducer-owned UUID requests and ignores an older search response", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.deferSearch = true;
    const user = userEvent.setup();
    renderProvider(gateway, [SESSION_ID, SEARCH_ONE_ID, SEARCH_TWO_ID]);
    await screen.findByText("ready");

    await user.click(screen.getByRole("button", { name: "alpha" }));
    await waitFor(() =>
      expect(
        gateway.calls.filter((call) => call.method === "searchDocuments"),
      ).toContainEqual({
        method: "searchDocuments",
        args: [SESSION_ID, SEARCH_ONE_ID, "alpha", 20],
      }),
    );

    await user.click(screen.getByRole("button", { name: "beta" }));
    await waitFor(() =>
      expect(
        gateway.calls.filter((call) => call.method === "searchDocuments"),
      ).toContainEqual({
        method: "searchDocuments",
        args: [SESSION_ID, SEARCH_TWO_ID, "beta", 20],
      }),
    );

    act(() => {
      gateway.resolveSearch(SEARCH_ONE_ID, [
        {
          path: "docs/old.md",
          title: "Old",
          matchField: "body",
          matchText: "alpha",
          snippet: "old",
        },
      ]);
    });
    await act(async () => Promise.resolve());
    expect(screen.getByTestId("search-results")).not.toHaveTextContent("Old");

    act(() => {
      gateway.resolveSearch(SEARCH_TWO_ID, [
        {
          path: "docs/new.md",
          title: "New",
          matchField: "title",
          matchText: "beta",
          snippet: "new",
        },
      ]);
    });
    expect(await screen.findByText("New")).toBeInTheDocument();
  });

  it("uses a numbered collision suggestion without asking the user to confirm", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    vi.spyOn(gateway, "validateDocumentCreation").mockResolvedValue({
      normalizedFileName: "지도-api.md", relativePath: "docs/api/지도-api.md",
      hasCollision: true, suggestedFileName: "지도-api-2.md",
    });
    const user = userEvent.setup();
    renderProvider(gateway, [SESSION_ID, SEARCH_ONE_ID, SEARCH_TWO_ID]);
    await waitFor(() => expect(screen.getByTestId("templates")).toHaveTextContent("9"));
    await user.click(screen.getByRole("button", {name: "new-document"}));
    await user.click(screen.getByRole("button", {name: "create-document"}));
    await waitFor(() =>
      expect(screen.getByTestId("editor-path")).toHaveTextContent("docs/api/지도-api-2.md"),
    );
  });

  it("validates before creation, restarts on the draft worktree, and autosaves with owned ids", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    const user = userEvent.setup();
    const createRequest = "34e1764e-4278-41f8-bcf8-9f74ff6f66e0";
    const restartedSession = "54bf90af-b193-4387-8618-ae168b775407";
    const saveRequest = "5b0df17a-c57d-4e5c-a945-a88f9dbfd6a4";
    renderProvider(gateway, [SESSION_ID, createRequest, restartedSession, saveRequest]);

    await waitFor(() =>
      expect(screen.getByTestId("templates")).toHaveTextContent("9"),
    );
    await user.click(screen.getByRole("button", { name: "new-document" }));
    await user.click(screen.getByRole("button", { name: "create-document" }));

    await waitFor(() =>
      expect(gateway.calls.filter((call) => call.method === "validateDocumentCreation")).toHaveLength(1),
    );
    await waitFor(() =>
      expect(gateway.calls.filter((call) => call.method === "createDocumentDraft")).toHaveLength(1),
    );
    expect(
      gateway.calls.findIndex((call) => call.method === "validateDocumentCreation"),
    ).toBeLessThan(
      gateway.calls.findIndex((call) => call.method === "createDocumentDraft"),
    );
    expect(await screen.findByTestId("editor-path")).toHaveTextContent(
      "docs/api/지도-api.md",
    );
    await waitFor(() =>
      expect(gateway.calls).toContainEqual({
        method: "startSession",
        args: [restartedSession],
      }),
    );

    await user.click(screen.getByRole("button", { name: "edit-document" }));
    await waitFor(() =>
      expect(gateway.calls.filter((call) => call.method === "saveDocumentDraft")).toHaveLength(1),
    );
    expect(gateway.calls.find((call) => call.method === "saveDocumentDraft")?.args[0]).toMatchObject({
      requestId: saveRequest,
      markdown: "# changed",
    });
    expect(await screen.findByTestId("save-status")).toHaveTextContent("saved");
  });

  it("flushes the current editor before replacing it with a newly created document", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    const user = userEvent.setup();
    const firstCreate = "34e1764e-4278-41f8-bcf8-9f74ff6f66e0";
    const firstSession = "54bf90af-b193-4387-8618-ae168b775407";
    const flushSave = "5b0df17a-c57d-4e5c-a945-a88f9dbfd6a4";
    const secondCreate = "632af6ac-8034-4d83-ac65-8dc43cc306c2";
    const secondSession = "756a7b2c-56dd-4b51-b76e-48c09d2f07cb";
    renderProvider(
      gateway,
      [SESSION_ID, firstCreate, firstSession, flushSave, secondCreate, secondSession],
      60_000,
    );
    await waitFor(() =>
      expect(screen.getByTestId("templates")).toHaveTextContent("9"),
    );
    await user.click(screen.getByRole("button", { name: "create-document" }));
    await screen.findByTestId("editor-path");
    await user.click(screen.getByRole("button", { name: "edit-document" }));

    gateway.calls.length = 0;
    await user.click(screen.getByRole("button", { name: "create-document" }));

    await waitFor(() =>
      expect(
        gateway.calls.filter((call) => call.method === "createDocumentDraft"),
      ).toHaveLength(1),
    );
    const saveIndex = gateway.calls.findIndex(
      (call) => call.method === "saveDocumentDraft",
    );
    const validationIndex = gateway.calls.findIndex(
      (call) => call.method === "validateDocumentCreation",
    );
    expect(saveIndex).toBeGreaterThanOrEqual(0);
    expect(saveIndex).toBeLessThan(validationIndex);
    expect(gateway.calls[saveIndex]?.args[0]).toMatchObject({
      requestId: flushSave,
      markdown: "# changed",
    });
  });

  it.each([false, true])("preserves dirty edits when selecting another document (save fails: %s)", async (saveFails) => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    const user = userEvent.setup();
    renderProvider(gateway, [SESSION_ID, SEARCH_ONE_ID, SEARCH_TWO_ID,
      "5b0df17a-c57d-4e5c-a945-a88f9dbfd6a4",
      "632af6ac-8034-4d83-ac65-8dc43cc306c2"], 60_000);
    await waitFor(() => expect(screen.getByTestId("templates")).toHaveTextContent("9"));
    await user.click(screen.getByRole("button", { name: "new-document" }));
    await user.click(screen.getByRole("button", { name: "create-document" }));
    await waitFor(() => expect(screen.getByTestId("editor-path")).not.toHaveTextContent("none"));
    const editorPath = screen.getByTestId("editor-path").textContent;
    const selectedPath = screen.getByTestId("selected").textContent;
    await user.click(screen.getByRole("button", { name: "edit-document" }));
    if (saveFails) vi.spyOn(gateway, "saveDocumentDraft").mockRejectedValue(new Error("disk full"));
    gateway.calls.length = 0;
    await user.click(screen.getByRole("button", { name: "open-api" }));
    if (saveFails) {
      await waitFor(() => expect(screen.getByTestId("save-status")).toHaveTextContent("error"));
      expect(screen.getByTestId("editor-path")).toHaveTextContent(editorPath!);
      expect(screen.getByTestId("selected")).toHaveTextContent(selectedPath!);
    } else {
      await waitFor(() => expect(screen.getByTestId("editor-path")).toHaveTextContent("none"));
      expect(screen.getByTestId("selected")).toHaveTextContent("docs/api.md");
      // fetchQuery는 조회를 한 틱 뒤에 시작한다.
      await waitFor(() =>
        expect(gateway.calls.some(call => call.method === "readDocument")).toBe(true),
      );
      const saveIndex = gateway.calls.findIndex(call => call.method === "saveDocumentDraft");
      const readIndex = gateway.calls.findIndex(call => call.method === "readDocument");
      expect(saveIndex).toBeGreaterThanOrEqual(0);
      expect(readIndex).toBeGreaterThan(saveIndex);
      expect(gateway.calls[saveIndex]?.args[0]).toMatchObject({ markdown: "# changed" });
    }
  });

  it("flushes and closes the current editor before showing Documents home", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = "docs/guide.md";
    gateway.activeRecovery = {
      document: {
        changeId: "ad1d6c6e-e8ec-4a1f-a1b7-f47a50e12a80",
        documentId: "90e4ad45-f4f4-4cf4-9ef4-5e3d30e46261",
        path: "docs/draft.md",
        markdown: "# 저장 전 초안\n",
        contentHash: "draft-hash",
        draft: {
          workspaceId: gateway.sessionSnapshot.workspaceId,
          changeId: "ad1d6c6e-e8ec-4a1f-a1b7-f47a50e12a80",
          authorLogin: "hyeeun",
          baseCommit: "abc123",
          branch: "draft/hyeeun/ad1d6c6e-draft",
          createdAtUnixMs: 1,
          lastOpenedAtUnixMs: 2,
        },
      },
      conflict: null,
      hasUnsavedRecovery: false,
    };
    const user = userEvent.setup();
    renderProvider(gateway);

    await waitFor(() =>
      expect(screen.getByTestId("editor-path")).toHaveTextContent(
        "docs/draft.md",
      ),
    );
    expect(screen.getByTestId("selected")).toHaveTextContent("docs/guide.md");

    await user.click(screen.getByRole("button", { name: "documents-home" }));

    await waitFor(() =>
      expect(screen.getByTestId("editor-path")).toHaveTextContent("none"),
    );
    expect(screen.getByTestId("selected")).toHaveTextContent("none");
  });

  it.each([true, false])("restores a local draft when the session is ready (online: %s)", async online => {
    onlineManager.setOnline(online);
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    gateway.activeRecovery = {
      document: {
        changeId: "ad1d6c6e-e8ec-4a1f-a1b7-f47a50e12a80",
        documentId: "90e4ad45-f4f4-4cf4-9ef4-5e3d30e46261",
        path: "docs/recovered.md",
        markdown: "# 복구된 초안\n",
        contentHash: "disk-hash",
        draft: {
          workspaceId: gateway.sessionSnapshot.workspaceId,
          changeId: "ad1d6c6e-e8ec-4a1f-a1b7-f47a50e12a80",
          authorLogin: "hyeeun",
          baseCommit: "abc123",
          branch: "draft/hyeeun/ad1d6c6e-recovered",
          createdAtUnixMs: 1,
          lastOpenedAtUnixMs: 2,
        },
      },
      conflict: null,
      hasUnsavedRecovery: true,
    };

    renderProvider(gateway);

    await waitFor(() =>
      expect(screen.getByTestId("editor-path")).toHaveTextContent(
        "docs/recovered.md",
      ),
    );
    expect(screen.getByTestId("save-status")).toHaveTextContent("dirty");
  });

  it("reopens the last normally saved draft without scheduling another save", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    gateway.activeRecovery = {
      document: {
        changeId: "ad1d6c6e-e8ec-4a1f-a1b7-f47a50e12a80",
        documentId: "90e4ad45-f4f4-4cf4-9ef4-5e3d30e46261",
        path: "docs/saved.md",
        markdown: "# 저장된 문서\n",
        contentHash: "saved-hash",
        draft: {
          workspaceId: gateway.sessionSnapshot.workspaceId,
          changeId: "ad1d6c6e-e8ec-4a1f-a1b7-f47a50e12a80",
          authorLogin: "hyeeun",
          baseCommit: "abc123",
          branch: "draft/hyeeun/ad1d6c6e-saved",
          createdAtUnixMs: 1,
          lastOpenedAtUnixMs: 2,
        },
      },
      conflict: null,
      hasUnsavedRecovery: false,
    };

    renderProvider(gateway);

    await waitFor(() =>
      expect(screen.getByTestId("editor-path")).toHaveTextContent("docs/saved.md"),
    );
    expect(screen.getByTestId("save-status")).toHaveTextContent("saved");
    expect(
      gateway.calls.filter((call) => call.method === "saveDocumentDraft"),
    ).toHaveLength(0);
  });

  it("flushes a dirty draft before switching to main and then restarts the session", async () => {
    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    const user = userEvent.setup();
    const createRequest = "34e1764e-4278-41f8-bcf8-9f74ff6f66e0";
    const createdSession = "54bf90af-b193-4387-8618-ae168b775407";
    const autosaveRequest = "5b0df17a-c57d-4e5c-a945-a88f9dbfd6a4";
    const switchRequest = "632af6ac-8034-4d83-ac65-8dc43cc306c2";
    const mainSession = "756a7b2c-56dd-4b51-b76e-48c09d2f07cb";
    renderProvider(gateway, [
      SESSION_ID,
      createRequest,
      createdSession,
      autosaveRequest,
      switchRequest,
      mainSession,
    ]);
    await screen.findByText("ready");
    await user.click(screen.getByRole("button", { name: "create-document" }));
    await screen.findByTestId("editor-path");
    await user.click(screen.getByRole("button", { name: "edit-document" }));
    await waitFor(() =>
      expect(screen.getByTestId("save-status")).toHaveTextContent("saved"),
    );

    gateway.calls.length = 0;
    await user.click(screen.getByRole("button", { name: "switch-main" }));

    await waitFor(() =>
      expect(gateway.calls).toContainEqual({
        method: "switchLocalDocumentDraft",
        args: [createdSession, switchRequest, null],
      }),
    );
    await waitFor(() =>
      expect(gateway.calls).toContainEqual({
        method: "startSession",
        args: [mainSession],
      }),
    );
  });

  it("flushes dirty editor before workspace switch and aborts switch when save is in conflict or error so draft edits are never lost", async () => {
    localStorage.clear();
    const user = userEvent.setup();
    const docsGateway = new FakeDocsRepositoryGateway();
    await docsGateway.createStandaloneWorkspace("R_a", "Mockly-Company/docs-a");
    await docsGateway.createStandaloneWorkspace("R_b", "Mockly-Company/docs-b");
    await docsGateway.setActiveWorkspace("repo:R_a");

    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    gateway.activeRecovery = {
      document: {
        changeId: "ad1d6c6e-e8ec-4a1f-a1b7-f47a50e12a80",
        documentId: "90e4ad45-f4f4-4cf4-9ef4-5e3d30e46261",
        path: "docs/draft-a.md",
        markdown: "# 초기 본문\n",
        contentHash: "hash-1",
        draft: {
          workspaceId: gateway.sessionSnapshot.workspaceId,
          changeId: "ad1d6c6e-e8ec-4a1f-a1b7-f47a50e12a80",
          authorLogin: "hyeeun",
          baseCommit: "abc123",
          branch: "draft/hyeeun/ad1d6c6e-draft-a",
          createdAtUnixMs: 1,
          lastOpenedAtUnixMs: 2,
        },
      },
      conflict: null,
      hasUnsavedRecovery: false,
    };

    function SwitchProbe() {
      const active = useActiveProject();
      const docs = useDocuments();
      return (
        <div>
          <DocumentsFollowActiveProject />
          <output data-testid="active-ws">
            {active.activeWorkspaceId ?? "none"}
          </output>
          <output data-testid="editor-markdown">
            {docs.authoringState.editor?.markdown ?? "none"}
          </output>
          <output data-testid="editor-save-status">
            {docs.authoringState.editor?.saveStatus ?? "none"}
          </output>
          <button
            type="button"
            onClick={() => docs.updateDraftMarkdown("# A에서 수정 중인 본문\n")}
          >
            본문 수정
          </button>
          <button type="button" onClick={docs.acceptHubConflict}>
            허브 본문 채택
          </button>
          <button
            type="button"
            onClick={() => void active.selectWorkspace("repo:R_b")}
          >
            B로 전환
          </button>
        </div>
      );
    }

    render(
      <TestQueryProvider>
        <ActiveProjectProvider
          projectGateway={FakeProjectBoardGateway.empty()}
          docsRepositoryGateway={docsGateway}
        >
          <DocumentsProvider
            gateway={gateway}
            searchDebounceMs={0}
            saveDebounceMs={60_000}
          >
            <SwitchProbe />
          </DocumentsProvider>
        </ActiveProjectProvider>
      </TestQueryProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("active-ws")).toHaveTextContent("repo:R_a"),
    );
    await waitFor(() =>
      expect(screen.getByTestId("editor-save-status")).toHaveTextContent(
        "saved",
      ),
    );

    const setActiveSpy = vi.spyOn(docsGateway, "setActiveWorkspace");
    vi.spyOn(gateway, "saveDocumentDraft").mockImplementationOnce(
      async (request) => ({
        requestId: request.requestId,
        result: {
          status: "conflict",
          changeId: request.changeId,
          documentId: request.documentId,
          path: request.path,
          diskHash: "disk-hash-2",
          diskMarkdown: "# 외부 디스크 본문\n",
          hubMarkdown: request.markdown,
        },
      }),
    );

    await user.click(screen.getByRole("button", { name: "본문 수정" }));
    expect(screen.getByTestId("editor-save-status")).toHaveTextContent("dirty");

    // 저장 충돌 시 전환이 백엔드 호출 전에 중단되고 인메모리 편집 본문이 보존된다.
    await user.click(screen.getByRole("button", { name: "B로 전환" }));

    await waitFor(() =>
      expect(screen.getByTestId("editor-save-status")).toHaveTextContent(
        "conflict",
      ),
    );
    expect(setActiveSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("active-ws")).toHaveTextContent("repo:R_a");
    expect(screen.getByTestId("editor-markdown")).toHaveTextContent(
      "# A에서 수정 중인 본문",
    );

    // 충돌 해결 후 전환하면 선저장 성공 뒤 새 워크스페이스로 전환된다.
    gateway.activeRecovery = null;
    await user.click(screen.getByRole("button", { name: "허브 본문 채택" }));
    await user.click(screen.getByRole("button", { name: "B로 전환" }));

    await waitFor(() =>
      expect(screen.getByTestId("active-ws")).toHaveTextContent("repo:R_b"),
    );
    expect(setActiveSpy).toHaveBeenCalledWith("repo:R_b");
    await waitFor(() =>
      expect(screen.getByTestId("editor-markdown")).toHaveTextContent("none"),
    );
  });

  it("clears searchQuery, closes saved editor, and starts a fresh document session when switching workspaces", async () => {
    localStorage.clear();
    const user = userEvent.setup();
    const docsGateway = new FakeDocsRepositoryGateway();
    await docsGateway.createStandaloneWorkspace("R_a", "Mockly-Company/docs-a");
    await docsGateway.createStandaloneWorkspace("R_b", "Mockly-Company/docs-b");
    await docsGateway.setActiveWorkspace("repo:R_a");

    const gateway = new FakeDocumentsGateway();
    gateway.sessionSnapshot.lastOpenedPath = null;
    gateway.searchResults = [
      {
        path: "docs/guide.md",
        title: "Guide",
        matchField: "title",
        matchText: "alpha",
        snippet: "alpha guide",
      },
    ];
    gateway.activeRecovery = {
      document: {
        changeId: "ad1d6c6e-e8ec-4a1f-a1b7-f47a50e12a80",
        documentId: "90e4ad45-f4f4-4cf4-9ef4-5e3d30e46261",
        path: "docs/saved-a.md",
        markdown: "# 저장된 A 문서\n",
        contentHash: "hash-a",
        draft: {
          workspaceId: gateway.sessionSnapshot.workspaceId,
          changeId: "ad1d6c6e-e8ec-4a1f-a1b7-f47a50e12a80",
          authorLogin: "hyeeun",
          baseCommit: "abc123",
          branch: "draft/hyeeun/ad1d6c6e-saved-a",
          createdAtUnixMs: 1,
          lastOpenedAtUnixMs: 2,
        },
      },
      conflict: null,
      hasUnsavedRecovery: false,
    };

    function CleanSwitchProbe() {
      const active = useActiveProject();
      const docs = useDocuments();
      return (
        <div>
          <DocumentsFollowActiveProject />
          <output data-testid="active-ws">
            {active.activeWorkspaceId ?? "none"}
          </output>
          <output data-testid="session-id">
            {docs.state.activeSessionId ?? "none"}
          </output>
          <output data-testid="search-query">{docs.state.searchQuery}</output>
          <output data-testid="search-count">
            {docs.state.searchResults.length}
          </output>
          <output data-testid="editor-path">
            {docs.authoringState.editor?.document.path ?? "none"}
          </output>
          <button
            type="button"
            onClick={() => docs.setSearchQuery("alpha")}
          >
            검색 입력
          </button>
          <button
            type="button"
            onClick={() => void active.selectWorkspace("repo:R_b")}
          >
            B로 전환
          </button>
        </div>
      );
    }

    render(
      <TestQueryProvider>
        <ActiveProjectProvider
          projectGateway={FakeProjectBoardGateway.empty()}
          docsRepositoryGateway={docsGateway}
        >
          <DocumentsProvider gateway={gateway} searchDebounceMs={0}>
            <CleanSwitchProbe />
          </DocumentsProvider>
        </ActiveProjectProvider>
      </TestQueryProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("active-ws")).toHaveTextContent("repo:R_a"),
    );
    await waitFor(() =>
      expect(screen.getByTestId("editor-path")).toHaveTextContent(
        "docs/saved-a.md",
      ),
    );
    const firstSessionId = screen.getByTestId("session-id").textContent;

    await user.click(screen.getByRole("button", { name: "검색 입력" }));
    await waitFor(() =>
      expect(screen.getByTestId("search-count")).toHaveTextContent("1"),
    );
    expect(screen.getByTestId("search-query")).toHaveTextContent("alpha");

    gateway.activeRecovery = null;
    await user.click(screen.getByRole("button", { name: "B로 전환" }));

    await waitFor(() =>
      expect(screen.getByTestId("active-ws")).toHaveTextContent("repo:R_b"),
    );
    await waitFor(() =>
      expect(screen.getByTestId("editor-path")).toHaveTextContent("none"),
    );
    expect(screen.getByTestId("search-query")).toHaveTextContent("");
    expect(screen.getByTestId("search-count")).toHaveTextContent("0");
    expect(screen.getByTestId("session-id").textContent).not.toBe(
      firstSessionId,
    );
  });
});

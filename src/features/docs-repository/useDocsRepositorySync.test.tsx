import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as ActiveProjectModule from "@/features/active-project/ActiveProjectProvider";
import { FEEDBACK_DURATION_MS } from "@/components/ui/page-toast";
import { DocumentsProvider } from "@/features/documents/DocumentsProvider";
import { FakeDocsRepositoryGateway } from "@/test/FakeDocsRepositoryGateway";
import { FakeDocumentsGateway } from "@/test/FakeDocumentsGateway";
import { TestQueryProvider } from "@/test/queryTestUtils";
import { DocsPullNotice } from "./DocsPullNotice";
import {
  DOCS_PULL_INTERVAL_MS,
  useDocsRepositorySync,
} from "./useDocsRepositorySync";

function Sync({ gateway }: { gateway: FakeDocsRepositoryGateway }) {
  const retry = useDocsRepositorySync(gateway);
  return <DocsPullNotice retry={retry} />;
}

function renderSync(gateway: FakeDocsRepositoryGateway, documents = new FakeDocumentsGateway()) {
  documents.sessionSnapshot.lastOpenedPath = null;
  const view = render(
    <TestQueryProvider>
      <DocumentsProvider gateway={documents} searchDebounceMs={0}>
        <Sync gateway={gateway} />
      </DocumentsProvider>
    </TestQueryProvider>,
  );
  return { documents, view };
}

function mockActiveProject(id: string) {
  return vi.spyOn(ActiveProjectModule, "useOptionalActiveProject").mockReturnValue({
    activeProjectId: id,
  } as unknown as ActiveProjectModule.ActiveProjectContextValue);
}

describe("useDocsRepositorySync", () => {
  const failureNotice = "문서를 동기화하지 못했어요.";
  const successNotice = "문서 동기화 요청을 처리했어요.";

  it("keeps retry available when the document session rejects the refresh request", async () => {
    const gateway = new FakeDocsRepositoryGateway();
    vi.spyOn(gateway, "pull").mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce("updated").mockResolvedValueOnce("up_to_date");
    const files = new FakeDocumentsGateway();
    const refresh = vi.spyOn(files, "refreshSession")
      .mockRejectedValueOnce(new Error("index unavailable")).mockResolvedValueOnce(undefined);
    renderSync(gateway, files);
    await screen.findByText("이전 버전 표시 중");
    fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(failureNotice)).toBeVisible();
    expect(await screen.findByRole("button", { name: "다시 시도" })).toBeEnabled();
    expect(screen.queryByText("문서 동기화 요청을 처리했어요.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    expect(await screen.findByText("문서 동기화 요청을 처리했어요.")).toBeVisible();
    expect(refresh).toHaveBeenCalledTimes(2);
  });
  it("shows one temporary error for a failed manual retry and keeps the stale status", async () => {
    const gateway = new FakeDocsRepositoryGateway();
    const pull = vi.spyOn(gateway, "pull").mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("still offline")).mockResolvedValueOnce("up_to_date");
    renderSync(gateway);
    const stale = await screen.findByText("이전 버전 표시 중");
    expect(stale.closest("button")).toBeNull();
    expect(screen.queryByText(failureNotice)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name:"다시 시도"}));
    expect(await screen.findAllByText(failureNotice)).toHaveLength(1);
    expect(pull).toHaveBeenCalledTimes(2);
    expect(screen.getByText("이전 버전 표시 중")).toBeVisible();
    expect(screen.getByRole("button", {name:"다시 시도"})).toBeEnabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(FEEDBACK_DURATION_MS);
    });
    expect(screen.queryByText(failureNotice)).not.toBeInTheDocument();
    expect(screen.getByText("이전 버전 표시 중")).toBeVisible();
    fireEvent.click(await screen.findByRole("button", {name:"다시 시도"}));
    expect(await screen.findByText(successNotice)).toBeVisible();
    expect(screen.queryByText("이전 버전 표시 중")).toBeNull();
  });

  it("does not show a toast when a manual pull is skipped", async () => {
    const gateway = new FakeDocsRepositoryGateway();
    vi.spyOn(gateway, "pull").mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce("skipped_local_changes");
    renderSync(gateway);
    fireEvent.click(await screen.findByRole("button", { name: "다시 시도" }));

    expect(await screen.findByText("작업 중인 변경이 있어 최신 내용을 받지 않았습니다.")).toBeVisible();
    expect(screen.queryByText(failureNotice)).not.toBeInTheDocument();
    expect(screen.queryByText(successNotice)).not.toBeInTheDocument();
  });

  it("does not show a toast for a second manual click while the first is pending", async () => {
    const gateway = new FakeDocsRepositoryGateway();
    renderSync(gateway);
    await waitFor(() => expect(screen.getByRole("button", { name: "동기화" })).toBeEnabled());
    let finishPull!: () => void;
    gateway.pullGate = new Promise<void>(resolve => { finishPull = resolve; });
    const sync = screen.getByRole("button", { name: "동기화" });

    await act(async () => {
      fireEvent.click(sync);
      fireEvent.click(sync);
    });
    expect(gateway.pulls).toBe(2);
    expect(await screen.findByRole("button", { name: "동기화 중…" })).toBeDisabled();
    expect(screen.queryByText(failureNotice)).not.toBeInTheDocument();
    expect(screen.queryByText(successNotice)).not.toBeInTheDocument();
    await act(async () => { finishPull(); });
    expect(await screen.findAllByText(successNotice)).toHaveLength(1);
  });

  it("ignores a failed manual pull that finishes after switching workspaces", async () => {
    const gateway = new FakeDocsRepositoryGateway();
    const activeProject = mockActiveProject("a");
    let rejectPull!: (error: Error) => void;
    const manualPull = new Promise<never>((_, reject) => { rejectPull = reject; });
    const pull = vi.spyOn(gateway, "pull").mockResolvedValueOnce("up_to_date")
      .mockReturnValueOnce(manualPull).mockResolvedValueOnce("up_to_date");
    const { documents, view } = renderSync(gateway);
    await waitFor(() => expect(screen.getByRole("button", { name: "동기화" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "동기화" }));
    expect(pull).toHaveBeenCalledTimes(2);

    activeProject.mockReturnValue({ activeProjectId: "b" } as unknown as ActiveProjectModule.ActiveProjectContextValue);
    view.rerender(
      <TestQueryProvider>
        <DocumentsProvider gateway={documents} searchDebounceMs={0}>
          <Sync gateway={gateway} />
        </DocumentsProvider>
      </TestQueryProvider>,
    );
    await waitFor(() => expect(pull).toHaveBeenCalledTimes(3));
    await act(async () => { rejectPull(new Error("old workspace is offline")); });

    expect(screen.queryByText(failureNotice)).not.toBeInTheDocument();
    expect(screen.queryByText("이전 버전 표시 중")).not.toBeInTheDocument();
  });
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("pulls on mount and every five minutes", async () => {
    const gateway = new FakeDocsRepositoryGateway();
    renderSync(gateway);

    await waitFor(() => expect(gateway.pulls).toBe(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DOCS_PULL_INTERVAL_MS);
    });
    expect(gateway.pulls).toBe(2);
    expect(DOCS_PULL_INTERVAL_MS).toBe(300_000);
  });

  it("pulls again when a document-only workspace changes without a Project change", async () => {
    const spy=vi.spyOn(ActiveProjectModule,"useOptionalActiveProject").mockReturnValue({ activeWorkspaceId:"registered-a",activeProjectId:null } as unknown as ActiveProjectModule.ActiveProjectContextValue);
    const gateway=new FakeDocsRepositoryGateway();
    const {documents,view}=renderSync(gateway);
    await waitFor(()=>expect(gateway.pulls).toBe(1));
    spy.mockReturnValue({activeWorkspaceId:"registered-b",activeProjectId:null} as unknown as ActiveProjectModule.ActiveProjectContextValue);
    view.rerender(<TestQueryProvider><DocumentsProvider gateway={documents} searchDebounceMs={0}><Sync gateway={gateway}/></DocumentsProvider></TestQueryProvider>);
    await waitFor(()=>expect(gateway.pulls).toBe(2));
  });

  it("does not start another pull while one is still running", async () => {
    const gateway = new FakeDocsRepositoryGateway();
    gateway.pullGate = new Promise(() => {});
    renderSync(gateway);
    await waitFor(() => expect(gateway.pulls).toBe(1));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(DOCS_PULL_INTERVAL_MS);
    });

    expect(gateway.pulls).toBe(1);
  });

  it("refreshes documents only after an update", async () => {
    const gateway = new FakeDocsRepositoryGateway();
    gateway.pullOutcome = "up_to_date";
    const { documents } = renderSync(gateway);
    await waitFor(() =>
      expect(documents.calls.some((call) => call.method === "startSession")).toBe(true),
    );
    await waitFor(() => expect(gateway.pulls).toBeGreaterThanOrEqual(1));
    expect(documents.calls.some((call) => call.method === "refreshSession")).toBe(false);

    gateway.pullOutcome = "updated";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DOCS_PULL_INTERVAL_MS);
    });

    await waitFor(() =>
      expect(documents.calls.some((call) => call.method === "refreshSession")).toBe(true),
    );
  });

  it("shows the notice when the pull was skipped", async () => {
    const gateway = new FakeDocsRepositoryGateway();
    gateway.pullOutcome = "skipped_local_changes";
    renderSync(gateway);

    expect(
      await screen.findByText("작업 중인 변경이 있어 최신 내용을 받지 않았습니다."),
    ).toBeInTheDocument();
  });

  it("clears the previous project's notice while the new pull runs", async () => {
    const gateway = new FakeDocsRepositoryGateway();
    gateway.pullOutcome = "skipped_local_changes";
    const spy = mockActiveProject("a");
    const { view } = renderSync(gateway);
    expect(
      await screen.findByText("작업 중인 변경이 있어 최신 내용을 받지 않았습니다."),
    ).toBeInTheDocument();

    gateway.pullGate = new Promise(() => {});
    spy.mockReturnValue({
      activeProjectId: "b",
    } as unknown as ActiveProjectModule.ActiveProjectContextValue);
    view.rerender(
      <TestQueryProvider>
        <DocumentsProvider gateway={new FakeDocumentsGateway()} searchDebounceMs={0}>
          <Sync gateway={gateway} />
        </DocumentsProvider>
      </TestQueryProvider>,
    );

    await waitFor(() =>
      expect(
        screen.queryByText("작업 중인 변경이 있어 최신 내용을 받지 않았습니다."),
      ).toBeNull(),
    );
  });

  it("pulls again when the active project changes", async () => {
    const gateway = new FakeDocsRepositoryGateway();
    const spy = mockActiveProject("a");
    const { view } = renderSync(gateway);
    await waitFor(() => expect(gateway.pulls).toBe(1));

    spy.mockReturnValue({
      activeProjectId: "b",
    } as unknown as ActiveProjectModule.ActiveProjectContextValue);
    view.rerender(
      <TestQueryProvider>
        <DocumentsProvider gateway={new FakeDocumentsGateway()} searchDebounceMs={0}>
          <Sync gateway={gateway} />
        </DocumentsProvider>
      </TestQueryProvider>,
    );

    await waitFor(() => expect(gateway.pulls).toBe(2));
  });

  it("pulls on window focus only after the 60s cooldown has elapsed", async () => {
    const gateway = new FakeDocsRepositoryGateway();
    renderSync(gateway);
    await waitFor(() => expect(gateway.pulls).toBe(1));

    // Within 60s cooldown -> skipped
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      window.dispatchEvent(new Event("focus"));
    });
    expect(gateway.pulls).toBe(1);

    // Past 60s cooldown -> pulls again
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(gateway.pulls).toBe(2));
  });
});


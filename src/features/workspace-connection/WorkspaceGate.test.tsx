import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import * as Dialog from "@radix-ui/react-dialog";
import { afterEach, describe, expect, it } from "vitest";
import { FakeWorkspaceConnectionGateway } from "@/test/FakeWorkspaceConnectionGateway";
import { TestQueryProvider } from "@/test/queryTestUtils";
import { useWorkspaceConnection, WorkspaceConnectionProvider } from "./WorkspaceConnectionProvider";
import { WorkspaceGate } from "./WorkspaceGate";

afterEach(cleanup);

function EditorWithSignOut() {
  const { account, logoutGithub } = useWorkspaceConnection();
  return (
    <main>
      <h1>문서 편집</h1>
      <textarea aria-label="본문" />
      {account.status === "authenticated" && (
        <button type="button" onClick={() => void logoutGithub()}>로그아웃</button>
      )}
    </main>
  );
}

function renderGate(gateway: FakeWorkspaceConnectionGateway, path = "/") {
  return render(
    <TestQueryProvider>
      <WorkspaceConnectionProvider gateway={gateway}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route element={<WorkspaceGate />}>
              <Route index element={<h1>프로젝트 진행 상황</h1>} />
              <Route path="doc-window" element={<EditorWithSignOut />} />
              <Route path="with-dialog" element={
                <Dialog.Root defaultOpen>
                  <Dialog.Portal>
                    <Dialog.Content>
                      <Dialog.Title>이전 작업의 대화상자</Dialog.Title>
                      <Dialog.Description>로그인 전 작업 내용</Dialog.Description>
                      <Dialog.Close>닫기</Dialog.Close>
                    </Dialog.Content>
                  </Dialog.Portal>
                </Dialog.Root>
              } />
            </Route>
          </Routes>
        </MemoryRouter>
      </WorkspaceConnectionProvider>
    </TestQueryProvider>,
  );
}

describe("WorkspaceGate", () => {
  it("blocks an already-open work dialog outside the route's DOM while login is required", async () => {
    const gateway = FakeWorkspaceConnectionGateway.connected();
    renderGate(gateway, "/with-dialog");
    const dialog = await screen.findByRole("dialog", { name: "이전 작업의 대화상자" });
    await act(async () => gateway.emitAuth({ status: "reauthentication_required", requestId: "expired" }));
    expect(dialog).not.toBeVisible();
    const login = await screen.findByRole("button", { name: "다시 로그인" });
    await userEvent.click(login);
    expect(await screen.findByRole("button", { name: "GitHub 인증 페이지 열기" })).toBeVisible();
  });
  it.each(["/", "/doc-window"])("shows only the direct login screen on expiry at %s", async (path) => {
    const user = userEvent.setup();
    const gateway = FakeWorkspaceConnectionGateway.connected();
    gateway.authState = { status: "reauthentication_required" };
    renderGate(gateway, path);

    const login = await screen.findByRole("button", { name: "다시 로그인" });
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: /프로젝트 진행 상황|문서 편집/ })).not.toBeInTheDocument();
    await user.click(login);
    await user.click(await screen.findByRole("button", { name: "GitHub 인증 페이지 열기" }));
    expect(gateway.openedUrls).toEqual(["https://github.com/login/device"]);

    await act(async () => gateway.expireAuthentication());
    expect(await screen.findByRole("alert")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "다시 로그인" }));
    await user.click(await screen.findByRole("button", { name: "취소" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "다시 로그인" }));
    await screen.findByRole("button", { name: "GitHub 인증 페이지 열기" });
    await act(async () => gateway.approveAuthentication());
    expect(await screen.findByRole("heading", { name: path === "/" ? "프로젝트 진행 상황" : "문서 편집" })).toBeVisible();
  });

  it.each([true, false])("restores the open editor only to the same account (%s)", async (sameAccount) => {
    const user = userEvent.setup();
    const gateway = FakeWorkspaceConnectionGateway.connected();
    renderGate(gateway, "/doc-window");
    fireEvent.change(await screen.findByRole("textbox", { name: "본문" }), {
      target: { value: "저장 전 초안" },
    });
    await act(async () => gateway.emitAuth({ status: "reauthentication_required", requestId: "expired" }));
    expect(screen.queryByRole("textbox", { name: "본문" })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "다시 로그인" }));
    await screen.findByRole("button", { name: "GitHub 인증 페이지 열기" });
    if (sameAccount) {
      await act(async () => gateway.approveAuthentication());
    } else {
      const requestId = gateway.calls.find(call => call.method === "beginGithubAuth")!.args[0] as string;
      await act(async () => gateway.emitAuth({ status: "authenticated", requestId, user: {
        id: 99, login: "other-account", avatarUrl: "https://example.test/avatar.png",
      } }));
    }
    expect(await screen.findByRole("textbox", { name: "본문" })).toHaveValue(sameAccount ? "저장 전 초안" : "");
  });
  it("shows an accessible busy state while the account is loading", () => {
    renderGate(FakeWorkspaceConnectionGateway.disconnected());

    const main = screen.getByRole("main");
    expect(main).toContainElement(screen.getByRole("status", { name: "앱을 준비하는 중" }));
  });

  it("opens the app without a connection step when signed out", async () => {
    renderGate(FakeWorkspaceConnectionGateway.disconnected());

    expect(
      await screen.findByRole("heading", { name: "프로젝트 진행 상황" }),
    ).toBeInTheDocument();
  });

  it("discards the previous account's open editor when the user logs out", async () => {
    renderGate(FakeWorkspaceConnectionGateway.connected(), "/doc-window");
    const editor = await screen.findByRole("textbox", { name: "본문" });
    fireEvent.change(editor, { target: { value: "이전 계정의 작업" } });
    await userEvent.click(screen.getByRole("button", { name: "로그아웃" }));
    expect(screen.queryByRole("button", { name: "다시 로그인" })).not.toBeInTheDocument();
    expect(await screen.findByRole("textbox", { name: "본문" })).toHaveValue("");
    expect(editor).not.toBeInTheDocument();
  });

  it("opens the app for a signed-in account", async () => {
    renderGate(FakeWorkspaceConnectionGateway.connected());

    expect(
      await screen.findByRole("heading", { name: "프로젝트 진행 상황" }),
    ).toBeInTheDocument();
  });
});

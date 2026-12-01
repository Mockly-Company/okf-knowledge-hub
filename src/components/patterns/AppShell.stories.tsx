import type { Meta, StoryObj } from "@storybook/react-vite";
import { useMemo } from "react";
import { expect, within } from "storybook/test";
import { Route, Routes } from "react-router-dom";
import { AppShell } from "./AppShell";
import { withAppProviders } from "@/stories/decorators/AppProviders";
import { ActiveProjectProvider } from "@/features/active-project/ActiveProjectProvider";
import { FakeDocsRepositoryGateway } from "@/test/FakeDocsRepositoryGateway";
import { FakeProjectBoardGateway } from "@/test/FakeProjectBoardGateway";
import { FakeWorkspaceConnectionGateway } from "@/test/FakeWorkspaceConnectionGateway";
import { WorkspaceGate } from "@/features/workspace-connection/WorkspaceGate";

function SidebarDialogPreview() {
  const gateways = useMemo(() => {
    const docs = new FakeDocsRepositoryGateway();
    docs.workspaces = [{id: "docs:test", title: "Test docs", project: null, docsRepository: {repositoryId: "R_DOCS", fullName: "team/docs"}}];
    docs.activeWorkspaceId = "docs:test";
    return {docs, project: new FakeProjectBoardGateway(), repository: FakeWorkspaceConnectionGateway.connected()};
  }, []);
  return <ActiveProjectProvider projectGateway={gateways.project} docsRepositoryGateway={gateways.docs}><Routes><Route element={<AppShell docsRepositoryGateway={gateways.docs} repositoryGateway={gateways.repository}/>}><Route index element={<h1>Documents</h1>}/></Route></Routes></ActiveProjectProvider>;
}

function ShellPreview() {
  return (
    <Routes>
      <Route element={<WorkspaceGate />}>
        <Route element={<AppShell />}>
          <Route
            index
            element={(
              <div className="p-[var(--page-padding-inline)]">
                <section aria-label="Shell content" className="rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface)] p-[var(--space-5)]">
                  <h2 className="m-0 text-[length:var(--font-h1-size)] leading-[var(--font-h1-line)] text-[var(--color-text-strong)]">Main content</h2>
                  <p className="mb-0 mt-[var(--space-2)] text-[var(--color-text-muted)]">페이지 조합 없이 Shell의 main 영역만 검수합니다.</p>
                </section>
              </div>
            )}
          />
        </Route>
      </Route>
    </Routes>
  );
}

const meta = {
  id: "patterns-appshell", title: "UI 컴포넌트/패턴/AppShell",
  component: AppShell,
  parameters: {
    layout: "fullscreen",
  },
} satisfies Meta<typeof AppShell>;

export default meta;

type Story = StoryObj<typeof meta>;

export const SidebarDialogResize: Story = {
  decorators: [withAppProviders({router: {initialEntries: ["/"]}})],
  render: () => <SidebarDialogPreview />,
};

export const Default: Story = {
  decorators: [withAppProviders({ router: { initialEntries: ["/"] } })],
  render: () => <ShellPreview />,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("navigation", { name: "주 메뉴" })).toBeVisible();
    await expect(canvas.getByRole("heading", { name: "Main content" })).toBeVisible();
    await expect(canvas.queryByRole("status")).not.toBeInTheDocument();
  },
};

export const ReauthenticationRequired: Story = {
  decorators: [
    withAppProviders({
      workspace: { authState: { status: "reauthentication_required" } },
      router: { initialEntries: ["/"] },
    }),
  ],
  render: () => <ShellPreview />,
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await expect(await page.findByRole("button", { name: "다시 로그인" })).toBeVisible();
    await expect(page.queryByRole("navigation", { name: "주 메뉴" })).not.toBeInTheDocument();
  },
};

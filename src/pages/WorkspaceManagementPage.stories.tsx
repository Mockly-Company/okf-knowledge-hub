import { useMemo } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { WorkspaceManagementPage } from "@/features/workspace-management/WorkspaceManagementPage";
import { FakeWorkspaceManagementGateway } from "@/test/FakeWorkspaceManagementGateway";

function ManagementPreview({ scenario = "default" }: { scenario?: "default" | "stale" | "unavailable" }) {
  const gateway = useMemo(() => {
    const fake = new FakeWorkspaceManagementGateway();
    if (fake.readResult.status === "live") {
      fake.readResult.detail = { ...fake.readResult.detail, workspace: { ...fake.readResult.detail.workspace,
        codeRepositories: [{ key: "product", label: "Product", github: { id: "R_PRODUCT", full_name: "example-team/product" }, roles: ["frontend", "backend"] }],
        projects: [{ id: "P_PRODUCT", owner: "example-team", number: 3 }, { id: "P_OPS", owner: "example-team", number: 8 }],
        projectTitles: { P_PRODUCT: "제품 개발", P_OPS: "운영 개선" }, defaultProjectId: "P_PRODUCT",
        provenance: { ...fake.readResult.detail.workspace.provenance, fetchedAtUnix: Math.floor(Date.now() / 1000) },
      } };
      const error = { code: "github_network_error", message: "네트워크를 확인해 주세요.", recovery: "retry", details: {} };
      if (scenario === "stale") fake.readResult = { status: "stale", detail: fake.readResult.detail, error };
      if (scenario === "unavailable") fake.readResult = { status: "unavailable", source: fake.readResult.detail.workspace.sourceRepository, error };
    }
    return fake;
  }, [scenario]);
  return <main style={{ padding: "var(--page-padding-inline)", maxWidth: 1120 }}><WorkspaceManagementPage gateway={gateway} /></main>;
}

const meta = { title: "Pages/WorkspaceManagement", component: ManagementPreview, parameters: { layout: "fullscreen" } } satisfies Meta<typeof ManagementPreview>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(await page.findByRole("button", { name: "Example workspace" }));
    await expect(await page.findByRole("heading", { name: "연결된 저장소" })).toBeVisible();
    await expect(page.getByText("제품 개발 · #3")).toBeVisible();
    await expect(page.getByText("기본", { exact: true })).toBeVisible();
    await expect(page.queryByRole("button", { name: "저장소에서 가져오기" })).not.toBeInTheDocument();
    const rows = canvasElement.querySelectorAll(".workspace-management-row");
    for (const row of rows) {
      await expect(Math.abs(row.getBoundingClientRect().height - rows[0].getBoundingClientRect().height)).toBeLessThanOrEqual(0.5);
      const section = row.closest("section");
      const heading = section?.querySelector("h2");
      if (heading) await expect(Math.abs(row.getBoundingClientRect().left - heading.getBoundingClientRect().left)).toBeLessThanOrEqual(1);
      await expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
    }
    await userEvent.click(page.getByRole("button", { name: "Workspaces" }));
    await expect(await page.findByRole("heading", { level: 1, name: "Workspaces" })).toBeVisible();
  },
};
export const Stale: Story = { args: { scenario: "stale" } };
export const Unavailable: Story = { args: { scenario: "unavailable" } };

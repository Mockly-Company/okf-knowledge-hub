import { useMemo, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { Button } from "@/components/ui/button";
import { FakeWorkspaceManagementGateway, managementPreview, managementSource } from "@/test/FakeWorkspaceManagementGateway";
import { WorkspaceImportDialog } from "./WorkspaceImportDialog";

function ImportPreview({ scenario = "default" }: { scenario?: "default" | "fork" | "failure" | "pending" }) {
  const gateway = useMemo(() => {
    const fake = new FakeWorkspaceManagementGateway();
    if (scenario === "fork") fake.preview = { ...managementPreview, requiresForkConfirmation: true };
    if (scenario === "failure") fake.confirmationFailure = { message: "저장하지 못했어요. 다시 시도해 주세요." };
    if (scenario === "pending") fake.previewImplementation = () => new Promise(resolve => setTimeout(() => resolve(managementPreview), 5000));
    return fake;
  }, [scenario]);
  const [open, setOpen] = useState(true);
  const [registered, setRegistered] = useState(false);
  return <><Button onClick={() => setOpen(true)}>저장소에서 가져오기</Button>{registered && <p role="status">워크스페이스를 등록했어요.</p>}<WorkspaceImportDialog open={open} onOpenChange={setOpen} gateway={gateway} onRegistered={() => setRegistered(true)} /></>;
}

const meta = { title: "Features/WorkspaceManagement/Import", component: ImportPreview, parameters: { layout: "padded" } } satisfies Meta<typeof ImportPreview>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(await page.findByRole("button", { name: managementSource.fullName }));
    await waitFor(() => expect(page.getByText("Example workspace")).toBeVisible());
    const dialog = page.getByRole("dialog");
    const viewport = canvasElement.ownerDocument.defaultView!;
    await waitFor(() => expect(Math.abs(dialog.getBoundingClientRect().height - Math.min(640, viewport.innerHeight - 48))).toBeLessThanOrEqual(1));
    const box = dialog.getBoundingClientRect();
    await expect(box.top).toBeGreaterThanOrEqual(0);
    await expect(box.bottom).toBeLessThanOrEqual(viewport.innerHeight);
    await expect(Math.abs(box.height - Math.min(640, viewport.innerHeight - 48))).toBeLessThanOrEqual(1);
    const header = dialog.querySelector("header")!;
    const body = dialog.querySelector("header + div")!;
    await expect(body.getBoundingClientRect().top - header.getBoundingClientRect().bottom).toBeGreaterThanOrEqual(16);
    await expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
    await userEvent.click(page.getByRole("button", { name: "등록" }));
    await waitFor(() => expect(page.getByRole("status")).toHaveTextContent("워크스페이스를 등록했어요."));
  },
};
export const Fork: Story = { args: { scenario: "fork" } };
export const SaveFailure: Story = { args: { scenario: "failure" } };
export const PendingLookup: Story = { args: { scenario: "pending" } };

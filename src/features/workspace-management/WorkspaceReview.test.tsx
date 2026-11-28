import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { FakeWorkspaceManagementGateway, managementDefinition } from "@/test/FakeWorkspaceManagementGateway";
import { createEditState } from "./workspace-edit";
import { WorkspaceReview } from "./WorkspaceReview";
afterEach(cleanup);
it("makes a required legacy format conversion visible before saving", async () => {
  const gateway = new FakeWorkspaceManagementGateway();
  const session = await gateway.beginEdit({ mode: "existing", workspaceId: managementDefinition.id });
  const preview = { ...await gateway.prepareChange(session.draftId, session.revision), schemaVersionChange: { from: 1, to: 2 } };
  render(<WorkspaceReview state={createEditState(session, "A")} preview={preview} />);
  expect(screen.getByRole("heading", { name: "설정 형식" })).toBeInTheDocument();
  expect(screen.getByText("버전 1")).toBeInTheDocument();
  expect(screen.getByText("버전 2")).toBeInTheDocument();
});

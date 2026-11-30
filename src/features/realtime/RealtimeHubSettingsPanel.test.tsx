import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceConnectionProvider } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import { FakeRealtimeHubGateway } from "@/test/FakeRealtimeHubGateway";
import { FakeWorkspaceConnectionGateway } from "@/test/FakeWorkspaceConnectionGateway";
import { TestQueryProvider } from "@/test/queryTestUtils";
import { RealtimeHubProvider } from "./RealtimeHubProvider";
import { RealtimeHubSettingsPanel } from "./RealtimeHubSettingsPanel";

afterEach(cleanup);

describe("RealtimeHubSettingsPanel", () => {
  it("saves Cloudflare Worker URL, displays webhook URL, and disconnects cleanly", async () => {
    const user = userEvent.setup();
    const realtimeGateway = new FakeRealtimeHubGateway();

    render(
      <TestQueryProvider>
        <WorkspaceConnectionProvider
          gateway={FakeWorkspaceConnectionGateway.connected()}
        >
          <RealtimeHubProvider gateway={realtimeGateway}>
            <RealtimeHubSettingsPanel />
          </RealtimeHubProvider>
        </WorkspaceConnectionProvider>
      </TestQueryProvider>,
    );

    expect(await screen.findByText("미설정")).toBeVisible();

    const input = screen.getByLabelText("Worker URL");
    await user.type(input, "https://okhub-hub.example.workers.dev/");
    await user.click(screen.getByRole("button", { name: "저장" }));

    await waitFor(() => expect(screen.getByText("연결됨")).toBeVisible());
    expect(
      screen.getByText("https://okhub-hub.example.workers.dev/webhooks/github"),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "해제" }));
    await waitFor(() => expect(screen.getByText("미설정")).toBeVisible());
  });
});

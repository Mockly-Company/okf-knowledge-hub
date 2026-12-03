import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Pin, PinOff } from "lucide-react";
import { IconButton } from "@/components/ui/button";
import type { ProjectBoardGateway } from "@/features/project-board/ProjectBoardGateway";
import { useOptionalRealtimeHub } from "@/features/realtime/RealtimeHubProvider";
import { ChatPage } from "./ChatPage";

export function StandaloneChatWindowPage({
  projectBoardGateway,
}: {
  projectBoardGateway?: ProjectBoardGateway;
}) {
  const [searchParams] = useSearchParams();
  const realtime = useOptionalRealtimeHub();
  const workspaceId = searchParams.get("workspaceId")?.trim() || null;
  const title = searchParams.get("title")?.trim() || null;
  const transferId = searchParams.get("draftTransfer") || undefined;
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);

  async function toggleAlwaysOnTop() {
    if (!realtime) return;
    const next = !alwaysOnTop;
    setAlwaysOnTop(next);
    try {
      await realtime.gateway.setChatWindowAlwaysOnTop(next);
    } catch {
      setAlwaysOnTop(!next);
    }
  }

  return (
    <ChatPage
      standalone
      draftTransferId={transferId}
      workspaceIdOverride={workspaceId}
      workspaceTitleOverride={title}
      projectBoardGateway={projectBoardGateway}
      headerExtraActions={
        <IconButton
          type="button"
          label="항상 위 고정"
          tooltip
          aria-pressed={alwaysOnTop}
          className={alwaysOnTop
            ? "bg-[var(--color-primary-soft)] text-[var(--color-primary-text)] data-[loading=false]:hover:!bg-[var(--color-primary-soft-pressed)] data-[loading=false]:active:!bg-[var(--color-primary-soft-pressed)]"
            : undefined}
          onClick={() => void toggleAlwaysOnTop()}
        >
          {alwaysOnTop ? (
            <Pin aria-hidden="true" strokeWidth={1.75} />
          ) : (
            <PinOff aria-hidden="true" strokeWidth={1.75} />
          )}
        </IconButton>
      }
    />
  );
}

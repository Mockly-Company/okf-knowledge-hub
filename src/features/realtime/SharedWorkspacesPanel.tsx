import { Download, RefreshCw } from "lucide-react";
import { StatusBadge } from "@/components/patterns/StatusBadge";
import { Button, IconButton } from "@/components/ui/button";
import type { WorkspaceSourceRef } from "@/features/workspace-management/model";
import { useOptionalRealtimeHub } from "./RealtimeHubProvider";

export interface SharedWorkspacesPanelProps {
  registeredWorkspaceIds: Set<string>;
  onImport(source: WorkspaceSourceRef): void;
}

export function SharedWorkspacesPanel({
  registeredWorkspaceIds,
  onImport,
}: SharedWorkspacesPanelProps) {
  const realtime = useOptionalRealtimeHub();

  if (!realtime || realtime.status.state !== "connected") {
    return null;
  }

  const available = realtime.sharedWorkspaces.filter(
    (item) => !registeredWorkspaceIds.has(item.workspaceId),
  );

  return (
    <section
      aria-labelledby="shared-workspaces-heading"
      className="mt-[var(--space-6)] rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface)] p-[var(--space-4)]"
    >
      <div className="flex items-center justify-between gap-[var(--space-2)]">
        <div className="flex items-center gap-[var(--space-2)]">
          <h3
            id="shared-workspaces-heading"
            className="m-0 text-[length:var(--font-group-size)] font-[number:var(--font-weight-section-title)] text-[var(--color-text-strong)]"
          >
            팀에서 공유된 워크스페이스
          </h3>
          <StatusBadge tone="info">{`${available.length}`}</StatusBadge>
        </div>
        <IconButton
          label="공유 워크스페이스 새로고침"
          disabled={realtime.isLoadingSharedWorkspaces}
          onClick={() => void realtime.refreshSharedWorkspaces()}
        >
          <RefreshCw aria-hidden="true" strokeWidth={1.75} />
        </IconButton>
      </div>

      <p className="m-0 mt-[var(--space-1)] text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
        팀원이 연결한 기준 저장소 구성을 바로 가져와 이 기기에 등록합니다.
      </p>

      {available.length === 0 ? (
        <p className="m-0 mt-[var(--space-3)] text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
          새로 가져올 팀 공유 워크스페이스가 없습니다.
        </p>
      ) : (
        <ul className="m-0 mt-[var(--space-3)] grid list-none gap-[var(--space-2)] p-0">
          {available.map((item) => (
            <li
              key={item.workspaceId}
              className="flex flex-wrap items-center justify-between gap-[var(--space-3)] rounded-[var(--radius-md)] border border-[var(--color-border)] px-[var(--space-3)] py-[var(--space-2)]"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate font-[number:var(--font-weight-control)] text-[var(--color-text-strong)]">
                  {item.name}
                </div>
                <div className="truncate text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
                  {`${item.baseRepositoryFullName} · 공유 @${item.updatedByLogin}`}
                </div>
              </div>
              <Button
                type="button"
                variant="secondary"
                onClick={() =>
                  onImport({
                    repositoryId: item.baseRepositoryId,
                    fullName: item.baseRepositoryFullName,
                  })
                }
              >
                <Download aria-hidden="true" strokeWidth={1.75} />
                가져오기
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

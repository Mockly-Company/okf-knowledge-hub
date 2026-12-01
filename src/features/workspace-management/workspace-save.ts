import type { WorkspaceError, WorkspaceSourceRef } from "./model";
export type SaveOutcome =
  | { status: "saved"; requestId: string; workspaceId: string; commit: string; localRegistrationPending: boolean; registrationSuperseded?: boolean; error: WorkspaceError | null }
  | { status: "unknown"; requestId: string; error: WorkspaceError | null }
  | { status: "retryable_not_started" | "conflict" | "denied" | "failed"; requestId: string; message: string };
export interface PendingWorkspaceChanges { items: Array<{ requestId: string; workspaceId: string; source: WorkspaceSourceRef }>; hasMore: boolean }
export function unresolvedSave(outcome: SaveOutcome | null): boolean { return outcome?.status === "unknown" || (outcome?.status === "saved" && outcome.localRegistrationPending); }

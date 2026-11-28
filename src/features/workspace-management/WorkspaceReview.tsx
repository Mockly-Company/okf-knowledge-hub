import type { WorkspaceChangePreview, WorkspaceEditState } from "./workspace-edit";
import { WorkspaceDraftSummary } from "./WorkspaceDraftSummary";

/** Display only the server-prepared draft, never a second client diff/payload. */
export function WorkspaceReview({ state, preview }: { state: WorkspaceEditState; preview: WorkspaceChangePreview }) {
  return <WorkspaceDraftSummary schemaVersionChange={preview.schemaVersionChange} state={{ ...state, session: { ...state.session, mode: preview.mode, source: preview.source, baseCommit: preview.baseCommit, initialDraft: preview.initialDraft }, draft: preview.draft }} />;
}

import type { WorkspaceChangePreview, WorkspaceEditState } from "./workspace-edit";
import { WorkspaceDraftSummary } from "./WorkspaceDraftSummary";

/** Display only the server-prepared draft, never a second client diff/payload. */
export function WorkspaceReview({ state, preview }: { state: WorkspaceEditState; preview: WorkspaceChangePreview }) {
  const confirmed={ ...state, session: { ...state.session, mode: preview.mode, source: preview.source, baseCommit: preview.baseCommit, initialDraft: preview.initialDraft }, draft: preview.draft };
  return <><WorkspaceDraftSummary schemaVersionChange={preview.schemaVersionChange} state={confirmed} />{preview.reconfirmationRequired&&<section aria-label="저장 후 연결"><h2>저장 후 연결</h2><WorkspaceDraftSummary state={{...confirmed,session:{...confirmed.session,mode:"new"}}}/></section>}</>;
}

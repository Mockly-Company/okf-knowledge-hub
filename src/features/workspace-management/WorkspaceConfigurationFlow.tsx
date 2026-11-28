import { PageHeader } from "@/components/patterns/PageHeader";
import { Button } from "@/components/ui/button";
import { RepositoryPicker } from "./RepositoryPicker";
import { RepositoryPurposePanel } from "./RepositoryPurposePanel";
import { BoardPicker } from "./BoardPicker";
import { WorkspaceReview } from "./WorkspaceReview";
import { canReviewEdit, type EditStep } from "./workspace-edit";
import type { useWorkspaceEditor } from "./useWorkspaceEditor";
import type { WorkspaceManagementGateway } from "./WorkspaceManagementGateway";
import "./workspace-management.css";
interface Props { editor: ReturnType<typeof useWorkspaceEditor>; gateway: WorkspaceManagementGateway; authorityKey: string; onCancel(): void; onReview?(): void }
const titles: Record<EditStep, string> = { repositories: "저장소 선택", purposes: "저장소 용도", boards: "프로젝트 보드 선택", review: "확인" };
export function WorkspaceConfigurationFlow({ editor, gateway, authorityKey, onCancel, onReview }: Props) {
  const state = editor.state;
  if (!state) return null;
  async function advance(step: EditStep) { if (await (step === "review" ? editor.prepare() : editor.sync())) editor.dispatch({ type: "navigate", draftId: state!.session.draftId, step }); }
  function back(step: EditStep) { editor.dispatch({ type: "navigate", draftId: state!.session.draftId, step }); }
  return <div className="workspace-management workspace-configuration-flow">
    <nav className="workspace-management-breadcrumb" aria-label="경로"><Button variant="ghost" onClick={onCancel}>Workspaces</Button><span aria-hidden="true">/</span><span>{state.session.workspaceName}</span></nav>
    <PageHeader title={titles[state.step]} />
    {editor.error && <p role="alert">{editor.error}</p>}
    {state.step === "repositories" && <RepositoryPicker gateway={gateway} state={state} authorityKey={authorityKey} dispatch={editor.dispatch} onCancel={onCancel} submitting={editor.busy} onNext={() => void advance("purposes")} />}
    {state.step === "purposes" && <RepositoryPurposePanel gateway={gateway} state={state} authorityKey={authorityKey} dispatch={editor.dispatch} submitting={editor.busy} onBack={() => back("repositories")} onNext={() => void advance("boards")} />}
    {state.step === "boards" && <BoardPicker gateway={gateway} state={state} authorityKey={authorityKey} dispatch={editor.dispatch} submitting={editor.busy} onBack={() => back("purposes")} onNext={() => void advance("review")} />}
    {state.step === "review" && <div className="workspace-flow-review">{editor.preview && <WorkspaceReview state={state} preview={editor.preview} />}<div className="workspace-picker-footer workspace-flow-actions"><Button variant="secondary" onClick={() => { back("boards"); void editor.dismissPreview(); }}>이전</Button><Button disabled={!onReview || !editor.preview || !canReviewEdit(state)} loading={editor.busy} onClick={onReview}>{state.session.mode === "new" ? "연결" : "저장"}</Button></div></div>}
  </div>;
}

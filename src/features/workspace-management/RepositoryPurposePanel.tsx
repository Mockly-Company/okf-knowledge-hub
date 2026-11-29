import { useCallback, useState, type Dispatch } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { StatusBadge } from "@/components/patterns/StatusBadge";
import type { WorkspaceManagementGateway } from "./WorkspaceManagementGateway";
import { editIssues, type WorkspaceEditAction, type WorkspaceEditState, type RepositoryUse } from "./workspace-edit";
import { RepositoryFolderTree } from "./RepositoryFolderTree";
import "./workspace-management.css";

interface Props {
  gateway: Pick<WorkspaceManagementGateway, "listFolders">;
  state: WorkspaceEditState; authorityKey: string; dispatch: Dispatch<WorkspaceEditAction>;
  onNext(): void; onBack(): void;
  submitting?: boolean;
  backLabel?: string; nextLabel?: string;
  initialRepositoryId?: string;
}
type Availability = { loading: boolean; error: boolean; ready: boolean };
export function RepositoryPurposePanel({ gateway, state, authorityKey, dispatch, onNext, onBack, submitting = false, backLabel = "이전", nextLabel = "다음", initialRepositoryId }: Props) {
  const [selected, setSelected] = useState<string | null>(initialRepositoryId ?? state.draft.repositories[0]?.repository.id ?? null);
  const [availability, setAvailability] = useState<Record<string, Availability>>({});
  const active = state.draft.repositories.find(row => row.repository.id === selected);
  const activeId = active?.repository.id;
  const available = useCallback((value: Availability) => {
    if (activeId) setAvailability(previous => previous[activeId]?.loading === value.loading && previous[activeId]?.error === value.error && previous[activeId]?.ready === value.ready ? previous : { ...previous, [activeId]: value });
  }, [activeId]);
  const enabled = state.status === "active" && state.authorityKey === authorityKey && Date.now() / 1000 < state.session.expiresAtUnix;
  const unavailable = state.draft.repositories.filter(row => row.uses.includes("document")).some(row => {
    const status = availability[row.repository.id];
    if (status) return status.loading || status.error || !status.ready;
    return !state.session.initialDraft.repositories.some(old => old.repository.id === row.repository.id && old.uses.includes("document"));
  });
  function setUse(use: RepositoryUse, checked: boolean) {
    if (active && enabled) dispatch({ type: "setUses", draftId: state.session.draftId, repositoryId: active.repository.id, uses: checked ? [...active.uses, use] : active.uses.filter(value => value !== use) });
  }
  return <section className="workspace-purpose" aria-label="저장소 용도 설정">
    <div className="workspace-purpose-body" data-detail={active ? "true" : "false"}>
      <nav className="workspace-purpose-repositories" aria-label="선택한 저장소"><ul>{state.draft.repositories.map(row => <li key={row.repository.id}><Button variant="ghost" className="workspace-purpose-repository" aria-label={row.repository.full_name} aria-current={row.repository.id === selected ? "page" : undefined} onClick={() => setSelected(row.repository.id)}><span className="truncate" title={row.repository.full_name}>{row.repository.full_name}</span><span className="workspace-purpose-chips" aria-hidden="true">{row.uses.includes("document") && <StatusBadge>문서</StatusBadge>}{row.uses.includes("code") && <StatusBadge>코드</StatusBadge>}</span></Button></li>)}</ul></nav>
      <div className="workspace-purpose-detail">
        {active ? <>
          <Button variant="ghost" className="workspace-purpose-back" onClick={() => setSelected(null)}>저장소 목록</Button>
          <h2 className="workspace-purpose-name" title={active.repository.full_name}>{active.repository.full_name}</h2>
          <fieldset disabled={!enabled} className="workspace-purpose-uses"><legend>용도</legend><div><label><Checkbox checked={active.uses.includes("document")} onChange={event => setUse("document", event.target.checked)} />문서</label><label><Checkbox checked={active.uses.includes("code")} onChange={event => setUse("code", event.target.checked)} />코드</label></div></fieldset>
          <RepositoryFolderTree draftId={state.session.draftId} repositoryId={active.repository.id} authorityKey={authorityKey} gateway={gateway} rules={active.folderRules} disabled={!enabled || !active.uses.includes("document")} onChange={rules => dispatch({ type: "setFolderRules", draftId: state.session.draftId, repositoryId: active.repository.id, rules })} onAvailabilityChange={available} />
        </> : <p className="workspace-picker-empty">저장소를 선택해 주세요.</p>}
      </div>
    </div>
    <div className="workspace-picker-footer"><Button variant="secondary" onClick={onBack}>{backLabel}</Button><Button loading={submitting} disabled={!enabled || unavailable || editIssues(state.draft).length > 0} onClick={onNext}>{nextLabel}</Button></div>
  </section>;
}

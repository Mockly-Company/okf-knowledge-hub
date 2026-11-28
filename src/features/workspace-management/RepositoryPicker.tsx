import { useEffect, useId, useRef, useState, type Dispatch } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import type { GithubRepositorySummary } from "@/features/workspace-connection/model/protocol";
import type { WorkspaceManagementGateway } from "./WorkspaceManagementGateway";
import type { WorkspaceEditAction, WorkspaceEditState } from "./workspace-edit";
import "./workspace-management.css";

export interface RepositoryPickerProps {
  gateway: Pick<WorkspaceManagementGateway, "listRepositories">;
  state: WorkspaceEditState;
  authorityKey: string;
  dispatch: Dispatch<WorkspaceEditAction>;
  onNext(): void;
  onCancel?(): void;
  submitting?: boolean;
}
function errorMessage(error: unknown): string {
  return error !== null && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : "저장소 목록을 불러오지 못했어요.";
}

export function RepositoryPicker({ gateway, state, authorityKey, dispatch, onNext, onCancel, submitting = false }: RepositoryPickerProps) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<GithubRepositorySummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [loadedScope, setLoadedScope] = useState<string | null>(null);
  const scope = `${state.session.draftId}:${authorityKey}`;
  const bulk = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    setItems([]); setLoading(true); setError(null); setLoadedScope(null);
    void (async () => {
      const repositories = new Map<string, GithubRepositorySummary>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      try {
        do {
          const page = await gateway.listRepositories(cursor);
          if (cancelled) return;
          for (const repository of page.items) repositories.set(repository.id, repository);
          setItems([...repositories.values()].sort((a, b) => a.fullName.localeCompare(b.fullName)));
          if (page.nextCursor !== null && (!page.nextCursor || cursors.has(page.nextCursor))) throw new Error("저장소 목록을 끝까지 불러오지 못했어요. 다시 시도해 주세요.");
          if (page.nextCursor !== null) cursors.add(page.nextCursor);
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        if (!cancelled) setLoadedScope(scope);
      } catch (failure) { if (!cancelled) setError(errorMessage(failure)); }
      finally { if (!cancelled) setLoading(false); }
    })();
    return () => { cancelled = true; };
  }, [gateway, scope, retry]);

  const selected = new Set(state.draft.repositories.map(row => row.repository.id));
  const visible = items.filter(row => row.fullName.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const all = visible.length > 0 && visible.every(row => selected.has(row.id));
  const some = visible.some(row => selected.has(row.id));
  useEffect(() => { if (bulk.current) bulk.current.indeterminate = some && !all; }, [some, all]);
  const complete = !loading && error === null && loadedScope === scope;
  const accessible = new Set(items.map(row => row.id));
  const unavailable = complete ? state.draft.repositories.filter(row => !accessible.has(row.repository.id)) : [];
  const active = state.status === "active" && state.authorityKey === authorityKey;
  function toggle(row: GithubRepositorySummary, checked: boolean) {
    if (!active) return;
    dispatch(checked ? { type: "addRepository", draftId: state.session.draftId, repository: { id: row.id, full_name: row.fullName } } : { type: "removeRepository", draftId: state.session.draftId, repositoryId: row.id });
  }
  return <section className="workspace-picker" aria-label="저장소 선택">
    <label className="sr-only" htmlFor={id}>저장소 검색</label>
    <Input id={id} type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="저장소 검색" />
    {items.length > 0 && <label className="workspace-picker-bulk"><Checkbox ref={bulk} checked={all} disabled={!active || visible.length === 0} onChange={event => visible.forEach(row => toggle(row, event.target.checked))} />검색 결과 전체 선택</label>}
    <div className="workspace-picker-scroll" role="region" aria-label="저장소 목록" tabIndex={0}>
      <ul className="workspace-picker-list">
        {visible.map(row => <li key={row.id}><label className="workspace-picker-row"><Checkbox checked={selected.has(row.id)} disabled={!active} onChange={event => toggle(row, event.target.checked)} aria-label={row.fullName} /><span className="truncate" title={row.fullName}>{row.fullName}</span></label></li>)}
        {unavailable.map(row => <li key={row.repository.id}><label className="workspace-picker-row"><Checkbox checked disabled={!active} aria-label={row.repository.full_name} onChange={() => dispatch({ type: "removeRepository", draftId: state.session.draftId, repositoryId: row.repository.id })} /><span className="truncate">{row.repository.full_name}</span><span className="workspace-picker-unavailable">조회할 수 없음</span></label></li>)}
      </ul>
      {complete && items.length === 0 && unavailable.length === 0 && <p className="workspace-picker-empty">선택할 저장소가 없어요.</p>}
      {complete && items.length > 0 && visible.length === 0 && unavailable.length === 0 && <p className="workspace-picker-empty">검색 결과가 없어요.</p>}
      {loading && <p role="status" className="workspace-picker-empty">불러오는 중…</p>}
      {error !== null && <div role="alert" className="workspace-picker-error"><p>{error}</p><Button variant="secondary" onClick={() => setRetry(value => value + 1)}>다시 시도</Button></div>}
    </div>
    <div className="workspace-picker-footer workspace-flow-actions">{onCancel && <Button variant="secondary" onClick={onCancel}>취소</Button>}<Button loading={submitting} disabled={!active || !complete || selected.size === 0 || unavailable.length > 0} onClick={onNext}>다음</Button></div>
  </section>;
}

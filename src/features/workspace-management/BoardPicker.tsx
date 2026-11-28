import { useEffect, useRef, useState, type Dispatch } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { StatusBadge } from "@/components/patterns/StatusBadge";
import type { WorkspaceManagementGateway } from "./WorkspaceManagementGateway";
import type { ProjectCandidate } from "./model";
import type { WorkspaceEditAction, WorkspaceEditState } from "./workspace-edit";
import "./workspace-management.css";

interface Props { gateway: Pick<WorkspaceManagementGateway, "listProjectCandidates" | "resolveProjectCandidate">; state: WorkspaceEditState; authorityKey: string; dispatch: Dispatch<WorkspaceEditAction>; onNext(): void; onBack(): void; submitting?: boolean; backLabel?: string; nextLabel?: string }
interface Row { id: string; owner: string; number: number; scope?: "organization" | "user"; title: string }
const describe = (error: unknown) => error !== null && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : "보드를 확인하지 못했어요.";
export function BoardPicker({ gateway, state, authorityKey, dispatch, onNext, onBack, submitting = false, backLabel = "이전", nextLabel = "다음" }: Props) {
  const [items, setItems] = useState<ProjectCandidate[]>([]), [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [truncated, setTruncated] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null), [actionError, setActionError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0), [loadedScope, setLoadedScope] = useState<string | null>(null);
  const generation = useRef(0), operation = useRef(false), bulk = useRef<HTMLInputElement>(null);
  const scope = `${state.session.draftId}:${authorityKey}`;
  useEffect(() => {
    const current = ++generation.current;
    operation.current = false; setBusy(false); setItems([]); setQuery(""); setLoading(true); setTruncated(false); setCatalogError(null); setActionError(null); setLoadedScope(null);
    void (async () => {
      const rows = new Map<string, ProjectCandidate>(), cursors = new Set<string>();
      let continuation: string | undefined;
      try {
        do {
          const page = await gateway.listProjectCandidates(state.session.draftId, continuation);
          if (current !== generation.current) return;
          page.items.forEach(item => rows.set(item.id, item)); setItems([...rows.values()]);
          if (page.truncated) setTruncated(true);
          if (page.hasMore && (!page.continuation || cursors.has(page.continuation))) throw new Error("보드 목록을 끝까지 불러오지 못했어요.");
          if (page.continuation) cursors.add(page.continuation);
          continuation = page.hasMore ? page.continuation! : undefined;
        } while (continuation);
        if (current === generation.current) setLoadedScope(scope);
      } catch (error) { if (current === generation.current) setCatalogError(describe(error)); }
      finally { if (current === generation.current) setLoading(false); }
    })();
    return () => { generation.current++; };
  }, [gateway, scope, retry, state.session.draftId]);
  const enabled = state.status === "active" && state.authorityKey === authorityKey && Date.now() / 1000 < state.session.expiresAtUnix;
  const complete = !loading && catalogError === null && loadedScope === scope;
  const selected = new Set(state.draft.projects.map(project => project.id));
  const rows = new Map<string, Row>(items.map(item => [item.id, item]));
  for (const project of state.draft.projects) if (!rows.has(project.id)) rows.set(project.id, { ...project, title: typeof project.title === "string" ? project.title : `${project.owner} #${project.number}` });
  const visible = [...rows.values()].filter(row => `${row.title} ${row.owner} #${row.number}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const all = visible.length > 0 && visible.every(row => selected.has(row.id)), some = visible.some(row => selected.has(row.id));
  useEffect(() => { if (bulk.current) bulk.current.indeterminate = some && !all; }, [some, all]);
  function toggle(row: Row, checked: boolean) {
    if (!enabled || busy) return;
    dispatch(checked ? { type: "addProject", draftId: state.session.draftId, project: { id: row.id, owner: row.owner, number: row.number, ...(row.scope ? { scope: row.scope } : {}) } } : { type: "removeProject", draftId: state.session.draftId, projectId: row.id });
    if (checked) dispatch({ type: "setProjectTitle", draftId: state.session.draftId, projectId: row.id, title: row.title });
    setActionError(null);
  }
  async function resolveReference() {
    if (!enabled || operation.current) return;
    operation.current = true; setBusy(true); setActionError(null);
    const current = generation.current;
    try {
      const project = await gateway.resolveProjectCandidate(state.session.draftId, { kind: "reference", url: query.trim() });
      if (current !== generation.current) return;
      setItems(value => [...value.filter(item => item.id !== project.id), project]); toggle(project, true); setQuery("");
    } catch (error) { if (current === generation.current) setActionError(describe(error)); }
    finally { if (current === generation.current) { operation.current = false; setBusy(false); } }
  }
  async function next() {
    if (!enabled || !complete || operation.current) return;
    operation.current = true; setBusy(true); setActionError(null);
    const current = generation.current;
    try {
      for (const project of state.draft.projects) {
        const verified = await gateway.resolveProjectCandidate(state.session.draftId, { kind: "selected", project });
        if (current !== generation.current) return;
        if (verified.id !== project.id || verified.owner.toLocaleLowerCase() !== project.owner.toLocaleLowerCase() || verified.number !== project.number || (project.scope && verified.scope !== project.scope)) throw new Error("보드 연결 대상이 변경됐어요. 다시 선택해 주세요.");
        dispatch({ type: "setProjectTitle", draftId: state.session.draftId, projectId: project.id, title: verified.title });
      }
      if (current === generation.current) onNext();
    } catch (error) { if (current === generation.current) setActionError(describe(error)); }
    finally { if (current === generation.current) { operation.current = false; setBusy(false); } }
  }
  const reference = /^https:\/\/github\.com\//i.test(query.trim());
  return <section className="workspace-picker" aria-label="프로젝트 보드 선택">
    <div className="workspace-board-search"><Input type="search" aria-label="보드 검색" placeholder="보드 검색" value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter" && reference) void resolveReference(); }} />{reference && <Button variant="secondary" disabled={!enabled || busy} onClick={() => void resolveReference()}>주소로 추가</Button>}</div>
    {!!rows.size && <label className="workspace-picker-bulk"><Checkbox ref={bulk} checked={all} disabled={!enabled || busy || visible.length === 0} onChange={event => visible.forEach(row => toggle(row, event.target.checked))} />검색 결과 전체 선택</label>}
    <div className="workspace-picker-scroll" role="region" aria-label="보드 목록" tabIndex={0}><ul className="workspace-picker-list">{visible.map(row => <li key={row.id} className="workspace-board-row"><label className="workspace-board-identity"><Checkbox checked={selected.has(row.id)} disabled={!enabled || busy} aria-label={`${row.title} · ${row.owner} #${row.number}`} onChange={event => toggle(row, event.target.checked)} /><span className="truncate" title={`${row.title} · ${row.owner} #${row.number}`}>{row.title}<span className="workspace-board-meta"> · {row.owner} #{row.number}</span></span>{state.draft.defaultProjectId === row.id && <StatusBadge>기본</StatusBadge>}</label><div className="workspace-board-action">{selected.has(row.id) && state.draft.defaultProjectId !== row.id && <Button variant="secondary" disabled={!enabled || busy} aria-label={`${row.title} 기본으로 설정`} onClick={() => dispatch({ type: "setDefaultProject", draftId: state.session.draftId, projectId: row.id })}>기본으로 설정</Button>}</div></li>)}</ul>
      {loading && <p role="status" className="workspace-picker-empty">불러오는 중…</p>}
      {(catalogError || actionError || truncated) && <div role="alert" className="workspace-picker-error">{catalogError && <><p>{catalogError}</p><Button variant="secondary" onClick={() => setRetry(value => value + 1)}>다시 시도</Button></>}{actionError && <p>{actionError}</p>}{truncated && <p>일부 보드만 표시돼요. 목록에 없는 보드는 GitHub 주소를 붙여 넣어 추가할 수 있어요.</p>}</div>}
      {complete && !truncated && rows.size === 0 && <p className="workspace-picker-empty">선택할 보드가 없어요.</p>}
      {complete && rows.size > 0 && visible.length === 0 && !reference && <p className="workspace-picker-empty">검색 결과가 없어요.</p>}
    </div><div className="workspace-picker-footer workspace-board-footer"><Button variant="secondary" onClick={onBack}>{backLabel}</Button><Button disabled={!enabled || !complete} loading={busy || submitting} onClick={() => void next()}>{nextLabel}</Button></div>
  </section>;
}

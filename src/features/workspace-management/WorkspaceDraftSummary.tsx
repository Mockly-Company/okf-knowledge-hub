import type { RepositorySelection, WorkspaceEditDraft, WorkspaceEditState } from "./workspace-edit";
import { summarizeEdit } from "./workspace-edit";
import { StatusBadge } from "@/components/patterns/StatusBadge";

function scope(row: RepositorySelection) {
  return row.folderRules.map(rule => `${rule.path === "." ? "전체" : rule.path} (${rule.action === "include" ? "포함" : "제외"})`).join(", ");
}
function repository(row: RepositorySelection | null) {
  return row ? <><span>{row.repository.full_name}</span><span className="workspace-summary-uses">{row.uses.includes("document") && <StatusBadge>문서</StatusBadge>}{row.uses.includes("code") && <StatusBadge>코드</StatusBadge>}</span>{row.uses.includes("document") && <span className="workspace-summary-scope">{scope(row)}</span>}</> : "없음";
}
function projectLabel(draft: WorkspaceEditDraft, id: string | null, titles: Record<string, string>) { const project = draft.projects.find(p => p.id === id); return project ? `${titles[project.id] ? `${titles[project.id]} · ` : ""}${project.owner} #${project.number}` : "없음"; }
export function WorkspaceDraftSummary({ state, schemaVersionChange }: { state: WorkspaceEditState; schemaVersionChange?: { from: number; to: number } | null }) {
  const changes = summarizeEdit(state), draft = state.draft;
  return <div className="workspace-draft-summary" role="region" aria-label="구성 내용" tabIndex={0}>
    <section><h2>설정 저장소</h2><p>{state.session.source.fullName}</p></section>
    {schemaVersionChange && <section><h2>설정 형식</h2><dl className="workspace-summary-change"><dt>변경 전</dt><dd className="workspace-summary-before">버전 {schemaVersionChange.from}</dd><dt>변경 후</dt><dd className="workspace-summary-after">버전 {schemaVersionChange.to}</dd></dl></section>}
    {state.session.mode === "new" ? <>
      <section><h2>연결할 저장소</h2><ul>{draft.repositories.map(row => <li key={row.repository.id}>{repository(row)}</li>)}</ul></section>
      <section><h2>프로젝트 보드</h2>{draft.projects.length > 0 ? <ul>{draft.projects.map(p => <li key={p.id}>{projectLabel(draft, p.id, state.projectTitles)}{p.id === draft.defaultProjectId && <StatusBadge>기본</StatusBadge>}</li>)}</ul> : <p>없음</p>}</section>
    </> : <>
      {changes.repositories.length > 0 && <section><h2>저장소</h2>{changes.repositories.map(row => <div key={row.id} className="workspace-summary-change"><h3>{(row.after ?? row.before)!.repository.full_name}</h3><dl><dt>변경 전</dt><dd className="workspace-summary-before">{repository(row.before)}</dd><dt>변경 후</dt><dd className="workspace-summary-after">{repository(row.after)}</dd></dl></div>)}</section>}
      {changes.projects.length > 0 && <section><h2>프로젝트 보드</h2>{changes.projects.map(row => <dl key={row.id} className="workspace-summary-change"><dt>변경 전</dt><dd className="workspace-summary-before">{projectLabel(state.session.initialDraft, row.before?.id ?? null, state.projectTitles)}</dd><dt>변경 후</dt><dd className="workspace-summary-after">{projectLabel(draft, row.after?.id ?? null, state.projectTitles)}</dd></dl>)}</section>}
      {changes.defaultProject && <section><h2>기본 보드</h2><dl className="workspace-summary-change"><dt>변경 전</dt><dd className="workspace-summary-before">{projectLabel(state.session.initialDraft, changes.defaultProject.before, state.projectTitles)}</dd><dt>변경 후</dt><dd className="workspace-summary-after">{projectLabel(draft, changes.defaultProject.after, state.projectTitles)}</dd></dl></section>}
      {changes.repositories.length === 0 && changes.projects.length === 0 && !changes.defaultProject && <p>변경한 내용이 없어요.</p>}
    </>}
  </div>;
}

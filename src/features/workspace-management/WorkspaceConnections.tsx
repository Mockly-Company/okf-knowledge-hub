import type { Dispatch } from "react";
import { ExternalLink, Pencil, Undo2 } from "lucide-react";
import { SectionHeader } from "@/components/patterns/SectionHeader";
import { StatusBadge } from "@/components/patterns/StatusBadge";
import { Button, IconButton } from "@/components/ui/button";
import type { SharedWorkspaceDefinition, WorkspaceSourceRef } from "./model";
import { summarizeEdit, type WorkspaceEditAction, type WorkspaceEditState } from "./workspace-edit";

export interface WorkspaceConnectionActions { onAddRepository(): void; onEditRepository(id: string): void; onEditBoards(): void; onDefaultProject(id: string): void }
interface Props { workspace: SharedWorkspaceDefinition; editor?: { state: WorkspaceEditState; dispatch: Dispatch<WorkspaceEditAction> }; actions?: WorkspaceConnectionActions; busy?: boolean; onOpen(source: WorkspaceSourceRef): void }
type Kind = "added" | "removed" | "modified" | undefined;
function ChangeMark({ kind }: { kind: Kind }) { return <span className="workspace-change-mark" role={kind ? "img" : undefined} aria-label={kind === "added" ? "추가됨" : kind === "removed" ? "삭제됨" : kind === "modified" ? "수정됨" : undefined} aria-hidden={!kind}>{kind === "added" ? "+" : kind === "removed" ? "−" : kind === "modified" ? "~" : ""}</span>; }
export function WorkspaceConnections({ workspace, editor, actions, busy = false, onOpen }: Props) {
  const state = editor?.state, changes = state ? summarizeEdit(state) : null;
  const original = new Map<string, { id: string; fullName: string; uses: string[] }>();
  workspace.documentRepositories.forEach(row => original.set(row.repository.id, { id: row.repository.id, fullName: row.repository.full_name, uses: ["document"] }));
  workspace.codeRepositories.forEach(row => { const old = original.get(row.github.id); original.set(row.github.id, { id: row.github.id, fullName: row.github.full_name, uses: [...(old?.uses ?? []), "code"] }); });
  const rows = state ? [...new Set([...state.session.initialDraft.repositories.map(row => row.repository.id), ...state.draft.repositories.map(row => row.repository.id)])].map(id => { const value = state.draft.repositories.find(row => row.repository.id === id) ?? state.session.initialDraft.repositories.find(row => row.repository.id === id)!; return { id, fullName: value.repository.full_name, uses: value.uses }; }) : [...original.values()];
  const draftProjects = state?.draft.projects ?? workspace.projects, initialProjects = state?.session.initialDraft.projects ?? workspace.projects;
  const projectIds = [...new Set([...initialProjects.map(p => p.id), ...draftProjects.map(p => p.id)])];
  const defaultId = state ? state.draft.defaultProjectId : workspace.defaultProjectId;
  const disabled = busy || (state !== undefined && state.status !== "active");
  function undoRepo(id: string) { if (state) editor!.dispatch({ type: "undoRepository", draftId: state.session.draftId, repositoryId: id }); }
  function undoProject(id: string) { if (state) editor!.dispatch({ type: "undoProject", draftId: state.session.draftId, projectId: id }); }
  return <>
    <section aria-label="연결된 저장소"><SectionHeader title="연결된 저장소" actions={actions && <Button variant="ghost" disabled={disabled} onClick={actions.onAddRepository}>저장소 추가</Button>} /><ul className="workspace-edit-list">
      {rows.map(row => { const kind = changes?.repositories.find(change => change.id === row.id)?.kind; const short = row.fullName.split("/").at(-1)!; const name = rows.filter(other => other.fullName.split("/").at(-1) === short).length > 1 ? row.fullName : short; return <li key={row.id}><div className="workspace-edit-row" data-change={kind}>
        <div className="workspace-management-identity"><span className={`truncate${kind === "removed" ? " workspace-struck" : ""}`} title={row.fullName}>{name}</span><span className="workspace-connection-chips">{row.uses.includes("document") && <StatusBadge>문서</StatusBadge>}{row.uses.includes("code") && <StatusBadge>코드</StatusBadge>}</span></div>
        <div className="workspace-connection-actions"><ChangeMark kind={kind} /><div className="workspace-connection-primary">{kind === "removed" ? <Button variant="secondary" disabled={disabled} onClick={() => undoRepo(row.id)}>되돌리기</Button> : <>{actions && <IconButton label={`${row.fullName} 편집`} disabled={disabled} onClick={() => actions.onEditRepository(row.id)}><Pencil aria-hidden="true" /></IconButton>}{kind && <IconButton label={`${row.fullName} 되돌리기`} disabled={disabled} onClick={() => undoRepo(row.id)}><Undo2 aria-hidden="true" /></IconButton>}</>}</div><IconButton label={`${row.fullName} GitHub에서 열기`} onClick={() => onOpen({ repositoryId: row.id, fullName: row.fullName })}><ExternalLink aria-hidden="true" /></IconButton></div>
      </div></li>; })}
    </ul></section>
    <section aria-label="프로젝트 보드"><SectionHeader title="프로젝트 보드" actions={actions && <Button variant="ghost" disabled={disabled} onClick={actions.onEditBoards}>보드 편집</Button>} />{projectIds.length ? <ul className="workspace-edit-list">{projectIds.map(id => {
      const project = draftProjects.find(p => p.id === id) ?? initialProjects.find(p => p.id === id)!;
      const title = state?.projectTitles[id] ?? workspace.projectTitles?.[id] ?? (typeof project.title === "string" ? project.title : project.owner);
      const changed = changes?.projects.find(change => change.id === id)?.kind;
      const kind: Kind = changed ?? (changes?.defaultProject && [changes.defaultProject.before, changes.defaultProject.after].includes(id) ? "modified" : undefined);
      return <li key={id}><div className="workspace-edit-row" data-change={kind}><div className="workspace-management-identity"><span className={`truncate${kind === "removed" ? " workspace-struck" : ""}`} title={`${title} · ${project.owner} #${project.number}`}>{title} · #{project.number}</span>{defaultId === id && <StatusBadge>기본</StatusBadge>}</div><div className="workspace-connection-actions"><ChangeMark kind={kind} /><div className="workspace-connection-primary">{kind === "removed" ? <Button variant="secondary" disabled={disabled} onClick={() => undoProject(id)}>되돌리기</Button> : actions && defaultId !== id ? <Button variant="secondary" disabled={disabled} onClick={() => actions.onDefaultProject(id)}>기본으로 설정</Button> : null}</div>{kind && kind !== "removed" ? <IconButton label={`${title} 되돌리기`} disabled={disabled} onClick={() => undoProject(id)}><Undo2 aria-hidden="true" /></IconButton> : <span />}</div></div></li>;
    })}</ul> : <p className="text-[var(--color-text-muted)]">연결된 보드가 없어요.</p>}</section>
  </>;
}

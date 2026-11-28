import { ExternalLink, RefreshCw } from "lucide-react";
import { PageHeader } from "@/components/patterns/PageHeader";
import { SectionHeader } from "@/components/patterns/SectionHeader";
import { StatusBadge } from "@/components/patterns/StatusBadge";
import { Button, IconButton } from "@/components/ui/button";
import type { ManagedWorkspaceRead, SharedWorkspaceDefinition, WorkspaceSourceRef } from "./model";

interface Props {
  result: ManagedWorkspaceRead | null; title: string; titleId?: string;
  refreshing: boolean; error: string | null;
  onBack(): void; onRefresh(): void; onOpen(source: WorkspaceSourceRef): void;
}

function checkedAt(unix: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() / 1000 - unix) / 60));
  if (minutes < 1) return "방금";
  if (minutes < 60) return `${minutes}분 전`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}시간 전`;
  return new Date(unix * 1000).toLocaleDateString("ko-KR");
}

function repositories(workspace: SharedWorkspaceDefinition) {
  const entries = new Map<string, { source: WorkspaceSourceRef; document: boolean; code: boolean }>();
  for (const item of workspace.documentRepositories) entries.set(item.repository.id, { source: { repositoryId: item.repository.id, fullName: item.repository.full_name }, document: true, code: false });
  for (const item of workspace.codeRepositories) {
    const existing = entries.get(item.github.id);
    entries.set(item.github.id, { source: { repositoryId: item.github.id, fullName: item.github.full_name }, document: existing?.document ?? false, code: true });
  }
  return [...entries.values()];
}

export function WorkspaceDetail({ result, title, titleId, refreshing, error, onBack, onRefresh, onOpen }: Props) {
  const workspace = result?.status === "live" || result?.status === "stale" ? result.detail.workspace : null;
  const name = workspace?.name ?? (result?.status === "legacy" ? result.workspace.title : title);
  const readError = result?.status === "stale" || result?.status === "unavailable" ? result.error.message : null;
  return <div className="workspace-management-detail" aria-busy={refreshing}>
    <div>
      <nav aria-label="경로" className="workspace-management-breadcrumb"><Button variant="ghost" className="h-auto p-0" onClick={onBack}>Workspaces</Button><span aria-hidden="true">/</span><span aria-current="page">{name}</span></nav>
      <PageHeader title={name} titleId={titleId} />
      <div className="workspace-management-checked"><span>{workspace ? `연결 정보 확인 · ${checkedAt(workspace.provenance.fetchedAtUnix)}` : "연결 정보 확인"}</span><IconButton label="새로고침" disabled={refreshing} onClick={onRefresh}><RefreshCw aria-hidden="true" /></IconButton></div>
    </div>
    {refreshing && <p role="status">연결 정보를 확인하는 중…</p>}
    {(error || readError) && <p role="alert">{error ?? readError}{result?.status === "stale" && <span className="block">마지막 확인한 정보예요.</span>}</p>}
    {workspace?.registrationRequired && <p role="alert">연결 대상이 변경됐어요. 새 연결을 확인해 주세요.</p>}
    {workspace && <>
      <section aria-label="연결된 저장소"><SectionHeader title="연결된 저장소" /><ul className="workspace-management-rows">
        {repositories(workspace).map(item => <li key={item.source.repositoryId} className="workspace-management-row"><div className="workspace-management-identity"><span title={item.source.fullName} className="truncate">{item.source.fullName}</span>{item.document && <StatusBadge>문서</StatusBadge>}{item.code && <StatusBadge>코드</StatusBadge>}</div><IconButton label={`${item.source.fullName} GitHub에서 열기`} onClick={() => onOpen(item.source)}><ExternalLink aria-hidden="true" /></IconButton></li>)}
      </ul></section>
      <section aria-label="프로젝트 보드"><SectionHeader title="프로젝트 보드" />{workspace.projects.length ? <ul className="workspace-management-rows">{workspace.projects.map(project => <li key={project.id} className="workspace-management-row"><div className="workspace-management-identity"><span className="truncate">{workspace.projectTitles?.[project.id] ?? (typeof project.title === "string" ? project.title : project.owner)} · #{project.number}</span>{workspace.defaultProjectId === project.id && <StatusBadge>기본</StatusBadge>}</div></li>)}</ul> : <p className="text-[var(--color-text-muted)]">연결된 보드가 없어요.</p>}</section>
      <section aria-label="설정 저장소"><SectionHeader title="설정 저장소" /><div className="workspace-management-row"><span className="truncate" title={workspace.sourceRepository.fullName}>{workspace.sourceRepository.fullName}</span><IconButton label="설정 저장소 GitHub에서 열기" onClick={() => onOpen(workspace.sourceRepository)}><ExternalLink aria-hidden="true" /></IconButton></div></section>
      {workspace.targetAccess.filter(item => !item.available).map(item => <p role="alert" key={item.target}>{item.target}: {item.error?.message ?? "접근할 수 없어요."}</p>)}
    </>}
    {result?.status === "legacy" && <section><SectionHeader title="기존 연결" /><p>설정 저장소를 가져오면 이 연결을 관리할 수 있어요.</p><ul className="workspace-management-rows">{result.workspace.docsRepository && <li className="workspace-management-row">{result.workspace.docsRepository.fullName}<StatusBadge>문서</StatusBadge></li>}{result.workspace.project && <li className="workspace-management-row">{result.workspace.project.title} · #{result.workspace.project.number}</li>}</ul></section>}
  </div>;
}

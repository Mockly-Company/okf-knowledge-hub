import { ExternalLink, RefreshCw, MoreHorizontal } from "lucide-react";
import {DropdownMenu,DropdownMenuTrigger,DropdownMenuContent,DropdownMenuItem} from "@/components/ui/dropdown-menu";
import { PageHeader } from "@/components/patterns/PageHeader";
import { SectionHeader } from "@/components/patterns/SectionHeader";
import { StatusBadge } from "@/components/patterns/StatusBadge";
import { Button, IconButton } from "@/components/ui/button";
import type { ManagedWorkspaceRead, WorkspaceSourceRef } from "./model";
import { WorkspaceConnections, type WorkspaceConnectionActions } from "./WorkspaceConnections";
import type { WorkspaceEditAction, WorkspaceEditState } from "./workspace-edit";
import type { Dispatch } from "react";

interface Props {
  embedded?: boolean; result: ManagedWorkspaceRead | null; title: string; titleId?: string;
  refreshing: boolean; error: string | null;
  onBack(): void; onRefresh(): void; onOpen(source: WorkspaceSourceRef): void;
  editor?: { state: WorkspaceEditState; dispatch: Dispatch<WorkspaceEditAction> };
  actions?: WorkspaceConnectionActions; editingBusy?: boolean;
  onChangeSource?():void;onDisconnect?():void;
}

function checkedAt(unix: number): string {
  const minutes = Math.max(0, Math.floor((Date.now() / 1000 - unix) / 60));
  if (minutes < 1) return "방금";
  if (minutes < 60) return `${minutes}분 전`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}시간 전`;
  return new Date(unix * 1000).toLocaleDateString("ko-KR");
}

export function WorkspaceDetail({ embedded = false, result, title, titleId, refreshing, error, onBack, onRefresh, onOpen, editor, actions, editingBusy = false,onChangeSource,onDisconnect }: Props) {
  const workspace = result?.status === "live" || result?.status === "stale" ? result.detail.workspace : null;
  const name = workspace?.name ?? (result?.status === "legacy" ? result.workspace.title : title);
  const readError = result?.status === "stale" || result?.status === "unavailable" ? result.error.message : null;
  return <div className="workspace-management-detail" aria-busy={refreshing}>
    <div>
      <nav aria-label="경로" className="workspace-management-breadcrumb"><Button variant="ghost" className="h-auto p-0" onClick={onBack}>Workspaces</Button><span aria-hidden="true">/</span><span aria-current="page">{name}</span></nav>
      <PageHeader level={embedded ? 2 : 1} title={name} titleId={titleId} actions={onChangeSource||onDisconnect?<DropdownMenu><DropdownMenuTrigger asChild><IconButton label="워크스페이스 메뉴" disabled={editingBusy}><MoreHorizontal aria-hidden="true"/></IconButton></DropdownMenuTrigger><DropdownMenuContent align="end">{onChangeSource&&<DropdownMenuItem onSelect={onChangeSource}>설정 저장소 변경</DropdownMenuItem>}{onDisconnect&&<DropdownMenuItem onSelect={onDisconnect}>연결 해제</DropdownMenuItem>}</DropdownMenuContent></DropdownMenu>:undefined} />
      <div className="workspace-management-checked"><span>{workspace ? `연결 정보 확인 · ${checkedAt(workspace.provenance.fetchedAtUnix)}` : "연결 정보 확인"}</span><IconButton label="새로고침" disabled={refreshing || Boolean(editor)} onClick={onRefresh}><RefreshCw aria-hidden="true" /></IconButton></div>
    </div>
    {refreshing && <p role="status">연결 정보를 확인하는 중…</p>}
    {(error || readError) && <p role="alert">{error ?? readError}{result?.status === "stale" && <span className="block">마지막 확인한 정보예요.</span>}</p>}
    {workspace?.registrationRequired && <p role="alert">연결 대상이 변경됐어요. 새 연결을 확인해 주세요.</p>}
    {workspace && <>
      <WorkspaceConnections workspace={workspace} editor={editor} actions={actions} busy={editingBusy} onOpen={onOpen} />
      <section aria-label="설정 저장소"><SectionHeader title="설정 저장소" /><div className="workspace-management-row"><span className="truncate" title={workspace.sourceRepository.fullName}>{workspace.sourceRepository.fullName}</span><IconButton label="설정 저장소 GitHub에서 열기" onClick={() => onOpen(workspace.sourceRepository)}><ExternalLink aria-hidden="true" /></IconButton></div></section>
      {workspace.targetAccess.filter(item => !item.available).map(item => <p role="alert" key={item.target}>{item.target}: {item.error?.message ?? "접근할 수 없어요."}</p>)}
    </>}
    {result?.status === "legacy" && <section><SectionHeader title="기존 연결" /><p>설정 저장소를 가져오면 이 연결을 관리할 수 있어요.</p><ul className="workspace-management-rows">{result.workspace.docsRepository && <li className="workspace-management-row">{result.workspace.docsRepository.fullName}<StatusBadge>문서</StatusBadge></li>}{result.workspace.project && <li className="workspace-management-row">{result.workspace.project.title} · #{result.workspace.project.number}</li>}</ul></section>}
  </div>;
}

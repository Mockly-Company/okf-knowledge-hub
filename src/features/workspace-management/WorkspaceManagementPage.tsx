import type { WorkspaceManagementGateway } from "./WorkspaceManagementGateway";
import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { PageHeader } from "@/components/patterns/PageHeader";
import { Button, IconButton } from "@/components/ui/button";
import type { ManagedWorkspaceList, ManagedWorkspaceRead, WorkspaceSourceRef } from "./model";
import { WorkspaceImportDialog } from "./WorkspaceImportDialog";
import { WorkspaceDetail } from "./WorkspaceDetail";
import "./workspace-management.css";

export interface WorkspaceManagementPageProps { gateway: WorkspaceManagementGateway; titleId?: string; onRegistrationChange?(): Promise<void> | void }
function describe(error: unknown): string {
  return typeof error === "object" && error !== null && "message" in error && typeof error.message === "string" ? error.message : "워크스페이스를 읽지 못했어요.";
}

export function WorkspaceManagementPage({ gateway, titleId = "workspace-management-title", onRegistrationChange }: WorkspaceManagementPageProps) {
  const [list, setList] = useState<ManagedWorkspaceList | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<ManagedWorkspaceRead | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [importing, setImporting] = useState(false);
  const listGeneration = useRef(0), readGeneration = useRef(0);
  const loadList = useCallback(async () => {
    const generation = ++listGeneration.current;
    setLoading(true); setListError(null);
    try { const result = await gateway.listWorkspaces(); if (generation === listGeneration.current) setList(result); }
    catch (error) { if (generation === listGeneration.current) setListError(describe(error)); }
    finally { if (generation === listGeneration.current) setLoading(false); }
  }, [gateway]);
  const loadDetail = useCallback(async (id: string) => {
    const generation = ++readGeneration.current;
    setRefreshing(true); setDetailError(null);
    try { const result = await gateway.readWorkspace(id); if (generation === readGeneration.current) setDetail(result); }
    catch (error) { if (generation === readGeneration.current) setDetailError(describe(error)); }
    finally { if (generation === readGeneration.current) setRefreshing(false); }
  }, [gateway]);
  useEffect(() => { void loadList(); return () => { listGeneration.current += 1; }; }, [loadList]);
  useEffect(() => { if (selected) void loadDetail(selected); return () => { readGeneration.current += 1; }; }, [selected, loadDetail]);
  function back() { readGeneration.current += 1; setSelected(null); setDetail(null); setDetailError(null); }
  function choose(id: string) { readGeneration.current += 1; setDetail(null); setDetailError(null); setSelected(id); }
  function openRepository(source: WorkspaceSourceRef) { void gateway.openRepository(source).catch(error => setDetailError(describe(error))); }
  return <div className="workspace-management">
    {selected ? <WorkspaceDetail result={detail} title={list?.workspaces.find(item => item.id === selected)?.title ?? "워크스페이스"} titleId={titleId} refreshing={refreshing} error={detailError} onBack={back} onRefresh={() => void loadDetail(selected)} onOpen={openRepository} /> : <>
      <PageHeader title="Workspaces" titleId={titleId} actions={<><IconButton label="새로고침" disabled={loading} onClick={() => void loadList()}><RefreshCw aria-hidden="true" /></IconButton><Button variant="ghost" onClick={() => setImporting(true)}>저장소에서 가져오기</Button></>} />
      {loading && <p role="status">워크스페이스를 불러오는 중…</p>}
      {listError && <p role="alert">{listError}</p>}
      {list?.legacyError && <p role="alert">{list.legacyError.message}</p>}
      {list && !listError && !list.legacyError && !list.workspaces.length && <p>등록된 워크스페이스가 없어요.</p>}
      {!!list?.workspaces.length && <ul className="workspace-management-rows">{list.workspaces.map(item => <li key={item.id} className="workspace-management-list-row"><Button variant="ghost" className="workspace-management-list-button" onClick={() => choose(item.id)}><span className="truncate">{item.title ?? item.source?.fullName ?? "워크스페이스"}</span></Button>{item.error && <p role="alert">{item.error.message}</p>}</li>)}</ul>}
    </>}
    <WorkspaceImportDialog open={importing} onOpenChange={setImporting} gateway={gateway} onRegistered={() => { setImporting(false); void loadList(); void Promise.resolve(onRegistrationChange?.()).catch(error => setListError(describe(error))); }} />
  </div>;
}

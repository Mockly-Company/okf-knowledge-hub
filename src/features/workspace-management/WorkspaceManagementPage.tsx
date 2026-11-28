import type { WorkspaceManagementGateway } from "./WorkspaceManagementGateway";
import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { PageHeader } from "@/components/patterns/PageHeader";
import { Button, IconButton } from "@/components/ui/button";
import type { ManagedWorkspaceList, ManagedWorkspaceRead, WorkspaceSourceRef } from "./model";
import { WorkspaceImportDialog } from "./WorkspaceImportDialog";
import { WorkspaceDetail } from "./WorkspaceDetail";
import { RepositoryPicker } from "./RepositoryPicker";
import { RepositoryPurposePanel } from "./RepositoryPurposePanel";
import { BoardPicker } from "./BoardPicker";
import { WorkspaceReview } from "./WorkspaceReview";
import { useWorkspaceEditor } from "./useWorkspaceEditor";
import { canReviewEdit, summarizeEdit, type WorkspaceEditDraft } from "./workspace-edit";
import { useOptionalWorkspaceConnection } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import { useNavigationGuard } from "@/features/navigation/NavigationGuard";
import { Dialog, DialogBody, DialogCloseButton, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import "./workspace-management.css";

export interface WorkspaceManagementPageProps { gateway: WorkspaceManagementGateway; titleId?: string; onRegistrationChange?(): Promise<void> | void }
function describe(error: unknown): string {
  return typeof error === "object" && error !== null && "message" in error && typeof error.message === "string" ? error.message : "워크스페이스를 읽지 못했어요.";
}

export function WorkspaceManagementPage({ gateway, titleId = "workspace-management-title", onRegistrationChange }: WorkspaceManagementPageProps) {
  const connection = useOptionalWorkspaceConnection();
  const authorityKey = connection?.account.status === "authenticated" ? `account:${connection.account.user.id}` : connection?.account.status ?? "injected-gateway";
  const editor = useWorkspaceEditor(gateway, authorityKey);
  const navigation = useNavigationGuard();
  const [editDialog, setEditDialog] = useState<{ kind: "repositories" | "purposes" | "boards"; snapshot: WorkspaceEditDraft; repositoryId?: string; adding?: boolean } | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [openingEditor, setOpeningEditor] = useState(false);
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null);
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
  }, [gateway, authorityKey]);
  const loadDetail = useCallback(async (id: string) => {
    const generation = ++readGeneration.current;
    setRefreshing(true); setDetailError(null);
    try { const result = await gateway.readWorkspace(id); if (generation === readGeneration.current) setDetail(result); }
    catch (error) { if (generation === readGeneration.current) setDetailError(describe(error)); }
    finally { if (generation === readGeneration.current) setRefreshing(false); }
  }, [gateway, authorityKey]);
  useEffect(() => { void loadList(); return () => { listGeneration.current += 1; }; }, [loadList]);
  useEffect(() => { if (selected) void loadDetail(selected); return () => { readGeneration.current += 1; }; }, [selected, loadDetail]);
  useEffect(() => { setSelected(null); setDetail(null); setEditDialog(null); setReviewing(false); setPendingLeave(null); }, [authorityKey]);
  const changes = editor.state ? summarizeEdit(editor.state) : null;
  const dirty = !!changes && (changes.repositories.length > 0 || changes.projects.length > 0 || changes.defaultProject !== null);
  useEffect(() => dirty ? navigation.register(action => setPendingLeave(() => action)) : undefined, [dirty, navigation]);
  useEffect(() => { if (editor.state && !dirty && !editDialog && !reviewing && !editor.busy && !openingEditor) void editor.cancel(); }, [editor.state, dirty, editDialog, reviewing, editor.busy, openingEditor, editor.cancel]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  function requestLeave(action: () => void) { if (dirty) setPendingLeave(() => action); else { void editor.cancel(); action(); } }
  async function openEditor(kind: "repositories" | "purposes" | "boards", repositoryId?: string) {
    if (!selected || editor.busy || openingEditor) return;
    setOpeningEditor(true);
    try {
      const state = await editor.begin({ mode: "existing", workspaceId: selected });
      if (state && detail?.status === "live") for (const [projectId, title] of Object.entries(detail.detail.workspace.projectTitles ?? {})) editor.dispatch({ type: "setProjectTitle", draftId: state.session.draftId, projectId, title });
      if (state && await editor.sync()) setEditDialog({ kind, repositoryId, snapshot: structuredClone(state.draft), adding: kind === "repositories" });
    } finally { setOpeningEditor(false); }
  }
  function cancelDialog() {
    if (!editDialog || !editor.state) { setEditDialog(null); return; }
    const restored = { ...editor.state, draft: editDialog.snapshot };
    editor.dispatch({ type: "restoreDraft", draftId: editor.state.session.draftId, draft: editDialog.snapshot });
    setEditDialog(null);
    const summary = summarizeEdit(restored);
    if (summary.repositories.length === 0 && summary.projects.length === 0 && !summary.defaultProject) void editor.cancel();
  }
  async function applyDialog() { if (await editor.sync()) setEditDialog(null); }
  async function openReview() { if (await editor.prepare()) setReviewing(true); }
  function closeReview() { setReviewing(false); void editor.dismissPreview(); }
  async function choosePurposes() {
    if (await editor.sync()) setEditDialog(value => value && ({ ...value, kind: "purposes", repositoryId: editor.state?.draft.repositories.find(row => row.uses.length === 0)?.repository.id }));
  }
  async function setDefault(id: string) {
    if (!selected || editor.busy || openingEditor) return;
    setOpeningEditor(true);
    try { const state = await editor.begin({ mode: "existing", workspaceId: selected }); if (state) { if (detail?.status === "live") for (const [projectId, title] of Object.entries(detail.detail.workspace.projectTitles ?? {})) editor.dispatch({ type: "setProjectTitle", draftId: state.session.draftId, projectId, title }); editor.dispatch({ type: "setDefaultProject", draftId: state.session.draftId, projectId: id }); } }
    finally { setOpeningEditor(false); }
  }
  function back() { readGeneration.current += 1; setSelected(null); setDetail(null); setDetailError(null); }
  function choose(id: string) { readGeneration.current += 1; setDetail(null); setDetailError(null); setSelected(id); }
  function openRepository(source: WorkspaceSourceRef) { void gateway.openRepository(source).catch(error => setDetailError(describe(error))); }
  return <div className="workspace-management">
    {selected ? <WorkspaceDetail result={detail} title={list?.workspaces.find(item => item.id === selected)?.title ?? "워크스페이스"} titleId={titleId} refreshing={refreshing} error={detailError} onBack={() => requestLeave(back)} onRefresh={() => void loadDetail(selected)} onOpen={openRepository} editor={editor.state ? { state: editor.state, dispatch: editor.dispatch } : undefined} editingBusy={editor.busy} actions={detail?.status === "live" ? { onAddRepository: () => void openEditor("repositories"), onEditRepository: id => void openEditor("purposes", id), onEditBoards: () => void openEditor("boards"), onDefaultProject: id => void setDefault(id) } : undefined} /> : <>
      <PageHeader title="Workspaces" titleId={titleId} actions={<><IconButton label="새로고침" disabled={loading} onClick={() => void loadList()}><RefreshCw aria-hidden="true" /></IconButton><Button variant="ghost" onClick={() => setImporting(true)}>저장소에서 가져오기</Button></>} />
      {loading && <p role="status">워크스페이스를 불러오는 중…</p>}
      {listError && <p role="alert">{listError}</p>}
      {list?.legacyError && <p role="alert">{list.legacyError.message}</p>}
      {list && !listError && !list.legacyError && !list.workspaces.length && <p>등록된 워크스페이스가 없어요.</p>}
      {!!list?.workspaces.length && <ul className="workspace-management-rows">{list.workspaces.map(item => <li key={item.id} className="workspace-management-list-row"><Button variant="ghost" className="workspace-management-list-button" onClick={() => choose(item.id)}><span className="truncate">{item.title ?? item.source?.fullName ?? "워크스페이스"}</span></Button>{item.error && <p role="alert">{item.error.message}</p>}</li>)}</ul>}
    </>}
    {editor.error && !editDialog && <p role="alert">{editor.error}</p>}
    {dirty && editor.state && !editDialog && <div className="workspace-picker-footer workspace-flow-actions"><Button variant="secondary" onClick={() => requestLeave(() => {})}>취소</Button><Button loading={editor.busy} disabled={!canReviewEdit(editor.state)} onClick={() => void openReview()}>변경 저장</Button></div>}
    <Dialog open={editDialog !== null && editor.state !== null} onOpenChange={open => { if (!open) cancelDialog(); }}><DialogContent className="workspace-edit-dialog"><DialogHeader><DialogTitle>{editDialog?.kind === "boards" ? "프로젝트 보드 편집" : editDialog?.kind === "repositories" ? "저장소 선택" : "저장소 편집"}</DialogTitle><DialogCloseButton label="편집 닫기" /></DialogHeader><DialogBody className="workspace-edit-dialog-body">
      {editor.error && <p role="alert">{editor.error}</p>}
      {editor.state && editDialog?.kind === "repositories" && <RepositoryPicker gateway={gateway} state={editor.state} authorityKey={authorityKey} dispatch={editor.dispatch} submitting={editor.busy} onCancel={cancelDialog} onNext={() => void choosePurposes()} />}
      {editor.state && editDialog?.kind === "purposes" && <RepositoryPurposePanel key={editDialog.repositoryId ?? "purposes"} gateway={gateway} state={editor.state} authorityKey={authorityKey} dispatch={editor.dispatch} initialRepositoryId={editDialog.repositoryId} submitting={editor.busy} backLabel={editDialog.adding ? "이전" : "취소"} nextLabel="적용" onBack={() => editDialog.adding ? setEditDialog({ ...editDialog, kind: "repositories" }) : cancelDialog()} onNext={() => void applyDialog()} />}
      {editor.state && editDialog?.kind === "boards" && <BoardPicker gateway={gateway} state={editor.state} authorityKey={authorityKey} dispatch={editor.dispatch} submitting={editor.busy} backLabel="취소" nextLabel="적용" onBack={cancelDialog} onNext={() => void applyDialog()} />}
    </DialogBody></DialogContent></Dialog>
    <Dialog open={reviewing && editor.state !== null && editor.preview !== null} onOpenChange={open => { if (!open) closeReview(); }}><DialogContent className="workspace-review-dialog"><DialogHeader><DialogTitle>변경 내용 확인</DialogTitle><DialogCloseButton label="확인 닫기" /></DialogHeader><DialogBody>{editor.state && editor.preview && <WorkspaceReview state={editor.state} preview={editor.preview} />}</DialogBody><DialogFooter><Button variant="secondary" onClick={closeReview}>취소</Button><Button disabled>저장</Button></DialogFooter></DialogContent></Dialog>
    <Dialog open={pendingLeave !== null} onOpenChange={open => { if (!open) setPendingLeave(null); }}><DialogContent><DialogHeader><DialogTitle>변경 내용을 버릴까요?</DialogTitle></DialogHeader><DialogFooter><Button variant="secondary" onClick={() => setPendingLeave(null)}>계속 편집</Button><Button variant="destructive" onClick={() => { const action = pendingLeave; setPendingLeave(null); void editor.cancel(); action?.(); }}>버리기</Button></DialogFooter></DialogContent></Dialog>
    <WorkspaceImportDialog open={importing} onOpenChange={setImporting} gateway={gateway} onRegistered={() => { setImporting(false); void loadList(); void Promise.resolve(onRegistrationChange?.()).catch(error => setListError(describe(error))); }} />
  </div>;
}

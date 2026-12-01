import type { WorkspaceManagementGateway } from "./WorkspaceManagementGateway";
import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { PageHeader } from "@/components/patterns/PageHeader";
import { Button, IconButton } from "@/components/ui/button";
import { PageToast, usePageToast } from "@/components/ui/page-toast";
import type { ManagedWorkspaceList, ManagedWorkspaceRead, WorkspaceSourceRef } from "./model";
import { WorkspaceImportDialog } from "./WorkspaceImportDialog";
import { WorkspaceDetail } from "./WorkspaceDetail";
import { RepositoryPicker } from "./RepositoryPicker";
import { RepositoryPurposePanel } from "./RepositoryPurposePanel";
import { BoardPicker } from "./BoardPicker";
import { WorkspaceReview } from "./WorkspaceReview";
import { WorkspaceDraftSummary } from "./WorkspaceDraftSummary";
import { WorkspaceConnections } from "./WorkspaceConnections";
import { WorkspaceConfigurationFlow } from "./WorkspaceConfigurationFlow";
import { WorkspaceSaveFeedback } from "./WorkspaceSaveFeedback";
import { unresolvedSave, type PendingWorkspaceChanges, type SaveOutcome } from "./workspace-save";
import { useWorkspaceEditor } from "./useWorkspaceEditor";
import {useDialogReturnFocus} from "./useDialogReturnFocus";
import { useWorkspacePreparation } from "./useWorkspacePreparation";
import { useOptionalActiveProject } from "@/features/active-project/ActiveProjectProvider";
import { SharedWorkspacesPanel } from "@/features/realtime/SharedWorkspacesPanel";
import { useOptionalRealtimeHub } from "@/features/realtime/RealtimeHubProvider";
import { resolveWorkspaceTitleById } from "@/features/realtime/workspaceAlias";
import { canReviewEdit, summarizeEdit, sameEditContent, type WorkspaceEditDraft, type WorkspaceEditState } from "./workspace-edit";
import { useOptionalWorkspaceConnection } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import { useNavigationGuard } from "@/features/navigation/NavigationGuard";
import { Dialog, DialogBody, DialogCloseButton, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import "./workspace-management.css";

export interface WorkspaceManagementPageProps { gateway: WorkspaceManagementGateway; embedded?: boolean; titleId?: string; onRegistrationChange?(): Promise<void> | void }
function describe(error: unknown): string {
  return typeof error === "object" && error !== null && "message" in error && typeof error.message === "string" ? error.message : "워크스페이스를 읽지 못했어요.";
}

export function WorkspaceManagementPage({ gateway, embedded = false, titleId = "workspace-management-title", onRegistrationChange }: WorkspaceManagementPageProps) {
  const connection = useOptionalWorkspaceConnection();
  const authorityKey = connection?.account.status === "authenticated" ? `account:${connection.account.user.id}` : connection?.account.status ?? "injected-gateway";
  const editor = useWorkspaceEditor(gateway, authorityKey);
  const editOpener=useRef<HTMLElement|null>(null),reviewOpener=useRef<HTMLElement|null>(null);
  const editFocus=useDialogReturnFocus(titleId,editOpener),reviewFocus=useDialogReturnFocus(titleId,reviewOpener),leaveFocus=useDialogReturnFocus(titleId),latestFocus=useDialogReturnFocus(titleId),disconnectFocus=useDialogReturnFocus(titleId);
  const activeProject=useOptionalActiveProject();
  const realtimeHub = useOptionalRealtimeHub();
  const preparation=useWorkspacePreparation(gateway,authorityKey,async(id,options)=>{const activated=activeProject?await activeProject.selectWorkspace(id,options):!options.signal.aborted;if(activated)await onRegistrationChange?.();return activated;});
  const navigation = useNavigationGuard();
  const [editDialog, setEditDialog] = useState<{ kind: "repositories" | "purposes" | "boards"; snapshot: WorkspaceEditDraft; repositoryId?: string; adding?: boolean } | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [openingEditor, setOpeningEditor] = useState(false);
  const [pendingLeave, setPendingLeave] = useState<{proceed():void;cancel?():void}| null>(null);
  const [list, setList] = useState<ManagedWorkspaceList | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<ManagedWorkspaceRead | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const [inspectSource, setInspectSource] = useState<WorkspaceSourceRef | null>(null);
  const [replacing,setReplacing]=useState<string|null>(null),[disconnecting,setDisconnecting]=useState(false),[disconnectBusy,setDisconnectBusy]=useState(false);
  const [latestRead,setLatestRead]=useState<ManagedWorkspaceRead|null>(null),[latestOpen,setLatestOpen]=useState(false),[latestBusy,setLatestBusy]=useState(false),[latestError,setLatestError]=useState<string|null>(null),[previousIntent,setPreviousIntent]=useState<WorkspaceEditState|null>(null);
  const [pendingSaves, setPendingSaves] = useState<PendingWorkspaceChanges>({ items: [], hasMore: false });
  const [pendingError, setPendingError] = useState<string | null>(null);
  const pendingGeneration = useRef(0);
  const latestGeneration=useRef(0);
  const listGeneration = useRef(0), readGeneration = useRef(0);
  const loadList = useCallback(async () => {
    const generation = ++listGeneration.current;
    setLoading(true); setListError(null);
    try { const result = await gateway.listWorkspaces(); if (generation === listGeneration.current) setList(result); }
    catch (error) { if (generation === listGeneration.current) setListError(describe(error)); }
    finally { if (generation === listGeneration.current) setLoading(false); }
  }, [gateway, authorityKey]);
  const loadPending = useCallback(async () => {
    const generation = ++pendingGeneration.current;
    setPendingSaves({items:[],hasMore:false}); setPendingError(null);
    try { const result = await gateway.listPendingChanges(); if (generation === pendingGeneration.current) setPendingSaves(result); }
    catch (error) { if (generation === pendingGeneration.current) setPendingError(describe(error)); }
  }, [gateway, authorityKey]);
  const loadDetail = useCallback(async (id: string) => {
    const generation = ++readGeneration.current;
    setRefreshing(true); setDetailError(null);
    try { const result = await gateway.readWorkspace(id); if (generation === readGeneration.current) setDetail(result); }
    catch (error) { if (generation === readGeneration.current) setDetailError(describe(error)); }
    finally { if (generation === readGeneration.current) setRefreshing(false); }
  }, [gateway, authorityKey]);
  useEffect(() => { void loadList(); return () => { listGeneration.current += 1; }; }, [loadList]);
  useEffect(() => { void loadPending(); return () => { pendingGeneration.current += 1; }; }, [loadPending]);
  useEffect(() => { if (selected) void loadDetail(selected); return () => { readGeneration.current += 1; }; }, [selected, loadDetail]);
  useEffect(() => { latestGeneration.current++;setLatestOpen(false);setLatestRead(null);setLatestError(null);setLatestBusy(false);setPreviousIntent(null);setReplacing(null);setDisconnecting(false);setSelected(null); setDetail(null); setEditDialog(null); setReviewing(false); setPendingLeave(null); setConfiguring(false); setImporting(false); }, [authorityKey]);
  const changes = editor.state ? summarizeEdit(editor.state) : null;
  const dirty = !!changes && (changes.repositories.length > 0 || changes.projects.length > 0 || changes.defaultProject !== null);
  useEffect(() => dirty||previousIntent ? navigation.register((proceed,cancel) => setPendingLeave({proceed,cancel})) : undefined, [dirty, previousIntent, navigation]);
  useEffect(() => { if (editor.state?.session.mode === "existing" && !editor.state.session.reconfirmationRequired && !dirty && !editDialog && !reviewing && !editor.busy && !editor.locked && !openingEditor) void editor.cancel(); }, [editor.state, dirty, editDialog, reviewing, editor.busy, editor.locked, openingEditor, editor.cancel]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  function requestLeave(action: () => void) { if (dirty || previousIntent || (editor.state && editor.locked)) setPendingLeave({proceed:action}); else { void editor.cancel(); action(); } }
  async function openEditor(kind: "repositories" | "purposes" | "boards", repositoryId?: string) {
    if (!selected || editor.busy || editor.locked || openingEditor) return;
    editOpener.current=document.activeElement instanceof HTMLElement?document.activeElement:null;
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
    if (!editor.state.session.reconfirmationRequired && summary.repositories.length === 0 && summary.projects.length === 0 && !summary.defaultProject) void editor.cancel();
  }
  async function applyDialog() { if (await editor.sync()) setEditDialog(null); }
  async function openReview() { reviewOpener.current=document.activeElement instanceof HTMLElement?document.activeElement:null;if (await editor.prepare()) setReviewing(true); }
  function closeReview() { setReviewing(false); void editor.dismissPreview(); }
  const {toast:saveToast,setToast:setSaveToast}=usePageToast();
  async function publishWorkspaceMetadata(workspaceId: string) {
    if (!realtimeHub || realtimeHub.status.state !== "connected") {
      return;
    }
    try {
      const read = await gateway.readWorkspace(workspaceId);
      if (read.status === "live" || read.status === "stale") {
        const ws = read.detail.workspace;
        const defaultProj =
          ws.projects.find((p) => p.id === ws.defaultProjectId) ??
          ws.projects[0] ??
          null;
        await realtimeHub.publishSharedWorkspace({
          workspaceId: ws.id,
          baseRepositoryId: ws.sourceRepository.repositoryId,
          baseRepositoryFullName: ws.sourceRepository.fullName,
          name: ws.name,
          docsRepositoryId: ws.docsRepository?.id ?? null,
          docsRepositoryFullName: ws.docsRepository?.full_name ?? null,
          projectId: defaultProj?.id ?? null,
          projectOwner: defaultProj?.owner ?? null,
          projectNumber: defaultProj?.number ?? null,
          projectTitle:
            (defaultProj ? ws.projectTitles?.[defaultProj.id] : undefined) ??
            null,
          projectScope: defaultProj?.scope ?? null,
        });
      }
    } catch {
      // Best-effort registry sync: local/Git save already succeeded.
    }
  }
  async function afterOutcome(result: SaveOutcome | null) {
    if (!result) return;
    void loadPending();
    if (result.status === "saved" && !result.localRegistrationPending) {
      setReviewing(false);
      setSaveToast({tone:"success",text:result.registrationSuperseded?"저장은 완료됐지만 연결은 현재 상태를 유지했어요.":"저장했어요."});
      setPreviousIntent(null);
      void loadList();
      void publishWorkspaceMetadata(result.workspaceId);
      if (result.registrationSuperseded) { setConfiguring(false); if(selected)void loadDetail(selected); return; }
      if (configuring) { setConfiguring(false); choose(result.workspaceId); void preparation.prepare(result.workspaceId); }
      else if (selected) void loadDetail(selected);
      await Promise.resolve(onRegistrationChange?.()).catch(error => setDetailError(describe(error)));
    }
  }
  async function submitSave() { const result = await editor.save(); if (result) { if(result.status==="conflict"||result.status==="denied"||result.status==="failed")setReviewing(false); await afterOutcome(result); } }
  async function resolveSave(requestId?: string) { await afterOutcome(await editor.resolveSave(requestId)); }
  async function choosePurposes() {
    if (await editor.sync()) setEditDialog(value => value && ({ ...value, kind: "purposes", repositoryId: editor.state?.draft.repositories.find(row => row.uses.length === 0)?.repository.id }));
  }
  async function setDefault(id: string) {
    if (!selected || editor.busy || editor.locked || openingEditor) return;
    setOpeningEditor(true);
    try { const state = await editor.begin({ mode: "existing", workspaceId: selected }); if (state) { if (detail?.status === "live") for (const [projectId, title] of Object.entries(detail.detail.workspace.projectTitles ?? {})) editor.dispatch({ type: "setProjectTitle", draftId: state.session.draftId, projectId, title }); editor.dispatch({ type: "setDefaultProject", draftId: state.session.draftId, projectId: id }); } }
    finally { setOpeningEditor(false); }
  }
  function back() { void preparation.cancel(); readGeneration.current += 1; setSelected(null); setDetail(null); setDetailError(null); }
  function choose(id: string) { void preparation.cancel(); readGeneration.current += 1; setDetail(null); setDetailError(null); setSelected(id); }
  function openRepository(source: WorkspaceSourceRef) { void gateway.openRepository(source).catch(error => setDetailError(describe(error))); }
  async function inspectLatest(){if(!selected||editor.locked)return;const epoch=++latestGeneration.current;setLatestOpen(true);setLatestBusy(true);setLatestError(null);setLatestRead(null);try{const value=await gateway.readWorkspace(selected);if(epoch===latestGeneration.current)setLatestRead(value);}catch(error){if(epoch===latestGeneration.current)setLatestError(describe(error));}finally{if(epoch===latestGeneration.current)setLatestBusy(false);}}
  async function editLatest(){if(latestRead?.status!=="live"||editor.locked)return;const old=editor.state?structuredClone(editor.state):previousIntent,latest=latestRead,epoch=latestGeneration.current;setPreviousIntent(old);setLatestBusy(true);await editor.cancel();const next=await editor.begin({mode:"latest",workspaceId:latest.detail.workspace.id,commit:latest.detail.workspace.provenance.commit});if(epoch!==latestGeneration.current)return;if(next){if(old&&old.session.baseCommit===next.session.baseCommit&&sameEditContent(old.session.initialDraft,next.session.initialDraft)){editor.dispatch({type:"restoreDraft",draftId:next.session.draftId,draft:old.draft});setPreviousIntent(null);}setDetail(latest);setLatestOpen(false);}setLatestBusy(false);}
  async function renewSetup(){if(!editor.state||editor.state.session.mode!=="new"||editor.locked)return;const old=structuredClone(editor.state);setPreviousIntent(old);await editor.cancel();const next=await editor.begin({mode:"new",source:old.session.source,name:old.session.workspaceName});if(next){editor.dispatch({type:"restoreDraft",draftId:next.session.draftId,draft:old.draft});setPreviousIntent(null);}}
  const selectedSource=detail?.status==="live"||detail?.status==="stale"?detail.detail.workspace.sourceRepository:list?.workspaces.find(item=>item.id===selected)?.source;
  async function disconnect(){if(!selected||!selectedSource||disconnectBusy)return;setDisconnectBusy(true);try{await gateway.disconnectWorkspace(selected,selectedSource.repositoryId);setDisconnecting(false);back();void loadList();await onRegistrationChange?.();}catch(error){setDetailError(describe(error));}finally{setDisconnectBusy(false);}}
  const feedback = <><WorkspaceSaveFeedback outcome={editor.saveOutcome} busy={editor.busy} onResolve={() => void resolveSave(editor.saveOutcome?.requestId)} onClose={() => requestLeave(() => { setConfiguring(false); })} />{configuring && editor.saveOutcome?.status === "conflict" && editor.state && <Button variant="secondary" onClick={()=>{setInspectSource(editor.state!.session.source);setImporting(true);}}>기존 설정 확인</Button>}</>;
  const resolveManagedTitle = (workspaceId: string, fallbackTitle: string) =>
    resolveWorkspaceTitleById(
      workspaceId,
      fallbackTitle,
      activeProject?.workspaces,
      realtimeHub?.sharedWorkspaces,
    );
  const selectedItem = list?.workspaces.find((item) => item.id === selected);
  const selectedDisplayTitle = selected
    ? resolveManagedTitle(
        selected,
        selectedItem?.title ?? selectedItem?.source?.fullName ?? "워크스페이스",
      )
    : "워크스페이스";
  return <div className="workspace-management">
    {configuring && editor.state ? <WorkspaceConfigurationFlow embedded={embedded} editor={editor} gateway={gateway} authorityKey={authorityKey} titleId={titleId} onCancel={() => requestLeave(() => {setConfiguring(false);back();})} onReview={() => void submitSave()} feedback={feedback} /> : selected ? <WorkspaceDetail embedded={embedded} result={detail} title={selectedDisplayTitle} titleId={titleId} refreshing={refreshing} error={detailError} onBack={() => requestLeave(back)} onRefresh={() => void loadDetail(selected)} onOpen={openRepository} onChangeSource={selectedSource?()=>requestLeave(()=>{setReplacing(selected);setImporting(true);}):undefined} onDisconnect={selectedSource?()=>requestLeave(()=>setDisconnecting(true)):undefined} editor={editor.state ? { state: editor.state, dispatch: editor.dispatch } : undefined} editingBusy={editor.busy || editor.locked || preparation.state?.status==="preparing"} actions={detail?.status === "live" ? { onAddRepository: () => void openEditor("repositories"), onEditRepository: id => void openEditor("purposes", id), onEditBoards: () => void openEditor("boards"), onDefaultProject: id => void setDefault(id) } : undefined} /> : <>
      <PageHeader level={embedded ? 2 : 1} title="Workspaces" titleId={titleId} actions={<><IconButton label="새로고침" disabled={loading} onClick={() => void loadList()}><RefreshCw aria-hidden="true" /></IconButton><Button variant="ghost" onClick={() => setImporting(true)}>저장소에서 가져오기</Button></>} />
      {loading && <p role="status">워크스페이스를 불러오는 중…</p>}
      {listError && <p role="alert">{listError}</p>}
      {pendingError && !listError && list && <p role="alert">{pendingError}</p>}
      {pendingSaves.items.length > 0 && <section aria-label="저장 결과 확인"><ul className="workspace-pending-saves" tabIndex={0} aria-label="저장 요청">{pendingSaves.items.map(item => <li key={item.requestId}><span className="truncate" title={item.source.fullName}>{resolveManagedTitle(item.workspaceId, list?.workspaces.find(workspace => workspace.id === item.workspaceId)?.title ?? item.source.fullName)}</span><Button variant="secondary" disabled={editor.busy} onClick={() => void resolveSave(item.requestId)}>결과 확인</Button></li>)}</ul></section>}
      {list?.legacyError && <p role="alert">{list.legacyError.message}</p>}
      {list && !listError && !list.legacyError && !list.workspaces.length && <p>등록된 워크스페이스가 없어요.</p>}
      {!!list?.workspaces.length && <ul className="workspace-management-rows">{list.workspaces.map(item => <li key={item.id} className="workspace-management-list-row"><Button variant="ghost" className="workspace-management-list-button" onClick={() => choose(item.id)}><span className="truncate">{resolveManagedTitle(item.id, item.title ?? item.source?.fullName ?? "워크스페이스")}</span></Button>{item.error && <p role="alert">{item.error.message}</p>}</li>)}</ul>}
      <SharedWorkspacesPanel
        registeredWorkspaceIds={new Set((list?.workspaces ?? []).map((item) => item.id))}
        listRepositories={(cursor) => gateway.listRepositories(cursor)}
        onComboApplied={() => {
          void loadList();
          void onRegistrationChange?.();
        }}
        onImport={(source) => {
          setInspectSource(source);
          setImporting(true);
        }}
      />
    </>}
    {editor.error && !editDialog && !configuring && <p role="alert">{editor.error}</p>}
    {!configuring && !reviewing && feedback}
    {!reviewing && <PageToast toast={saveToast} />}
    {previousIntent&&<details><summary>이전 변경 내용</summary><WorkspaceDraftSummary state={previousIntent}/></details>}
    {!editor.locked&&((editor.state?.session.mode==="existing"&&(editor.saveOutcome?.status==="conflict"||editor.expired))||(detail?.status==="live"&&detail.detail.workspace.registrationRequired))&&<Button variant="secondary" onClick={()=>void inspectLatest()}>최신 내용 확인</Button>}
    {editor.state?.session.mode==="new"&&editor.expired&&!editor.locked&&<Button variant="secondary" onClick={()=>void renewSetup()}>다시 연결 준비</Button>}
    {preparation.state && <div className="workspace-save-feedback">{preparation.state.status==="preparing"?<><p role="status">문서를 준비하는 중…</p><Button variant="secondary" onClick={()=>void preparation.cancel()}>취소</Button></>:preparation.state.status==="activating"?<p role="status">워크스페이스를 여는 중…</p>:preparation.state.status==="failed"?<><p role="alert">등록은 완료됐지만 문서를 열지 못했어요. {preparation.state.message}</p><Button variant="secondary" onClick={()=>void preparation.prepare(preparation.state!.workspaceId)}>다시 시도</Button></>:<p role="status">연결했어요.</p>}</div>}
    {selected && detail?.status==="live" && !dirty && !preparation.state && <div className="workspace-picker-footer"><Button onClick={()=>void preparation.prepare(selected)}>연결</Button></div>}
    {dirty && editor.state && !configuring && !editDialog && !editor.locked && <div className="workspace-picker-footer workspace-flow-actions"><Button variant="secondary" onClick={() => requestLeave(() => {})}>취소</Button><Button loading={editor.busy} disabled={!canReviewEdit(editor.state)} onClick={() => void openReview()}>변경 저장</Button></div>}
    <Dialog open={editDialog !== null && editor.state !== null} onOpenChange={open => { if (!open) cancelDialog(); }}><DialogContent {...editFocus} className="workspace-edit-dialog"><DialogHeader><DialogTitle>{editDialog?.kind === "boards" ? "프로젝트 보드 편집" : editDialog?.kind === "repositories" ? "저장소 선택" : "저장소 편집"}</DialogTitle><DialogCloseButton label="편집 닫기" /></DialogHeader><DialogBody className="workspace-edit-dialog-body">
      {editor.error && <p role="alert">{editor.error}</p>}
      {editor.state && editDialog?.kind === "repositories" && <RepositoryPicker gateway={gateway} state={editor.state} authorityKey={authorityKey} dispatch={editor.dispatch} submitting={editor.busy} onCancel={cancelDialog} onNext={() => void choosePurposes()} />}
      {editor.state && editDialog?.kind === "purposes" && <RepositoryPurposePanel key={editDialog.repositoryId ?? "purposes"} gateway={gateway} state={editor.state} authorityKey={authorityKey} dispatch={editor.dispatch} initialRepositoryId={editDialog.repositoryId} submitting={editor.busy} backLabel={editDialog.adding ? "이전" : "취소"} nextLabel="적용" onBack={() => editDialog.adding ? setEditDialog({ ...editDialog, kind: "repositories" }) : cancelDialog()} onNext={() => void applyDialog()} />}
      {editor.state && editDialog?.kind === "boards" && <BoardPicker gateway={gateway} state={editor.state} authorityKey={authorityKey} dispatch={editor.dispatch} submitting={editor.busy} backLabel="취소" nextLabel="적용" onBack={cancelDialog} onNext={() => void applyDialog()} />}
    </DialogBody></DialogContent></Dialog>
    <Dialog open={reviewing && editor.state !== null && editor.preview !== null} onOpenChange={open => { if (!open && !editor.busy) closeReview(); }}>
      <DialogContent {...reviewFocus} className="workspace-review-dialog" onEscapeKeyDown={event => { if (editor.busy) event.preventDefault(); }} onInteractOutside={event => { if (editor.busy) event.preventDefault(); }}>
        <DialogHeader><DialogTitle>변경 내용 확인</DialogTitle><DialogCloseButton label="확인 닫기" disabled={editor.busy} /></DialogHeader>
        <DialogBody>
          {editor.expired && <p role="alert">편집 시간이 만료됐어요. 닫은 뒤 최신 내용을 확인해 주세요.</p>}
          {editor.state && editor.preview && <WorkspaceReview state={editor.state} preview={editor.preview} />}
        </DialogBody>
        {unresolvedSave(editor.saveOutcome) ? <WorkspaceSaveFeedback outcome={editor.saveOutcome} busy={editor.busy} onResolve={() => void resolveSave(editor.saveOutcome?.requestId)} onClose={closeReview} /> :
          <div className="workspace-review-save-controls">
            <div className="workspace-review-save-notice">
              {editor.saveOutcome?.status === "retryable_not_started" && <p role="alert">{editor.saveOutcome.message}</p>}
            </div>
            <DialogFooter>
              <Button variant="secondary" disabled={editor.busy} onClick={closeReview}>취소</Button>
              <Button loading={editor.busy} disabled={editor.expired || editor.locked} onClick={() => void submitSave()}>저장</Button>
            </DialogFooter>
          </div>}
      </DialogContent>
    </Dialog>
    <Dialog open={pendingLeave !== null} onOpenChange={open => { if (!open){pendingLeave?.cancel?.();setPendingLeave(null);} }}><DialogContent {...leaveFocus}><DialogHeader><DialogTitle>{editor.locked ? "저장 결과 확인을 나갈까요?" : "변경 내용을 버릴까요?"}</DialogTitle></DialogHeader>{editor.locked && <DialogBody>요청한 변경은 취소되지 않아요.</DialogBody>}<DialogFooter><Button variant="secondary" onClick={() => {pendingLeave?.cancel?.();setPendingLeave(null);}}>{editor.locked ? "계속 확인" : "계속 편집"}</Button><Button variant="destructive" onClick={() => { const action = pendingLeave; setPendingLeave(null);setPreviousIntent(null); void editor.cancel(); action?.proceed(); }}>{editor.locked ? "나가기" : "버리기"}</Button></DialogFooter></DialogContent></Dialog>
    <Dialog open={latestOpen} onOpenChange={open=>{if(!latestBusy)setLatestOpen(open);}}><DialogContent {...latestFocus} className="workspace-review-dialog"><DialogHeader><DialogTitle>최신 내용 확인</DialogTitle></DialogHeader><DialogBody>{latestBusy&&<p role="status">확인하는 중…</p>}{latestError&&<p role="alert">{latestError}</p>}{editor.error&&<p role="alert">{editor.error}</p>}{(editor.state??previousIntent)&&<section><p>내 변경</p><WorkspaceDraftSummary state={(editor.state??previousIntent)!}/></section>}{latestRead?.status==="live"?<section><p>현재 연결</p><WorkspaceConnections workspace={latestRead.detail.workspace} onOpen={openRepository}/></section>:latestRead&&<p role="alert">최신 연결을 확인하지 못했어요.</p>}</DialogBody><DialogFooter><Button variant="secondary" disabled={latestBusy} onClick={()=>setLatestOpen(false)}>취소</Button><Button loading={latestBusy} disabled={latestRead?.status!=="live"} onClick={()=>void editLatest()}>최신 내용으로 편집</Button></DialogFooter></DialogContent></Dialog>
    <Dialog open={disconnecting} onOpenChange={open=>{if(!disconnectBusy)setDisconnecting(open);}}><DialogContent {...disconnectFocus}><DialogHeader><DialogTitle>연결을 해제할까요?</DialogTitle></DialogHeader><DialogBody><p>GitHub와 저장소 파일은 삭제하지 않아요.</p>{detailError&&<p role="alert">{detailError}</p>}</DialogBody><DialogFooter><Button variant="secondary" disabled={disconnectBusy} onClick={()=>setDisconnecting(false)}>취소</Button><Button variant="destructive" loading={disconnectBusy} onClick={()=>void disconnect()}>연결 해제</Button></DialogFooter></DialogContent></Dialog>
    <WorkspaceImportDialog fallbackFocusId={titleId} open={importing} initialSource={inspectSource} replacingWorkspaceId={replacing} onOpenChange={open=>{setImporting(open);if(!open){setInspectSource(null);setReplacing(null);}}} gateway={gateway} setupError={editor.error} onSetup={configuring||replacing ? undefined : async(source,name,signal)=>{ const state=await editor.begin({mode:"new",source,name});if(!state)return false;if(signal.aborted){await editor.cancel();return false;}setConfiguring(true);setImporting(false);return true; }} onRegistered={result => { setImporting(false);setInspectSource(null);if (realtimeHub && realtimeHub.status.state === "connected") { const defaultProj = result.workspace.projects.find(p => p.id === result.workspace.defaultProjectId) ?? result.workspace.projects[0] ?? null; void realtimeHub.publishSharedWorkspace({ workspaceId: result.workspace.id, baseRepositoryId: result.workspace.sourceRepository.repositoryId, baseRepositoryFullName: result.workspace.sourceRepository.fullName, name: result.workspace.name, docsRepositoryId: result.workspace.docsRepository?.id ?? null, docsRepositoryFullName: result.workspace.docsRepository?.full_name ?? null, projectId: defaultProj?.id ?? null, projectOwner: defaultProj?.owner ?? null, projectNumber: defaultProj?.number ?? null, projectTitle: (defaultProj ? result.workspace.projectTitles?.[defaultProj.id] : undefined) ?? null, projectScope: defaultProj?.scope ?? null }).catch(() => undefined); } if(replacing){setReplacing(null);void loadDetail(result.workspace.id);void loadList();void Promise.resolve(onRegistrationChange?.()).catch(error=>setDetailError(describe(error)));return;}if(configuring){void editor.cancel();setConfiguring(false);choose(result.workspace.id);}void loadList(); void preparation.prepare(result.workspace.id); }} />
  </div>;
}

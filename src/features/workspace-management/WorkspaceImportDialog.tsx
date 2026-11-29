import type { WorkspaceManagementGateway } from "./WorkspaceManagementGateway";
import type { ManagedWorkspaceDetail, RegistrationPreview, WorkspaceSourceRef } from "./model";
import { useEffect, useId, useRef, useState } from "react";
import type { GithubRepositorySummary } from "@/features/workspace-connection/model/protocol";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogBody, DialogCloseButton, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import "./workspace-management.css";
import {useDialogReturnFocus} from "./useDialogReturnFocus";

export interface WorkspaceImportDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  gateway: WorkspaceManagementGateway;
  onRegistered(detail: ManagedWorkspaceDetail): void;
  onSetup?(source: WorkspaceSourceRef, name: string, signal: AbortSignal): Promise<boolean>;
  setupError?: string | null;
  initialSource?: WorkspaceSourceRef | null;
  replacingWorkspaceId?: string | null;
  fallbackFocusId?:string;
}

function message(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") return error.message;
  return "연결 정보를 확인하지 못했어요. 다시 시도해 주세요.";
}

function code(error: unknown): string | null {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : null;
}

export function WorkspaceImportDialog({ open, onOpenChange, gateway, onRegistered, onSetup, setupError, initialSource, replacingWorkspaceId,fallbackFocusId }: WorkspaceImportDialogProps) {
  const focus=useDialogReturnFocus(fallbackFocusId);
  const referenceId = useId();
  const nameId = useId();
  const [setupName, setSetupName] = useState("");
  const setupController = useRef<AbortController | null>(null);
  const [reference, setReference] = useState("");
  const [repositories, setRepositories] = useState<GithubRepositorySummary[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [preview, setPreview] = useState<RegistrationPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const generation = useRef(0);
  const isOpen = useRef(open);
  const previewId = useRef<string | null>(null);
  const selectedSource = useRef<WorkspaceSourceRef | null>(null);
  const operation = useRef(false);

  function cancelPreview() {
    const id = previewId.current;
    previewId.current = null;
    if (id) void gateway.cancelRegistration(id).catch(() => {});
  }

  useEffect(() => {
    let mounted = true;
    isOpen.current = open;
    generation.current += 1;
    operation.current = false;
    if (open) {
      setSetupName("");
      setReference(""); setPreview(null); setError(null); setNeedsRefresh(false); setBusy(false);
      setRepositories([]); setCatalogLoading(true); setCatalogError(null);
      selectedSource.current = null;
      if (initialSource) void inspect(initialSource);
      void (async () => {
        let cursor: string | undefined;
        const seen = new Set<string>();
        const entries = new Map<string, GithubRepositorySummary>();
        try {
          do {
            const page = await gateway.listRepositories(cursor);
            if (!mounted) return;
            for (const repository of page.items) entries.set(repository.id, repository);
            setRepositories([...entries.values()].sort((a, b) => a.fullName.localeCompare(b.fullName)));
            if (page.nextCursor !== null && seen.has(page.nextCursor)) throw new Error("저장소 목록을 끝까지 불러오지 못했어요.");
            if (page.nextCursor !== null) seen.add(page.nextCursor);
            cursor = page.nextCursor ?? undefined;
          } while (cursor && mounted);
        } catch (failure) { if (mounted) setCatalogError(message(failure)); }
        finally { if (mounted) setCatalogLoading(false); }
      })();
    }
    return () => {
      setupController.current?.abort();
      mounted = false;
      isOpen.current = false;
      generation.current += 1;
      const id = previewId.current;
      previewId.current = null;
      if (id) void gateway.cancelRegistration(id).catch(() => {});
    };
  }, [open, gateway, initialSource?.repositoryId, initialSource?.fullName, replacingWorkspaceId]);

  function close() {
    setupController.current?.abort();
    generation.current += 1; isOpen.current = false; operation.current = false;
    cancelPreview(); onOpenChange(false);
  }

  async function inspect(source?: WorkspaceSourceRef) {
    if (operation.current) return;
    operation.current = true;
    const current = ++generation.current;
    cancelPreview(); setBusy(true); setError(null); setNeedsRefresh(false); setPreview(null);
    try {
      const resolved = source ?? await gateway.resolveSource(reference.trim());
      if (!isOpen.current || current !== generation.current) return;
      selectedSource.current = resolved;
      if (source) setReference(resolved.fullName);
      const next = replacingWorkspaceId ? await gateway.previewSourceReplacement(replacingWorkspaceId,resolved) : await gateway.previewRegistration(resolved);
      if (!isOpen.current || current !== generation.current) {
        if (next.previewId) void gateway.cancelRegistration(next.previewId).catch(() => {});
        return;
      }
      previewId.current = next.previewId;
      setPreview(next);
    } catch (failure) { if (isOpen.current && current === generation.current) setError(message(failure)); }
    finally { if (isOpen.current && current === generation.current) { operation.current = false; setBusy(false); } }
  }

  async function confirm() {
    if (operation.current || !preview?.previewId || preview.lookup.status !== "found") return;
    operation.current = true;
    const current = generation.current;
    setBusy(true); setError(null);
    try {
      const detail = await gateway.confirmRegistration(preview.previewId, { accept: true, acknowledgeFork: preview.requiresForkConfirmation });
      if (isOpen.current && current === generation.current) { onRegistered(detail); close(); }
    } catch (failure) {
      if (isOpen.current && current === generation.current) {
        setError(message(failure));
        setNeedsRefresh(code(failure) === "workspace_changed_since_preview");
      }
    } finally { if (isOpen.current && current === generation.current) { operation.current = false; setBusy(false); } }
  }
  async function beginSetup() {
    if (operation.current || !onSetup || preview?.lookup.status !== "missing" || !setupName.trim()) return;
    const controller = new AbortController(); setupController.current = controller;
    const current = ++generation.current; operation.current = true; setBusy(true); setError(null);
    try { const accepted = await onSetup(preview.lookup.provenance.source, setupName.trim(), controller.signal); if (accepted && !controller.signal.aborted) close(); }
    catch (failure) { if (!controller.signal.aborted && isOpen.current && current === generation.current) setError(message(failure)); }
    finally { if (isOpen.current && current === generation.current) { operation.current = false; setBusy(false); } }
  }

  const workspace = preview?.lookup.status === "found" ? preview.lookup.workspace : null;
  const filtered = repositories.filter(repository => repository.fullName.toLowerCase().includes(reference.toLowerCase()));
  return <Dialog open={open} onOpenChange={next => next ? onOpenChange(true) : close()}>
    <DialogContent {...focus} size="wide" className="workspace-import-dialog">
      <DialogDescription className="sr-only">{replacingWorkspaceId ? "워크스페이스 설정을 가져올 저장소를 확인하고 변경합니다." : preview?.lookup.status === "missing" && onSetup ? "선택한 저장소에 새 워크스페이스를 만듭니다." : "저장소의 워크스페이스 연결 정보를 확인하고 등록합니다."}</DialogDescription>
      <DialogHeader><DialogTitle>{replacingWorkspaceId ? "설정 저장소 변경" : preview?.lookup.status === "missing" && onSetup ? "워크스페이스 만들기" : "워크스페이스 가져오기"}</DialogTitle><DialogCloseButton label="닫기" /></DialogHeader>
      <DialogBody className="workspace-import-body">
        {!preview && <>
          <form onSubmit={event => { event.preventDefault(); void inspect(); }} className="grid gap-[var(--space-2)]">
            <label htmlFor={referenceId} className="font-[number:var(--font-weight-control)]">저장소 검색 또는 주소</label>
            <div className="flex gap-[var(--space-2)]"><Input id={referenceId} value={reference} disabled={busy} onChange={event => setReference(event.target.value)} autoComplete="off" /><Button type="submit" variant="secondary" disabled={busy || !reference.trim()}>확인</Button></div>
          </form>
          {catalogError && <p role="alert" className="text-[var(--color-text-muted)]">{catalogError}</p>}
          <ul aria-label="저장소" tabIndex={0} className="workspace-import-catalog">
            {filtered.map(repository => <li key={repository.id} className="border-b border-[var(--color-border)] last:border-b-0"><Button variant="ghost" disabled={busy} className="w-full justify-start" onClick={() => void inspect({ repositoryId: repository.id, fullName: repository.fullName })}><span className="truncate" title={repository.fullName}>{repository.fullName}</span></Button></li>)}
          </ul>
          {catalogLoading && <p role="status">저장소를 불러오는 중…</p>}
          {!catalogLoading && !catalogError && !filtered.length && <p className="text-[var(--color-text-muted)]">검색 결과가 없어요.</p>}
        </>}
        {workspace && <section aria-label="연결 정보" className="grid gap-[var(--space-4)]">
          <div><h2 className="workspace-import-workspace-name">{workspace.name}</h2><p className="mt-[var(--space-1)] break-all text-[var(--color-text-muted)]">{workspace.sourceRepository.fullName}</p></div>
          {preview?.requiresForkConfirmation && <p className="text-[var(--color-text-default)]">fork된 저장소예요. 연결 대상을 확인해 주세요.</p>}
          <dl className="workspace-import-details">
            <dt className="text-[var(--color-text-muted)]">문서</dt><dd className="m-0 min-w-0">{workspace.documentRepositories.map(item => <div key={item.repository.id} className="truncate" title={item.repository.full_name}>{item.repository.full_name}</div>)}</dd>
            {!!workspace.codeRepositories.length && <><dt className="text-[var(--color-text-muted)]">코드</dt><dd className="m-0 min-w-0">{workspace.codeRepositories.map(item => <div key={item.github.id} className="truncate" title={item.github.full_name}>{item.github.full_name}</div>)}</dd></>}
            <dt className="text-[var(--color-text-muted)]">프로젝트 보드</dt><dd className="m-0">{workspace.projects.length ? workspace.projects.map(project => <div key={project.id}>{project.owner} · #{project.number}{workspace.defaultProjectId === project.id ? " · 기본" : ""}</div>) : "없음"}</dd>
          </dl>
          {workspace.targetAccess.filter(target => !target.available).map(target => <p role="alert" key={target.target}>{target.target}: {target.error?.message ?? "접근할 수 없어요."}</p>)}
        </section>}
        {preview?.lookup.status === "missing" && (onSetup ? <div className="grid gap-[var(--space-3)]"><p className="m-0 break-all text-[var(--color-text-muted)]">{preview.lookup.provenance.source.fullName}</p><label htmlFor={nameId} className="font-[number:var(--font-weight-control)]">워크스페이스 이름</label><Input id={nameId} value={setupName} disabled={busy} maxLength={200} onChange={event=>setSetupName(event.target.value)} autoComplete="off" />{setupError && <p role="alert">{setupError}</p>}</div> : <p role="alert">설정 파일이 없어요.</p>)}
        {preview?.lookup.status === "empty_repository" && <p role="alert">저장소를 먼저 초기화해 주세요.</p>}
        {preview?.lookup.status === "invalid" && <div role="alert"><p>설정 형식을 확인해 주세요.</p><ul>{preview.lookup.diagnostics.map(item => <li key={item.path}>{item.message}</li>)}</ul></div>}
        {preview?.lookup.status === "unavailable" && <p role="alert">{preview.lookup.error.message}</p>}
        {busy && <p role="status">연결 정보를 확인하는 중…</p>}
        {error && <p role="alert">{error}</p>}
      </DialogBody>
      <DialogFooter>
        {preview && <Button variant="ghost" disabled={busy} onClick={() => { generation.current += 1; cancelPreview(); setPreview(null); setError(null); setNeedsRefresh(false); }}>다른 저장소 선택</Button>}
        <Button variant="secondary" onClick={close}>취소</Button>
        {preview?.lookup.status === "missing" && onSetup && <Button loading={busy} disabled={!setupName.trim() || new TextEncoder().encode(setupName.trim()).length > 200} onClick={() => void beginSetup()}>다음</Button>}
        {needsRefresh ? <Button disabled={busy} onClick={() => void inspect(selectedSource.current ?? undefined)}>다시 확인</Button> : workspace && <Button disabled={busy || !preview?.previewId} onClick={() => void confirm()}>{replacingWorkspaceId ? preview?.requiresForkConfirmation ? "대상을 확인하고 변경" : "변경" : preview?.requiresForkConfirmation ? "대상을 확인하고 등록" : "등록"}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

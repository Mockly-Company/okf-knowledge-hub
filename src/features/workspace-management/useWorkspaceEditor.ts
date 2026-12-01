import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkspaceManagementGateway } from "./WorkspaceManagementGateway";
import { createEditState, sameEditContent, workspaceEditReducer, type WorkspaceChangePreview, type WorkspaceEditAction, type WorkspaceEditState, type WorkspaceEditTarget } from "./workspace-edit";
import { unresolvedSave, type SaveOutcome } from "./workspace-save";
import type { WorkspaceError } from "./model";

const describe = (error: unknown) => error !== null && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : "편집 내용을 확인하지 못했어요.";
const changedReview = "확인한 저장 기준이 변경됐어요. 최신 내용을 확인해 주세요.";

function matchesEdit(preview: WorkspaceChangePreview, { session, draft }: WorkspaceEditState): boolean {
  return preview.draftId === session.draftId && preview.workspaceId === session.workspaceId
    && preview.revision === session.revision && preview.baseCommit === session.baseCommit
    && preview.mode === session.mode && sameEditContent(preview.source, session.source)
    && preview.expiresAtUnix > Date.now() / 1000 && /^[a-f\d]{64}$/i.test(preview.proposedDigest)
    && sameEditContent(preview.draft, draft) && sameEditContent(preview.initialDraft, session.initialDraft);
}

export function useWorkspaceEditor(gateway: WorkspaceManagementGateway, authorityKey: string) {
  const [state, setState] = useState<WorkspaceEditState | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [preview, setPreviewState] = useState<WorkspaceChangePreview | null>(null);
  const [saveOutcome, setOutcomeState] = useState<SaveOutcome | null>(null);
  const [expired,setExpired]=useState(false);
  useEffect(()=>{const expires=state?.session.expiresAtUnix;if(!expires){setExpired(false);return;}const remaining=expires*1000-Date.now();setExpired(remaining<=0);if(remaining<=0)return;const timer=setTimeout(()=>setExpired(true),remaining);return()=>clearTimeout(timer);},[state?.session.draftId,state?.session.expiresAtUnix]);
  const previewRef = useRef<WorkspaceChangePreview | null>(null), outcomeRef = useRef<SaveOutcome | null>(null), writeInFlight = useRef(false);
  const activeRequest = useRef<string | null>(null);
  const setPreview = useCallback((value: WorkspaceChangePreview | null) => { previewRef.current = value; setPreviewState(value); }, []);
  const setOutcome = useCallback((value: SaveOutcome | null) => { outcomeRef.current = value; setOutcomeState(value); }, []);
  const current = useRef<WorkspaceEditState | null>(null), generation = useRef(0), operation = useRef(false), authority = useRef(authorityKey);
  authority.current = authorityKey;
  const replace = useCallback((value: WorkspaceEditState | null) => { current.current = value; setState(value); }, []);
  const dispatch = useCallback((action: WorkspaceEditAction) => { if (writeInFlight.current || unresolvedSave(outcomeRef.current)) return; if (current.current) { const next = workspaceEditReducer(current.current, action); if (JSON.stringify(next.draft) !== JSON.stringify(current.current.draft)) setPreview(null); replace(next); } }, [replace, setPreview]);
  useEffect(() => {
    generation.current++; current.current = null; setState(null); operation.current = false; setBusy(false); setError(null); setPreview(null); setOutcome(null); writeInFlight.current = false; activeRequest.current = null;
    return () => {
      generation.current++;
      const id = current.current?.session.draftId;
      current.current = null;
      if (id) void gateway.cancelEdit(id).catch(() => {});
    };
  }, [gateway, authorityKey]);
  const begin = useCallback(async (target: WorkspaceEditTarget) => {
    if (operation.current) return null;
    if (current.current) {
      const active = current.current;
      const same = target.mode !== "new" ? active.session.mode === "existing" && active.session.workspaceId === target.workspaceId && (target.mode!=="latest"||active.session.baseCommit===target.commit) : active.session.mode === "new" && active.session.source.repositoryId === target.source.repositoryId && active.session.workspaceName === target.name.trim();
      if (same && active.status === "active" && active.authorityKey === authorityKey && Date.now() / 1000 < active.session.expiresAtUnix) return active;
      setError("현재 편집을 마친 뒤 다시 열어 주세요."); return null;
    }
    operation.current = true; setBusy(true); setError(null); setPreview(null); setOutcome(null);
    const epoch = generation.current;
    try {
      const session = await gateway.beginEdit(target);
      if (epoch !== generation.current || authority.current !== authorityKey) { void gateway.cancelEdit(session.draftId).catch(() => {}); return null; }
      const next = createEditState(session, authorityKey); replace(next); return next;
    } catch (failure) { if (epoch === generation.current) setError(describe(failure)); return null; }
    finally { if (epoch === generation.current) { operation.current = false; setBusy(false); } }
  }, [gateway, authorityKey, replace]);
  const sync = useCallback(async () => {
    const before = current.current;
    if (!before || before.status !== "active" || before.authorityKey !== authorityKey || operation.current || unresolvedSave(outcomeRef.current)) return false;
    operation.current = true; setBusy(true); setError(null); setPreview(null);
    const epoch = generation.current, sent = structuredClone(before.draft);
    try {
      const ack = await gateway.updateEdit(before.session.draftId, before.session.revision, sent);
      if (epoch !== generation.current || authority.current !== authorityKey || current.current?.session.draftId !== before.session.draftId) return false;
      if (ack.draftId !== before.session.draftId || ack.workspaceId !== before.session.workspaceId || ack.baseCommit !== before.session.baseCommit || ack.baseConfigFingerprint !== before.session.baseConfigFingerprint || ack.source.repositoryId !== before.session.source.repositoryId || ack.revision !== before.session.revision + 1) throw new Error("편집 기준이 변경됐어요. 다시 열어 주세요.");
      const latest = current.current;
      const changedDuringSync = JSON.stringify(latest.draft) !== JSON.stringify(sent);
      replace({ ...latest, draft:changedDuringSync?latest.draft:structuredClone(ack.draft), session: { ...latest.session, revision: ack.revision, draft: structuredClone(ack.draft) } });
      if (changedDuringSync) { setError("선택이 변경됐어요. 다음을 다시 눌러 주세요."); return false; }
      return true;
    } catch (failure) { if (epoch === generation.current) setError(describe(failure)); return false; }
    finally { if (epoch === generation.current) { operation.current = false; setBusy(false); } }
  }, [gateway, authorityKey, replace]);
  const cancel = useCallback(async () => {
    const id = current.current?.session.draftId;
    generation.current++; operation.current = false; replace(null); setBusy(false); setError(null); setPreview(null); setOutcome(null); writeInFlight.current = false; activeRequest.current = null;
    if (id) await gateway.cancelEdit(id).catch(() => {});
  }, [gateway, replace]);
  const prepare = useCallback(async () => {
    if (writeInFlight.current || unresolvedSave(outcomeRef.current)) return false;
    setOutcome(null); activeRequest.current = null;
    setPreview(null);
    if (!await sync()) return false;
    const before = current.current;
    if (!before || operation.current) return false;
    operation.current = true; setBusy(true);
    const epoch = generation.current;
    try {
      const result = await gateway.prepareChange(before.session.draftId, before.session.revision);
      if (epoch !== generation.current || authority.current !== authorityKey) return false;
      const latest = current.current;
      if (!latest || !matchesEdit(result, latest)) throw new Error("확인 내용의 기준이 변경됐어요. 다시 확인해 주세요.");
      setPreview(result); return true;
    } catch (failure) { if (epoch === generation.current) setError(describe(failure)); return false; }
    finally { if (epoch === generation.current) { operation.current = false; setBusy(false); } }
  }, [sync, gateway, authorityKey]);
  const dismissPreview = useCallback(async () => { setPreview(null); return sync(); }, [sync]);
  const acceptOutcome = useCallback((result: SaveOutcome, requestId: string) => {
    if (result.requestId !== requestId || !["saved","unknown","retryable_not_started","conflict","denied","failed"].includes(result.status)) throw new Error("저장 결과의 요청 번호를 확인하지 못했어요.");
    if (result.status === "saved" && (!/^[a-f\d]{40}$/i.test(result.commit) || !result.workspaceId || (activeRequest.current === requestId && current.current?.session.workspaceId !== result.workspaceId))) throw new Error("저장 결과의 대상을 확인하지 못했어요.");
    if (result.status === "saved" && !result.localRegistrationPending) {
      if (activeRequest.current === requestId) { const id = current.current?.session.draftId; replace(null); setPreview(null); activeRequest.current = null; if (id) void gateway.cancelEdit(id).catch(() => {}); }
      setError(null);
    } else if (result.status === "retryable_not_started") {
      activeRequest.current = null;
    } else if (["conflict","denied","failed"].includes(result.status)) { setPreview(null); activeRequest.current = null; }
    setOutcome(result); return result;
  }, [gateway, replace, setPreview, setOutcome]);
  const save = useCallback(async (): Promise<SaveOutcome | null> => {
    const prepared = previewRef.current, latest = current.current, previous = outcomeRef.current;
    if (!prepared || !latest || operation.current || writeInFlight.current || unresolvedSave(previous)) return null;
    if (prepared.expiresAtUnix <= Date.now() / 1000) {
      setError("편집 시간이 만료됐어요. 최신 내용을 확인해 주세요.");
      setPreview(null);
      return null;
    }
    if (!matchesEdit(prepared, latest)) return null;
    operation.current = true; writeInFlight.current = true; setBusy(true); setError(null);
    const epoch = generation.current;
    const stillCurrent = () => epoch === generation.current && authority.current === authorityKey;
    try {
      let validated = prepared;
      if (previous?.status === "retryable_not_started") {
        // The old request is terminal and its preview is released server-side.
        // Re-prepare the same edit, but keep the review visible while validating it.
        let fresh: WorkspaceChangePreview;
        try {
          fresh = await gateway.prepareChange(latest.session.draftId, latest.session.revision);
        } catch (failure) {
          if (!stillCurrent()) return null;
          const code = failure !== null && typeof failure === "object" && "code" in failure ? failure.code : null;
          const status = code === "workspace_changed_since_preview" ? "conflict"
            : ["authentication_expired", "authentication_denied", "reauthentication_required", "github_permission_denied"].some(value => value === code) ? "denied" : "failed";
          return acceptOutcome({ status, requestId: previous.requestId, message: describe(failure) }, previous.requestId);
        }
        if (!stillCurrent()) return null;
        if (!matchesEdit(fresh, latest) || fresh.previewId === prepared.previewId || fresh.baseBranch !== prepared.baseBranch || fresh.proposedDigest !== prepared.proposedDigest) {
          return acceptOutcome({ status: "conflict", requestId: previous.requestId, message: changedReview }, previous.requestId);
        }
        validated = fresh;
        setPreview(validated);
      }
      const requestId = crypto.randomUUID();
      activeRequest.current = requestId;
      try {
        const result = await gateway.applyChange(validated.previewId, requestId);
        if (!stillCurrent()) return null;
        return acceptOutcome(result, requestId);
      } catch (failure) {
        if (!stillCurrent()) return null;
        if (typeof failure === "object" && failure !== null && "details" in failure && typeof failure.details === "object" && failure.details !== null && "writeOutcome" in failure.details && failure.details.writeOutcome === "not_started") {
          return acceptOutcome({ status: "failed", requestId, message: describe(failure) }, requestId);
        }
        const error: WorkspaceError = { code: "save_result_unknown", message: describe(failure), recovery: null, details: {} };
        return acceptOutcome({ status: "unknown", requestId, error }, requestId);
      }
    } finally {
      if (epoch === generation.current) { operation.current = false; writeInFlight.current = false; setBusy(false); }
    }
  }, [gateway, authorityKey, acceptOutcome, setPreview]);
  const resolveSave = useCallback(async (requestedId?: string): Promise<SaveOutcome | null> => {
    const requestId = requestedId ?? activeRequest.current;
    if (!requestId || operation.current) return null;
    operation.current = true; writeInFlight.current = true; setBusy(true); setError(null);
    const epoch = generation.current;
    try { const result = await gateway.resolveChange(requestId); if (epoch !== generation.current || authority.current !== authorityKey) return null; return acceptOutcome(result,requestId); }
    catch (failure) { if (epoch !== generation.current) return null; const error: WorkspaceError = {code:"save_result_unknown",message:describe(failure),recovery:null,details:{}}; setOutcome({status:"unknown",requestId,error}); return outcomeRef.current; }
    finally { if (epoch === generation.current) {operation.current = false;writeInFlight.current = false;setBusy(false);} }
  }, [gateway,authorityKey,acceptOutcome,setOutcome]);
  return { state, dispatch, begin, sync, cancel, prepare, preview, dismissPreview, save, resolveSave, saveOutcome, expired, locked: writeInFlight.current || unresolvedSave(saveOutcome), busy, error };
}

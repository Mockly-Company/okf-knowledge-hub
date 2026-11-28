import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkspaceManagementGateway } from "./WorkspaceManagementGateway";
import { createEditState, workspaceEditReducer, type WorkspaceEditAction, type WorkspaceEditState, type WorkspaceEditTarget } from "./workspace-edit";

const describe = (error: unknown) => error !== null && typeof error === "object" && "message" in error && typeof error.message === "string" ? error.message : "편집 내용을 확인하지 못했어요.";
export function useWorkspaceEditor(gateway: WorkspaceManagementGateway, authorityKey: string) {
  const [state, setState] = useState<WorkspaceEditState | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const current = useRef<WorkspaceEditState | null>(null), generation = useRef(0), operation = useRef(false), authority = useRef(authorityKey);
  authority.current = authorityKey;
  const replace = useCallback((value: WorkspaceEditState | null) => { current.current = value; setState(value); }, []);
  const dispatch = useCallback((action: WorkspaceEditAction) => { if (current.current) replace(workspaceEditReducer(current.current, action)); }, [replace]);
  useEffect(() => {
    generation.current++; current.current = null; setState(null); operation.current = false; setBusy(false); setError(null);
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
      const same = target.mode === "existing" ? active.session.mode === "existing" && active.session.workspaceId === target.workspaceId : active.session.mode === "new" && active.session.source.repositoryId === target.source.repositoryId && active.session.workspaceName === target.name.trim();
      if (same && active.status === "active" && active.authorityKey === authorityKey && Date.now() / 1000 < active.session.expiresAtUnix) return active;
      setError("현재 편집을 마친 뒤 다시 열어 주세요."); return null;
    }
    operation.current = true; setBusy(true); setError(null);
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
    if (!before || before.status !== "active" || before.authorityKey !== authorityKey || operation.current) return false;
    operation.current = true; setBusy(true); setError(null);
    const epoch = generation.current, sent = structuredClone(before.draft);
    try {
      const ack = await gateway.updateEdit(before.session.draftId, before.session.revision, sent);
      if (epoch !== generation.current || authority.current !== authorityKey || current.current?.session.draftId !== before.session.draftId) return false;
      if (ack.draftId !== before.session.draftId || ack.workspaceId !== before.session.workspaceId || ack.baseCommit !== before.session.baseCommit || ack.baseConfigFingerprint !== before.session.baseConfigFingerprint || ack.source.repositoryId !== before.session.source.repositoryId || ack.revision !== before.session.revision + 1) throw new Error("편집 기준이 변경됐어요. 다시 열어 주세요.");
      const latest = current.current;
      const changedDuringSync = JSON.stringify(latest.draft) !== JSON.stringify(sent);
      replace({ ...latest, session: { ...latest.session, revision: ack.revision, draft: structuredClone(ack.draft) } });
      if (changedDuringSync) { setError("선택이 변경됐어요. 다음을 다시 눌러 주세요."); return false; }
      return true;
    } catch (failure) { if (epoch === generation.current) setError(describe(failure)); return false; }
    finally { if (epoch === generation.current) { operation.current = false; setBusy(false); } }
  }, [gateway, authorityKey, replace]);
  const cancel = useCallback(async () => {
    const id = current.current?.session.draftId;
    generation.current++; operation.current = false; replace(null); setBusy(false); setError(null);
    if (id) await gateway.cancelEdit(id).catch(() => {});
  }, [gateway, replace]);
  return { state, dispatch, begin, sync, cancel, busy, error };
}

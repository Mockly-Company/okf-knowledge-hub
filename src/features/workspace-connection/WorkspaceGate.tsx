import { Activity, useState } from "react";
import { Outlet } from "react-router-dom";
import { needsReauthentication } from "./account-session";
import { GitHubReauthenticationScreen } from "./components/GitHubReauthenticationScreen";
import { useWorkspaceConnection } from "./WorkspaceConnectionProvider";

export function WorkspaceGate() {
  const { account, isCurrentWorkspaceLoading } = useWorkspaceConnection();
  const currentUserId = account.status === "authenticated" || account.status === "logging_out"
    ? account.user.id : null;
  const [identity, setIdentity] = useState<{ id: number | null; suppressDraftRecovery: boolean }>({
    id: currentUserId, suppressDraftRecovery: false,
  });
  if (currentUserId !== null && currentUserId !== identity.id) {
    setIdentity({
      id: currentUserId,
      suppressDraftRecovery: identity.suppressDraftRecovery || identity.id !== null,
    });
  }
  const locked = needsReauthentication(account);

  if (isCurrentWorkspaceLoading) {
    return (
      <main className="workspace-gate__loading">
        <p role="status" aria-label="앱을 준비하는 중" className="m-0">
          앱을 준비하는 중
        </p>
      </main>
    );
  }
  return (
    <>
      {locked && <GitHubReauthenticationScreen />}
      {(!locked || identity.id !== null) && (
        <Activity key={identity.id ?? "signed-out"} mode={locked ? "hidden" : "visible"}>
          <div hidden={locked} inert={locked} className="workspace-gate__route">
            <Outlet context={identity.suppressDraftRecovery} />
          </div>
        </Activity>
      )}
    </>
  );
}

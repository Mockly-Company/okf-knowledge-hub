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
  // Expiry pauses the current account's route; explicit logout discards it.
  const routeIdentity = locked ? identity.id : currentUserId;
  const suppressDraftRecovery = identity.suppressDraftRecovery ||
    (routeIdentity === null && identity.id !== null);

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
      {(!locked || routeIdentity !== null) && (
        <Activity key={routeIdentity ?? "signed-out"} mode={locked ? "hidden" : "visible"}>
          <div hidden={locked} inert={locked} className="workspace-gate__route">
            <Outlet context={suppressDraftRecovery} />
          </div>
        </Activity>
      )}
    </>
  );
}

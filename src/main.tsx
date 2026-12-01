import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "pretendard/dist/web/variable/pretendardvariable.css";
import "@/styles/globals.css";
import { App } from "@/app/App";
import {
  isDesktopTauriRuntime,
  registerPwaServiceWorker,
} from "@/infrastructure/web/webRuntime";
import { createWebCompanionGateways } from "@/infrastructure/web/createWebCompanionGateways";

const isDesktop = isDesktopTauriRuntime();
const webGateways = isDesktop ? null : createWebCompanionGateways();

if (!isDesktop) {
  registerPwaServiceWorker();
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {webGateways ? (
      <App
        runtimeMode="web-pwa"
        workspaceGateway={webGateways.workspaceGateway}
        preferencesRepository={webGateways.preferencesRepository}
        documentsGateway={webGateways.documentsGateway}
        projectBoardGateway={webGateways.projectBoardGateway}
        docsRepositoryGateway={webGateways.docsRepositoryGateway}
        aiGateway={webGateways.aiGateway}
        personalDashboardGateway={webGateways.personalDashboardGateway}
        realtimeHubGateway={webGateways.realtimeHubGateway}
      />
    ) : (
      <App runtimeMode="desktop" />
    )}
  </StrictMode>,
);


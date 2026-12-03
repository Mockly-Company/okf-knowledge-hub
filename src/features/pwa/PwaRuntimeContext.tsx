import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from "react";
import * as webRuntime from "@/infrastructure/web/webRuntime";

export type AppRuntimeMode = "desktop" | "web-pwa";

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export interface PwaRuntimeContextValue {
  mode: AppRuntimeMode;
  isWebPwa: boolean;
  isStandalone: boolean;
  isIosSafari: boolean;
  canPromptInstall: boolean;
  hasUpdate: boolean;
  isRefreshing: boolean;
  promptInstall(): Promise<"accepted" | "dismissed" | "unavailable">;
  checkForUpdate(): Promise<boolean>;
  applyUpdate(): Promise<void>;
}

const PwaRuntimeContext = createContext<PwaRuntimeContextValue>({
  mode: "desktop",
  isWebPwa: false,
  isStandalone: false,
  isIosSafari: false,
  canPromptInstall: false,
  hasUpdate: false,
  isRefreshing: false,
  promptInstall: async () => "unavailable",
  checkForUpdate: async () => false,
  applyUpdate: async () => undefined,
});

const UPDATE_CHECK_THROTTLE_MS = 30_000;
const UPDATE_CHECK_INTERVAL_MS = 5 * 60_000;

function detectStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const mediaStandalone =
    window.matchMedia?.("(display-mode: standalone)")?.matches ?? false;
  const iosStandalone = Boolean(
    (window.navigator as unknown as { standalone?: boolean }).standalone,
  );
  return mediaStandalone || iosStandalone;
}

function detectIosSafari(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  const isIos =
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isSafari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua);
  return isIos && isSafari;
}

export function PwaRuntimeProvider({
  mode = "desktop",
  children,
}: PropsWithChildren<{ mode?: AppRuntimeMode }>) {
  const [deferredPrompt, setDeferredPrompt] =
    useState<BeforeInstallPromptEvent | null>(null);
  const [isStandalone, setIsStandalone] = useState(() =>
    mode === "web-pwa" ? detectStandalone() : false,
  );
  const [hasUpdate, setHasUpdate] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const lastUpdateCheckRef = useRef(0);
  const isIosSafari = useMemo(
    () => (mode === "web-pwa" ? detectIosSafari() : false),
    [mode],
  );

  useEffect(() => {
    if (mode !== "web-pwa" || typeof window === "undefined") {
      return;
    }
    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setDeferredPrompt(event as BeforeInstallPromptEvent);
    };
    const handleInstalled = () => {
      setDeferredPrompt(null);
      setIsStandalone(true);
    };
    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    window.addEventListener("appinstalled", handleInstalled);
    return () => {
      window.removeEventListener(
        "beforeinstallprompt",
        handleBeforeInstallPrompt,
      );
      window.removeEventListener("appinstalled", handleInstalled);
    };
  }, [mode]);

  const checkForUpdate = useCallback(async () => {
    if (mode !== "web-pwa") {
      return false;
    }
    lastUpdateCheckRef.current = Date.now();
    const updated = await webRuntime.checkForPwaUpdate();
    if (updated) {
      setHasUpdate(true);
    }
    return updated;
  }, [mode]);

  const applyUpdate = useCallback(async () => {
    if (mode !== "web-pwa" || isRefreshing) {
      return;
    }
    setIsRefreshing(true);
    await webRuntime.hardRefreshPwa();
  }, [isRefreshing, mode]);

  useEffect(() => {
    if (mode !== "web-pwa" || typeof window === "undefined") {
      return;
    }

    const maybeCheck = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      if (Date.now() - lastUpdateCheckRef.current < UPDATE_CHECK_THROTTLE_MS) {
        return;
      }
      void checkForUpdate();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        maybeCheck();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", maybeCheck);
    window.addEventListener("online", maybeCheck);
    const intervalId = window.setInterval(maybeCheck, UPDATE_CHECK_INTERVAL_MS);

    const swContainer =
      typeof navigator !== "undefined" ? navigator.serviceWorker : undefined;
    let hasController = Boolean(swContainer?.controller);
    const onControllerChange = () => {
      const nextHasController = Boolean(swContainer?.controller);
      if (hasController && nextHasController) {
        setHasUpdate(true);
      }
      hasController = nextHasController;
    };
    swContainer?.addEventListener?.("controllerchange", onControllerChange);

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", maybeCheck);
      window.removeEventListener("online", maybeCheck);
      window.clearInterval(intervalId);
      swContainer?.removeEventListener?.("controllerchange", onControllerChange);
    };
  }, [checkForUpdate, mode]);

  const promptInstall = useCallback(async () => {
    if (!deferredPrompt) {
      return "unavailable" as const;
    }
    await deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    setDeferredPrompt(null);
    if (outcome === "accepted") {
      setIsStandalone(true);
    }
    return outcome;
  }, [deferredPrompt]);

  const value = useMemo<PwaRuntimeContextValue>(
    () => ({
      mode,
      isWebPwa: mode === "web-pwa",
      isStandalone,
      isIosSafari,
      canPromptInstall: Boolean(deferredPrompt) && !isStandalone,
      hasUpdate,
      isRefreshing,
      promptInstall,
      checkForUpdate,
      applyUpdate,
    }),
    [
      applyUpdate,
      checkForUpdate,
      deferredPrompt,
      hasUpdate,
      isIosSafari,
      isRefreshing,
      isStandalone,
      mode,
      promptInstall,
    ],
  );

  return (
    <PwaRuntimeContext.Provider value={value}>
      {children}
    </PwaRuntimeContext.Provider>
  );
}

export function usePwaRuntime(): PwaRuntimeContextValue {
  return useContext(PwaRuntimeContext);
}

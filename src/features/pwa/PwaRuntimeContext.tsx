import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type PropsWithChildren,
} from "react";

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
  promptInstall(): Promise<"accepted" | "dismissed" | "unavailable">;
}

const PwaRuntimeContext = createContext<PwaRuntimeContextValue>({
  mode: "desktop",
  isWebPwa: false,
  isStandalone: false,
  isIosSafari: false,
  canPromptInstall: false,
  promptInstall: async () => "unavailable",
});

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
      promptInstall,
    }),
    [deferredPrompt, isIosSafari, isStandalone, mode, promptInstall],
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

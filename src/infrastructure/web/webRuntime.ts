import { isTauri } from "@tauri-apps/api/core";

export function isDesktopTauriRuntime(): boolean {
  try {
    return isTauri();
  } catch {
    return false;
  }
}

export function isWebCompanionRuntime(): boolean {
  return !isDesktopTauriRuntime();
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isDesktopTauriRuntime()) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
    return;
  }
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export async function copyToClipboard(text: string): Promise<void> {
  if (isDesktopTauriRuntime()) {
    const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
    await writeText(text);
    return;
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  if (typeof document !== "undefined") {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    try {
      const ok = document.execCommand("copy");
      if (!ok) {
        throw new Error("Clipboard copy failed");
      }
    } finally {
      document.body.removeChild(textarea);
    }
    return;
  }
  throw new Error("Clipboard API is unavailable");
}

const ENTRY_SCRIPT_SRC_PATTERNS = [
  /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']*\/assets\/index-[^"']+\.js(?:[?#][^"']*)?)["']/i,
  /<script\b[^>]*\bsrc=["']([^"']*\/assets\/index-[^"']+\.js(?:[?#][^"']*)?)["'][^>]*\btype=["']module["']/i,
];

function normalizeEntryBundleFilename(src: string): string | null {
  const withoutQueryOrHash = src.split(/[?#]/, 1)[0] ?? "";
  const filename = withoutQueryOrHash.split("/").pop() ?? "";
  return filename.length > 0 ? filename : null;
}

export function extractEntryBundleScriptSrc(html: string): string | null {
  for (const pattern of ENTRY_SCRIPT_SRC_PATTERNS) {
    const match = html.match(pattern);
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

export function getCurrentEntryBundleScriptSrc(): string | null {
  if (typeof document === "undefined") {
    return null;
  }
  const script = document.querySelector<HTMLScriptElement>(
    'script[type="module"][src*="/assets/index-"]',
  );
  return script?.getAttribute("src") ?? null;
}

export async function checkForPwaUpdate(
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
): Promise<boolean> {
  const currentSrc = getCurrentEntryBundleScriptSrc();
  if (!currentSrc) {
    return false;
  }
  try {
    const res = await fetchImpl(`/?_okhub_v=${Date.now()}`, {
      cache: "no-store",
      headers: { Accept: "text/html" },
    });
    if (!res.ok) {
      return false;
    }
    const html = await res.text();
    const latestSrc = extractEntryBundleScriptSrc(html);
    const currentFile = normalizeEntryBundleFilename(currentSrc);
    const latestFile = latestSrc ? normalizeEntryBundleFilename(latestSrc) : null;
    return Boolean(currentFile && latestFile && latestFile !== currentFile);
  } catch {
    return false;
  }
}

const CONTROLLER_CHANGE_TIMEOUT_MS = 1500;

function waitForControllerChange(
  sw: ServiceWorkerContainer,
  timeoutMs: number,
): Promise<void> {
  if (typeof sw.addEventListener !== "function") {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      sw.removeEventListener?.("controllerchange", done);
      resolve();
    };
    timer = setTimeout(done, timeoutMs);
    sw.addEventListener("controllerchange", done);
  });
}

export async function hardRefreshPwa(
  reloadImpl?: () => void,
  controllerChangeTimeoutMs = CONTROLLER_CHANGE_TIMEOUT_MS,
): Promise<void> {
  try {
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      const sw = navigator.serviceWorker;
      const reg = await sw.getRegistration();
      if (reg) {
        await reg.update().catch(() => undefined);
        if (reg.waiting) {
          const controllerChanged = waitForControllerChange(
            sw,
            controllerChangeTimeoutMs,
          );
          reg.waiting.postMessage({ type: "SKIP_WAITING" });
          await controllerChanged;
        }
      }
    }
  } catch {
    // Continue reload even if SW update fails.
  }

  if (reloadImpl) {
    reloadImpl();
  } else if (typeof window !== "undefined") {
    window.location.reload();
  }
}

export function registerPwaServiceWorker(): void {
  if (
    import.meta.env.DEV ||
    isDesktopTauriRuntime() ||
    typeof window === "undefined" ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator)
  ) {
    return;
  }
  // Avoid registering SW in non-secure origins other than localhost.
  const isSecure =
    window.location.protocol === "https:" ||
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1";
  if (!isSecure) {
    return;
  }
  window.addEventListener("load", () => {
    void navigator.serviceWorker
      .register("/sw.js")
      .then((registration) => {
        let lastSwUpdateCheckAt = Date.now();
        const checkSwUpdate = () => {
          if (document.visibilityState !== "visible") return;
          const now = Date.now();
          if (now - lastSwUpdateCheckAt < 60_000) return;
          lastSwUpdateCheckAt = now;
          void registration.update().catch(() => undefined);
        };
        document.addEventListener("visibilitychange", checkSwUpdate);
      })
      .catch(() => undefined);
  });
}

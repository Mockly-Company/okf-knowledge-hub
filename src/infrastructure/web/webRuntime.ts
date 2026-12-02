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
    void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}

import { useEffect, useState } from "react";
import { StatusFeedback } from "./status-feedback";

type Toast = { text: string; tone: "success" | "error" };
export const FEEDBACK_DURATION_MS = 5000;

export function usePageToast() {
  const [toast, setToast] = useState<Toast | null>(null);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), FEEDBACK_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [toast]);
  return { toast, setToast };
}

/** Temporary results, with no action or dismiss button. */
export function PageToast({ toast }: { toast: Toast | null }) {
  if (!toast) return null;
  return (
    <div className="pointer-events-none fixed end-[var(--space-4)] bottom-[var(--space-4)] z-50 w-max max-w-[min(420px,calc(100vw-32px))]">
      <StatusFeedback variant="toast" tone={toast.tone}>{toast.text}</StatusFeedback>
    </div>
  );
}

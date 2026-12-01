import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { StatusFeedback } from "@/components/ui/status-feedback";
import { copyToClipboard } from "@/infrastructure/web/webRuntime";

interface DeviceCodeCopyProps {
  code: string;
  writeClipboard?: (text: string) => Promise<void>;
}

type CopyStatus = "idle" | "copied" | "error";

export function DeviceCodeCopy({
  code,
  writeClipboard = copyToClipboard,
}: DeviceCodeCopyProps) {
  const [status, setStatus] = useState<CopyStatus>("idle");
  const resetTimer = useRef<number | null>(null);

  useEffect(() => {
    setStatus("idle");
    return () => {
      if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    };
  }, [code]);

  const copy = async () => {
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    try {
      await writeClipboard(code);
      setStatus("copied");
      resetTimer.current = window.setTimeout(() => setStatus("idle"), 2_000);
    } catch {
      setStatus("error");
    }
  };

  return (
    <div className="device-code-copy">
      <div className="flex flex-wrap items-center gap-[var(--space-2)]">
        <code>{code}</code>
        <Button
          type="button"
          variant="secondary"
          aria-label="사용자 코드 복사"
          onClick={() => void copy()}
        >
          {status === "copied" ? (
            <Check aria-hidden="true" strokeWidth={1.75} />
          ) : (
            <Copy aria-hidden="true" strokeWidth={1.75} />
          )}
          {status === "copied" ? "복사됨" : "코드 복사"}
        </Button>
      </div>
      {status === "error" ? (
        <StatusFeedback variant="field" tone="error" className="device-code-copy__error">
          복사하지 못했습니다. 코드를 직접 선택해 주세요.
        </StatusFeedback>
      ) : null}
    </div>
  );
}

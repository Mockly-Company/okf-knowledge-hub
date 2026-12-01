import { CheckCircle2, Download, Share, Smartphone } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/patterns/StatusBadge";
import { usePwaRuntime } from "./PwaRuntimeContext";

export function PwaInstallCard() {
  const { isWebPwa, isStandalone, isIosSafari, canPromptInstall, promptInstall } =
    usePwaRuntime();
  const [installing, setInstalling] = useState(false);

  if (!isWebPwa) {
    return null;
  }

  const handleInstall = async () => {
    setInstalling(true);
    try {
      await promptInstall();
    } finally {
      setInstalling(false);
    }
  };

  return (
    <section
      className="grid gap-[var(--space-4)] rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface)] p-[var(--panel-padding)]"
      aria-labelledby="pwa-install-title"
    >
      <div className="flex items-center justify-between gap-[var(--space-3)]">
        <div className="flex items-center gap-[var(--space-3)]">
          <span
            className="grid size-9 shrink-0 place-items-center rounded-[var(--radius-md)] bg-[var(--color-canvas)] text-[var(--color-primary-text)]"
            aria-hidden="true"
          >
            <Smartphone className="size-5" strokeWidth={1.75} />
          </span>
          <div>
            <h3
              id="pwa-install-title"
              className="m-0 text-[length:var(--font-ui-size)] font-[number:var(--font-weight-section-title)] text-[var(--color-text-strong)]"
            >
              모바일 홈 화면 설치 (PWA)
            </h3>
            <p className="m-0 text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
              앱스토어 없이 iOS·Android 홈 화면에서 전체 화면으로 바로 열 수 있습니다.
            </p>
          </div>
        </div>
        {isStandalone ? (
          <StatusBadge tone="success">설치됨</StatusBadge>
        ) : null}
      </div>

      {isStandalone ? (
        <p className="m-0 flex items-center gap-[var(--space-2)] text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
          <CheckCircle2
            aria-hidden="true"
            className="size-[var(--icon-size)] text-[var(--color-primary-text)]"
            strokeWidth={1.75}
          />
          홈 화면 앱(Standalone) 모드로 실행 중입니다.
        </p>
      ) : canPromptInstall ? (
        <div>
          <Button
            type="button"
            disabled={installing}
            onClick={() => void handleInstall()}
          >
            <Download aria-hidden="true" strokeWidth={1.75} />
            {installing ? "설치 창 여는 중…" : "홈 화면에 설치"}
          </Button>
        </div>
      ) : isIosSafari ? (
        <p className="m-0 flex items-start gap-[var(--space-2)] text-[length:var(--font-meta-size)] text-[var(--color-text-default)]">
          <Share
            aria-hidden="true"
            className="mt-0.5 size-[var(--icon-size)] shrink-0 text-[var(--color-primary-text)]"
            strokeWidth={1.75}
          />
          <span>
            Safari 하단의 <strong>공유</strong> 버튼을 누른 뒤{" "}
            <strong>홈 화면에 추가</strong>를 선택하세요.
          </span>
        </p>
      ) : (
        <p className="m-0 text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
          브라우저 메뉴에서 <strong>홈 화면에 추가</strong> 또는{" "}
          <strong>앱 설치</strong>를 선택해 설치할 수 있습니다.
        </p>
      )}
    </section>
  );
}

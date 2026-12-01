import { useEffect, useId, useState } from "react";
import { Radio, RefreshCw } from "lucide-react";
import { StatusBadge, type StatusTone } from "@/components/patterns/StatusBadge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useOptionalRealtimeHub } from "./RealtimeHubProvider";
import type { RealtimeConnectionState } from "./model";

function statusBadgeMeta(state: RealtimeConnectionState): {
  label: string;
  tone: StatusTone;
} {
  switch (state) {
    case "connected":
      return { label: "연결됨", tone: "success" };
    case "connecting":
      return { label: "연결 중", tone: "info" };
    case "error":
      return { label: "연결 오류", tone: "error" };
    case "disconnected":
      return { label: "대기 중", tone: "neutral" };
    case "unconfigured":
    default:
      return { label: "미설정", tone: "neutral" };
  }
}

export function RealtimeHubSettingsPanel() {
  const realtime = useOptionalRealtimeHub();
  const inputId = useId();
  const [urlInput, setUrlInput] = useState(realtime?.status.hubUrl ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setUrlInput(realtime?.status.hubUrl ?? "");
  }, [realtime?.status.hubUrl]);

  if (!realtime) {
    return null;
  }

  const badge = statusBadgeMeta(realtime.status.state);
  const trimmedCurrent = realtime.status.hubUrl ?? "";
  const webhookUrl = trimmedCurrent
    ? `${trimmedCurrent.replace(/\/+$/, "")}/webhooks/github`
    : null;

  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    if (!realtime || saving) {
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const next = await realtime.setHubUrl(urlInput.trim() || null);
      if (next.lastError) {
        setError(next.lastError);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Cloudflare 실시간 허브 주소를 저장하지 못했습니다.",
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleDisconnect() {
    if (!realtime || saving) {
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await realtime.setHubUrl(null);
      setUrlInput("");
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "실시간 허브 연결을 해제하지 못했습니다.",
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleReconnect() {
    if (!realtime || saving) {
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const next = await realtime.reconnect();
      if (next.lastError) {
        setError(next.lastError);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "실시간 허브에 다시 연결하지 못했습니다.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      className="github-account-card"
      aria-labelledby="cloudflare-realtime-title"
    >
      <div className="github-account-card__heading">
        <span className="github-account-card__provider-icon" aria-hidden="true">
          <Radio />
        </span>
        <div className="flex flex-1 items-center justify-between gap-[var(--space-2)]">
          <h3 id="cloudflare-realtime-title">Cloudflare 실시간 허브</h3>
          <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
        </div>
      </div>

      <p className="m-0 text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
        GitHub App PR Webhook 실시간 알림, 팀 워크스페이스 공유, 워크스페이스 팀 채팅을 연결합니다.
      </p>

      <form onSubmit={(e) => void handleSave(e)} className="grid gap-[var(--space-3)]">
        <div className="grid gap-[var(--space-2)]">
          <label
            htmlFor={inputId}
            className="text-[length:var(--font-meta-size)] font-[number:var(--font-weight-control)] text-[var(--color-text-strong)]"
          >
            Worker URL
          </label>
          <div className="flex flex-wrap gap-[var(--space-2)]">
            <Input
              id={inputId}
              type="url"
              placeholder="https://okhub-realtime-hub.your-subdomain.workers.dev"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              disabled={saving}
              className="min-w-[260px] flex-1"
            />
            <Button type="submit" disabled={saving} loading={saving}>
              저장
            </Button>
            {trimmedCurrent ? (
              <>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={saving}
                  onClick={() => void handleReconnect()}
                >
                  <RefreshCw aria-hidden="true" strokeWidth={1.75} />
                  다시 연결
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => void handleDisconnect()}
                >
                  해제
                </Button>
              </>
            ) : null}
          </div>
        </div>
      </form>

      {webhookUrl ? (
        <p className="m-0 text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
          GitHub App Webhook URL: <code>{webhookUrl}</code>
        </p>
      ) : null}

      {(error ?? realtime.status.lastError) ? (
        <p role="alert" className="m-0 text-[length:var(--font-meta-size)] text-[var(--color-error)]">
          {error ?? realtime.status.lastError}
        </p>
      ) : null}
    </section>
  );
}

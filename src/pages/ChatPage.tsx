import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Send } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PageHeader } from "@/components/patterns/PageHeader";
import { StatusBadge } from "@/components/patterns/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  StatusFeedback,
  StatusFeedbackDescription,
  StatusFeedbackTitle,
} from "@/components/ui/status-feedback";
import { useOptionalActiveProject } from "@/features/active-project/ActiveProjectProvider";
import type { ChatHistoryPage } from "@/features/realtime/model";
import { realtimeKeys } from "@/features/realtime/queryKeys";
import { useOptionalRealtimeHub } from "@/features/realtime/RealtimeHubProvider";
import { resolveWorkspaceDisplayTitle } from "@/features/realtime/workspaceAlias";
import { useOptionalWorkspaceConnection } from "@/features/workspace-connection/WorkspaceConnectionProvider";

function formatMessageTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return date.toLocaleTimeString("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function ChatPage() {
  const realtime = useOptionalRealtimeHub();
  const activeProject = useOptionalActiveProject();
  const connection = useOptionalWorkspaceConnection();
  const queryClient = useQueryClient();

  const workspace = activeProject?.activeWorkspace ?? null;
  const workspaceId = workspace?.id ?? null;
  const isAuthenticated = connection?.account.status === "authenticated";
  const currentUserId =
    connection?.account.status === "authenticated"
      ? connection.account.user.id
      : null;

  const [draft, setDraft] = useState("");
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const lastMarkedIdRef = useRef<string | null>(null);
  const listBottomRef = useRef<HTMLDivElement | null>(null);

  const isRealtimeReady =
    Boolean(realtime) &&
    isAuthenticated &&
    realtime?.status.state === "connected" &&
    workspaceId !== null;

  useEffect(() => {
    if (!realtime || !workspaceId) {
      return;
    }
    realtime.setActiveChatWorkspaceId(workspaceId);
    return () => {
      realtime.setActiveChatWorkspaceId(null);
    };
  }, [realtime, workspaceId]);

  const chatQuery = useQuery<ChatHistoryPage>({
    queryKey: workspaceId
      ? realtimeKeys.chat(workspaceId)
      : ["realtime", "chat", "none"],
    queryFn: () => realtime!.gateway.listChatMessages(workspaceId!, undefined, 50),
    enabled: isRealtimeReady,
  });

  const messages = chatQuery.data?.messages ?? [];
  const nextBefore = chatQuery.data?.nextBefore ?? null;
  const latestMessage =
    messages.length > 0 ? messages[messages.length - 1] : null;

  // 최신 메시지 수신/열람 시 읽음 커서 갱신
  useEffect(() => {
    if (
      !realtime ||
      !workspaceId ||
      !latestMessage ||
      lastMarkedIdRef.current === latestMessage.id
    ) {
      return;
    }
    lastMarkedIdRef.current = latestMessage.id;
    void realtime
      .markWorkspaceChatRead(
        workspaceId,
        latestMessage.id,
        latestMessage.createdAt,
      )
      .catch(() => undefined);
  }, [latestMessage, realtime, workspaceId]);

  useEffect(() => {
    listBottomRef.current?.scrollIntoView?.({ block: "end" });
  }, [messages.length, workspaceId]);

  const sendMutation = useMutation({
    mutationFn: (body: string) =>
      realtime!.gateway.sendChatMessage(workspaceId!, body),
    onSuccess: (created) => {
      if (!workspaceId) {
        return;
      }
      queryClient.setQueryData<ChatHistoryPage | undefined>(
        realtimeKeys.chat(workspaceId),
        (current) => {
          if (!current) {
            return { messages: [created], nextBefore: null };
          }
          if (current.messages.some((item) => item.id === created.id)) {
            return current;
          }
          return {
            ...current,
            messages: [...current.messages, created],
          };
        },
      );
      lastMarkedIdRef.current = created.id;
      setDraft("");
      setSendError(null);
    },
    onError: (err) => {
      setSendError(
        err instanceof Error ? err.message : "메시지를 전송하지 못했습니다.",
      );
    },
  });

  async function handleLoadOlder() {
    if (!realtime || !workspaceId || !nextBefore || loadingOlder) {
      return;
    }
    setLoadingOlder(true);
    try {
      const older = await realtime.gateway.listChatMessages(
        workspaceId,
        nextBefore,
        50,
      );
      queryClient.setQueryData<ChatHistoryPage | undefined>(
        realtimeKeys.chat(workspaceId),
        (current) => {
          const existing = current?.messages ?? [];
          const seen = new Set(existing.map((m) => m.id));
          const prepended = older.messages.filter((m) => !seen.has(m.id));
          return {
            messages: [...prepended, ...existing],
            nextBefore: older.nextBefore,
          };
        },
      );
    } finally {
      setLoadingOlder(false);
    }
  }

  function submitDraft() {
    const trimmed = draft.trim();
    if (!trimmed || !isRealtimeReady || sendMutation.isPending) {
      return;
    }
    sendMutation.mutate(trimmed);
  }

  const workspaceDisplayTitle = workspace
    ? resolveWorkspaceDisplayTitle(workspace, realtime?.sharedWorkspaces)
    : null;

  return (
    <section
      className="flex h-full min-h-0 flex-col bg-[var(--color-surface)] px-[var(--page-padding-inline)] pt-[var(--page-block-start)] pb-[var(--space-6)]"
      aria-labelledby="team-chat-title"
    >
      <PageHeader
        titleId="team-chat-title"
        title={workspaceDisplayTitle ? `${workspaceDisplayTitle} 팀 채팅` : "팀 채팅"}
        actions={
          realtime ? (
            <StatusBadge
              tone={
                realtime.status.state === "connected"
                  ? "success"
                  : realtime.status.state === "error"
                    ? "error"
                    : "neutral"
              }
            >
              {realtime.status.state === "connected"
                ? "실시간 연결됨"
                : realtime.status.state === "connecting"
                  ? "연결 중"
                  : "연결 안 됨"}
            </StatusBadge>
          ) : null
        }
      />

      {!realtime || realtime.status.state === "unconfigured" ? (
        <div className="mt-[var(--space-6)] max-w-2xl">
          <StatusFeedback
            variant="content"
            tone="info"
            action={
              <Button asChild variant="primary">
                <Link to="/settings?category=external">외부 연결 설정</Link>
              </Button>
            }
          >
            <StatusFeedbackTitle>
              Cloudflare 실시간 허브 연결이 필요합니다
            </StatusFeedbackTitle>
            <StatusFeedbackDescription>
              Settings &gt; 외부 연결에서 Cloudflare Worker URL을 등록하면 워크스페이스별 팀 채팅과 실시간 PR 알림을 사용할 수 있습니다.
            </StatusFeedbackDescription>
          </StatusFeedback>
        </div>
      ) : !isAuthenticated ? (
        <div className="mt-[var(--space-6)] max-w-2xl">
          <StatusFeedback
            variant="content"
            tone="warning"
            action={
              <Button asChild variant="primary">
                <Link to="/settings?category=external">GitHub 로그인</Link>
              </Button>
            }
          >
            <StatusFeedbackTitle>GitHub 로그인이 필요합니다</StatusFeedbackTitle>
            <StatusFeedbackDescription>
              팀 채팅을 사용하려면 먼저 GitHub 계정에 로그인해 주세요.
            </StatusFeedbackDescription>
          </StatusFeedback>
        </div>
      ) : !workspace ? (
        <div className="mt-[var(--space-6)] max-w-2xl">
          <StatusFeedback variant="content" tone="info">
            <StatusFeedbackTitle>선택된 워크스페이스가 없습니다</StatusFeedbackTitle>
            <StatusFeedbackDescription>
              사이드바에서 워크스페이스를 선택하면 해당 팀 채팅방이 열립니다.
            </StatusFeedbackDescription>
          </StatusFeedback>
        </div>
      ) : realtime.status.state !== "connected" ? (
        <div className="mt-[var(--space-6)] max-w-2xl">
          <StatusFeedback
            variant="content"
            tone={realtime.status.state === "error" ? "error" : "info"}
            action={
              <Button
                type="button"
                variant="secondary"
                onClick={() => void realtime.reconnect()}
              >
                다시 연결
              </Button>
            }
          >
            <StatusFeedbackTitle>
              실시간 허브에 연결하는 중입니다
            </StatusFeedbackTitle>
            <StatusFeedbackDescription>
              {realtime.status.lastError ??
                "잠시 후 다시 연결하거나 설정에서 Worker URL을 확인해 주세요."}
            </StatusFeedbackDescription>
          </StatusFeedback>
        </div>
      ) : (
        <div className="mt-[var(--space-6)] flex min-h-0 flex-1 flex-col rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-canvas)]">
          <div className="flex-1 overflow-y-auto p-[var(--space-4)]">
            {nextBefore ? (
              <div className="mb-[var(--space-4)] flex justify-center">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={loadingOlder}
                  loading={loadingOlder}
                  onClick={() => void handleLoadOlder()}
                >
                  이전 메시지 더 보기
                </Button>
              </div>
            ) : null}

            {chatQuery.isLoading ? (
              <p role="status" className="text-[var(--color-text-muted)]">
                대화 내역을 불러오는 중…
              </p>
            ) : chatQuery.isError ? (
              <StatusFeedback
                variant="banner"
                tone="error"
                action={
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => void chatQuery.refetch()}
                  >
                    다시 시도
                  </Button>
                }
              >
                <StatusFeedbackTitle>
                  대화 내역을 불러오지 못했습니다
                </StatusFeedbackTitle>
              </StatusFeedback>
            ) : messages.length === 0 ? (
              <p className="text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
                아직 대화가 없습니다. 팀원에게 현재 작업 현황을 남겨보세요.
              </p>
            ) : (
              <ul className="m-0 grid list-none gap-[var(--space-3)] p-0">
                {messages.map((msg) => {
                  const isMine = currentUserId === msg.authorId;
                  return (
                    <li
                      key={msg.id}
                      className="rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface)] p-[var(--space-3)]"
                    >
                      <div className="flex items-center justify-between gap-[var(--space-2)]">
                        <strong className="text-[length:var(--font-meta-size)] font-[number:var(--font-weight-control)] text-[var(--color-text-strong)]">
                          {`@${msg.authorLogin}${isMine ? " (나)" : ""}`}
                        </strong>
                        <span className="text-[length:var(--font-meta-size)] text-[var(--color-text-muted)] tabular-nums">
                          {formatMessageTime(msg.createdAt)}
                        </span>
                      </div>
                      <p className="m-0 mt-[var(--space-1)] whitespace-pre-wrap break-words text-[var(--color-text-default)]">
                        {msg.body}
                      </p>
                    </li>
                  );
                })}
              </ul>
            )}
            <div ref={listBottomRef} />
          </div>

          <form
            onSubmit={(event) => {
              event.preventDefault();
              submitDraft();
            }}
            className="grid gap-[var(--space-2)] border-t border-[var(--color-border)] bg-[var(--color-surface)] p-[var(--space-3)]"
          >
            {sendError ? (
              <p
                role="alert"
                className="m-0 text-[length:var(--font-meta-size)] text-[var(--color-error)]"
              >
                {sendError}
              </p>
            ) : null}
            <div className="flex items-end gap-[var(--space-2)]">
              <textarea
                aria-label="팀 채팅 메시지 입력"
                rows={2}
                maxLength={2000}
                placeholder="작업 공유나 간단한 메모를 입력하세요… (Enter 전송, Shift+Enter 줄바꿈)"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing
                  ) {
                    e.preventDefault();
                    submitDraft();
                  }
                }}
                disabled={sendMutation.isPending}
                className="min-h-[44px] flex-1 resize-y rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-canvas)] px-[var(--space-3)] py-[var(--space-2)] text-[var(--color-text-default)] focus-visible:outline-[length:var(--focus-ring-width)] focus-visible:outline-solid focus-visible:outline-[var(--color-primary)]"
              />
              <Button
                type="submit"
                variant="primary"
                disabled={!draft.trim() || sendMutation.isPending}
                loading={sendMutation.isPending}
              >
                <Send aria-hidden="true" strokeWidth={1.75} />
                전송
              </Button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}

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
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Button } from "@/components/ui/button";
import {
  StatusFeedback,
  StatusFeedbackDescription,
  StatusFeedbackTitle,
} from "@/components/ui/status-feedback";
import { personalDashboardKeys } from "@/features/dashboard/queryKeys";
import { projectBoardKeys } from "@/features/project-board/queryKeys";
import { useOptionalWorkspaceConnection } from "@/features/workspace-connection/WorkspaceConnectionProvider";
import { sharedRealtimeHubGateway } from "@/infrastructure/realtime/TauriRealtimeHubGateway";
import type { RealtimeHubGateway } from "./RealtimeHubGateway";
import type {
  ChatHistoryPage,
  ChatMessageRecord,
  PrNotificationEvent,
  PresenceUser,
  PublishSharedWorkspaceInput,
  RealtimeStatus,
  SharedWorkspaceRecord,
} from "./model";
import { realtimeKeys } from "./queryKeys";

export interface RealtimeHubContextValue {
  gateway: RealtimeHubGateway;
  status: RealtimeStatus;
  sharedWorkspaces: SharedWorkspaceRecord[];
  isLoadingSharedWorkspaces: boolean;
  unreadCounts: Record<string, number>;
  onlineUsers: PresenceUser[];
  typingUsersByWorkspace: Record<string, string[]>;
  activeToastNotification: PrNotificationEvent | null;
  dismissToast(): void;
  setHubUrl(url: string | null): Promise<RealtimeStatus>;
  reconnect(): Promise<RealtimeStatus>;
  refreshSharedWorkspaces(): Promise<void>;
  publishSharedWorkspace(
    input: PublishSharedWorkspaceInput,
  ): Promise<SharedWorkspaceRecord | null>;
  deleteSharedWorkspace(workspaceId: string): Promise<void>;
  markWorkspaceChatRead(
    workspaceId: string,
    lastReadMessageId: string,
    lastReadAt?: string,
  ): Promise<void>;
  setActiveChatWorkspaceId(workspaceId: string | null): void;
}

const RealtimeHubContext = createContext<RealtimeHubContextValue | null>(null);

const DEFAULT_STATUS: RealtimeStatus = {
  state: "unconfigured",
  hubUrl: null,
  installationIds: [],
  lastError: null,
};

function describePrToastAction(action: string): string {
  switch (action) {
    case "opened":
      return "새 PR";
    case "reopened":
      return "PR 재오픈";
    case "ready_for_review":
      return "리뷰 준비";
    case "review_requested":
      return "리뷰 요청";
    case "merged":
      return "PR 병합";
    case "closed":
      return "PR 닫힘";
    case "review_approved":
      return "리뷰 승인";
    case "review_changes_requested":
      return "수정 요청";
    case "review_commented":
      return "리뷰 코멘트";
    default:
      return action;
  }
}

function isSafeGithubPrUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "github.com";
  } catch {
    return false;
  }
}

export function RealtimeHubProvider({
  gateway = sharedRealtimeHubGateway,
  children,
}: PropsWithChildren<{ gateway?: RealtimeHubGateway }>) {
  const queryClient = useQueryClient();
  const connection = useOptionalWorkspaceConnection();
  const authStatus = connection?.account.status ?? "unauthenticated";
  const authSessionVersion = connection?.authSessionVersion ?? 0;
  const currentUserId =
    connection?.account.status === "authenticated"
      ? connection.account.user.id
      : null;

  const [status, setStatus] = useState<RealtimeStatus>(DEFAULT_STATUS);
  const [onlineUsers, setOnlineUsers] = useState<PresenceUser[]>([]);
  const [typingUsersByWorkspace, setTypingUsersByWorkspace] = useState<
    Record<string, string[]>
  >({});
  const [activeToast, setActiveToast] = useState<PrNotificationEvent | null>(
    null,
  );
  const activeChatWorkspaceIdRef = useRef<string | null>(null);
  const typingTimersRef = useRef<Map<string, number>>(new Map());
  const currentUserIdRef = useRef<number | null>(currentUserId);
  useEffect(() => {
    currentUserIdRef.current = currentUserId;
  }, [currentUserId]);

  const setActiveChatWorkspaceId = useCallback((workspaceId: string | null) => {
    activeChatWorkspaceIdRef.current = workspaceId;
  }, []);

  // 초기 상태 조회 및 Tauri 백엔드 이벤트 구독
  useEffect(() => {
    let mounted = true;
    const unlisteners: Array<() => void> = [];
    const timers = typingTimersRef.current;

    const removeTyper = (workspaceId: string, login: string) => {
      setTypingUsersByWorkspace((prev) => {
        const list = prev[workspaceId];
        if (!list || !list.includes(login)) {
          return prev;
        }
        const nextList = list.filter((item) => item !== login);
        if (nextList.length === 0) {
          const rest = { ...prev };
          delete rest[workspaceId];
          return rest;
        }
        return { ...prev, [workspaceId]: nextList };
      });
    };

    void gateway.getStatus().then((initial) => {
      if (mounted) {
        setStatus(initial);
      }
    });

    void Promise.all([
      gateway.onStatus((next) => {
        if (mounted) {
          setStatus(next);
          if (next.state !== "connected") {
            setOnlineUsers([]);
            setTypingUsersByWorkspace({});
          }
        }
      }),
      gateway.onPrNotification((notification) => {
        if (!mounted) {
          return;
        }
        setActiveToast(notification);
        void queryClient.invalidateQueries({ queryKey: personalDashboardKeys.all });
        void queryClient.invalidateQueries({ queryKey: projectBoardKeys.boards });
        void queryClient.invalidateQueries({ queryKey: realtimeKeys.notifications });
      }),
      gateway.onChatMessage((message) => {
        if (!mounted) {
          return;
        }
        removeTyper(message.workspaceId, message.authorLogin);
        queryClient.setQueryData<ChatHistoryPage | undefined>(
          realtimeKeys.chat(message.workspaceId),
          (current) => {
            if (!current) {
              return { messages: [message], nextBefore: null };
            }
            if (current.messages.some((item) => item.id === message.id)) {
              return current;
            }
            return {
              ...current,
              messages: [...current.messages, message],
            };
          },
        );
        if (
          !message.deletedAt &&
          activeChatWorkspaceIdRef.current !== message.workspaceId &&
          message.authorId !== currentUserIdRef.current
        ) {
          queryClient.setQueryData<Record<string, number> | undefined>(
            realtimeKeys.unreadCounts,
            (current) => ({
              ...(current ?? {}),
              [message.workspaceId]:
                ((current ?? {})[message.workspaceId] ?? 0) + 1,
            }),
          );
        }
      }),
      gateway.onChatUpdated((message) => {
        if (!mounted) {
          return;
        }
        queryClient.setQueryData<ChatHistoryPage | undefined>(
          realtimeKeys.chat(message.workspaceId),
          (current) => {
            if (!current) {
              return current;
            }
            return {
              ...current,
              messages: current.messages.map((item) =>
                item.id === message.id ? message : item,
              ),
            };
          },
        );
      }),
      gateway.onChatDeleted((event) => {
        if (!mounted) {
          return;
        }
        queryClient.setQueryData<ChatHistoryPage | undefined>(
          realtimeKeys.chat(event.workspaceId),
          (current) => {
            if (!current) {
              return current;
            }
            return {
              ...current,
              messages: current.messages.map((item) =>
                item.id === event.id
                  ? {
                      ...item,
                      body: "삭제된 메시지입니다.",
                      deletedAt: event.deletedAt,
                      mentions: [],
                      attachments: [],
                    }
                  : item,
              ),
            };
          },
        );
      }),
      gateway.onPresence((users) => {
        if (mounted) {
          setOnlineUsers(users);
        }
      }),
      gateway.onTyping((event) => {
        if (!mounted || event.userId === currentUserIdRef.current) {
          return;
        }
        const timerKey = `${event.workspaceId}::${event.login}`;
        const prevTimer = timers.get(timerKey);
        if (prevTimer !== undefined) {
          window.clearTimeout(prevTimer);
          timers.delete(timerKey);
        }
        if (!event.isTyping) {
          removeTyper(event.workspaceId, event.login);
          return;
        }
        setTypingUsersByWorkspace((prev) => {
          const existing = prev[event.workspaceId] ?? [];
          if (existing.includes(event.login)) {
            return prev;
          }
          return {
            ...prev,
            [event.workspaceId]: [...existing, event.login],
          };
        });
        const nextTimer = window.setTimeout(() => {
          timers.delete(timerKey);
          if (mounted) {
            removeTyper(event.workspaceId, event.login);
          }
        }, 5_000);
        timers.set(timerKey, nextTimer);
      }),
    ]).then((registered) => {
      if (!mounted) {
        for (const fn of registered) {
          fn();
        }
        return;
      }
      unlisteners.push(...registered);
    });

    return () => {
      mounted = false;
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
      for (const fn of unlisteners) {
        fn();
      }
    };
  }, [gateway, queryClient]);

  // 인증 상태 전환 시 실시간 허브 연결 / 정리
  const lastReconnectedVersionRef = useRef(0);
  useEffect(() => {
    if (authStatus === "authenticated") {
      if (lastReconnectedVersionRef.current !== authSessionVersion) {
        lastReconnectedVersionRef.current = authSessionVersion;
        void gateway.reconnect().then((next) => setStatus(next));
      }
      return;
    }
    if (
      authStatus === "signed_out" ||
      authStatus === "reauthentication_required"
    ) {
      lastReconnectedVersionRef.current = 0;
      setActiveToast(null);
      queryClient.removeQueries({ queryKey: realtimeKeys.all });
      void gateway.getStatus().then((next) => setStatus(next));
    }
  }, [authSessionVersion, authStatus, gateway, queryClient]);

  // 알림 토스트 12초 후 자동 닫힘
  useEffect(() => {
    if (!activeToast) {
      return;
    }
    const timer = window.setTimeout(() => setActiveToast(null), 12_000);
    return () => window.clearTimeout(timer);
  }, [activeToast]);

  const isConnectedAndAuthed =
    authStatus === "authenticated" && status.state === "connected";

  useEffect(() => {
    if (!isConnectedAndAuthed) {
      return;
    }
    let active = true;
    void gateway
      .listPresence()
      .then((users) => {
        if (active) {
          setOnlineUsers(users);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [gateway, isConnectedAndAuthed]);

  const sharedWorkspacesQuery = useQuery<SharedWorkspaceRecord[]>({
    queryKey: realtimeKeys.sharedWorkspaces,
    queryFn: () => gateway.listSharedWorkspaces(),
    enabled: isConnectedAndAuthed,
    staleTime: 30_000,
  });

  const unreadCountsQuery = useQuery<Record<string, number>>({
    queryKey: realtimeKeys.unreadCounts,
    queryFn: () => gateway.listUnreadCounts(),
    enabled: isConnectedAndAuthed,
    staleTime: 30_000,
  });

  const setHubUrl = useCallback(
    async (url: string | null) => {
      const next = await gateway.setHubUrl(url);
      setStatus(next);
      if (next.state === "connected") {
        void queryClient.invalidateQueries({ queryKey: realtimeKeys.all });
      } else {
        queryClient.removeQueries({ queryKey: realtimeKeys.all });
      }
      return next;
    },
    [gateway, queryClient],
  );

  const reconnect = useCallback(async () => {
    const next = await gateway.reconnect();
    setStatus(next);
    if (next.state === "connected") {
      void queryClient.invalidateQueries({ queryKey: realtimeKeys.all });
    }
    return next;
  }, [gateway, queryClient]);

  const refreshSharedWorkspaces = useCallback(async () => {
    if (!isConnectedAndAuthed) {
      return;
    }
    await queryClient.invalidateQueries({
      queryKey: realtimeKeys.sharedWorkspaces,
    });
  }, [isConnectedAndAuthed, queryClient]);

  const publishSharedWorkspace = useCallback(
    async (input: PublishSharedWorkspaceInput) => {
      if (status.state !== "connected") {
        return null;
      }
      const saved = await gateway.publishSharedWorkspace(input);
      void queryClient.invalidateQueries({
        queryKey: realtimeKeys.sharedWorkspaces,
      });
      return saved;
    },
    [gateway, queryClient, status.state],
  );

  const deleteSharedWorkspace = useCallback(
    async (workspaceId: string) => {
      if (status.state !== "connected") {
        return;
      }
      await gateway.deleteSharedWorkspace(workspaceId);
      queryClient.setQueryData<SharedWorkspaceRecord[] | undefined>(
        realtimeKeys.sharedWorkspaces,
        (current) =>
          current?.filter((item) => item.workspaceId !== workspaceId),
      );
      void queryClient.invalidateQueries({
        queryKey: realtimeKeys.sharedWorkspaces,
      });
    },
    [gateway, queryClient, status.state],
  );

  const markWorkspaceChatRead = useCallback(
    async (
      workspaceId: string,
      lastReadMessageId: string,
      lastReadAt?: string,
    ) => {
      await gateway.markChatRead(workspaceId, lastReadMessageId, lastReadAt);
      queryClient.setQueryData<Record<string, number> | undefined>(
        realtimeKeys.unreadCounts,
        (current) => {
          if (!current) {
            return current;
          }
          const next = { ...current };
          delete next[workspaceId];
          return next;
        },
      );
    },
    [gateway, queryClient],
  );

  const dismissToast = useCallback(() => setActiveToast(null), []);

  const value = useMemo<RealtimeHubContextValue>(
    () => ({
      gateway,
      status,
      sharedWorkspaces: sharedWorkspacesQuery.data ?? [],
      isLoadingSharedWorkspaces: sharedWorkspacesQuery.isFetching,
      unreadCounts: unreadCountsQuery.data ?? {},
      onlineUsers,
      typingUsersByWorkspace,
      activeToastNotification: activeToast,
      dismissToast,
      setHubUrl,
      reconnect,
      refreshSharedWorkspaces,
      publishSharedWorkspace,
      deleteSharedWorkspace,
      markWorkspaceChatRead,
      setActiveChatWorkspaceId,
    }),
    [
      activeToast,
      deleteSharedWorkspace,
      dismissToast,
      gateway,
      markWorkspaceChatRead,
      onlineUsers,
      publishSharedWorkspace,
      reconnect,
      refreshSharedWorkspaces,
      setActiveChatWorkspaceId,
      setHubUrl,
      sharedWorkspacesQuery.data,
      sharedWorkspacesQuery.isFetching,
      status,
      typingUsersByWorkspace,
      unreadCountsQuery.data,
    ],
  );

  return (
    <RealtimeHubContext.Provider value={value}>
      {children}
      {activeToast ? (
        <div
          className="fixed right-[var(--space-4)] bottom-[var(--space-4)] z-50 w-[min(420px,calc(100vw-32px))]"
          aria-label="실시간 PR 알림"
        >
          <StatusFeedback
            variant="toast"
            tone="info"
            action={
              <>
                {isSafeGithubPrUrl(activeToast.url) ? (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      void openUrl(activeToast.url).catch(() => undefined);
                    }}
                  >
                    PR 열기
                  </Button>
                ) : null}
                <Button type="button" variant="ghost" onClick={dismissToast}>
                  닫기
                </Button>
              </>
            }
          >
            <StatusFeedbackTitle>
              {`[${activeToast.repositoryFullName}] #${activeToast.prNumber} ${describePrToastAction(activeToast.action)}`}
            </StatusFeedbackTitle>
            <StatusFeedbackDescription>
              {`${activeToast.title} · @${activeToast.authorLogin}`}
            </StatusFeedbackDescription>
          </StatusFeedback>
        </div>
      ) : null}
    </RealtimeHubContext.Provider>
  );
}

export function useOptionalRealtimeHub(): RealtimeHubContextValue | null {
  return useContext(RealtimeHubContext);
}

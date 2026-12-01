import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ExternalLink,
  ImagePlus,
  Pencil,
  Send,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { PageHeader } from "@/components/patterns/PageHeader";
import { StatusBadge } from "@/components/patterns/StatusBadge";
import { Button, IconButton } from "@/components/ui/button";
import {
  StatusFeedback,
  StatusFeedbackDescription,
  StatusFeedbackTitle,
} from "@/components/ui/status-feedback";
import { useOptionalActiveProject } from "@/features/active-project/ActiveProjectProvider";
import type { ProjectBoardGateway } from "@/features/project-board/ProjectBoardGateway";
import {
  compressImageToWebp,
  type CompressedWebpImage,
} from "@/features/realtime/imageCompression";
import type {
  ChatAttachmentRecord,
  ChatHistoryPage,
  ChatMessageRecord,
} from "@/features/realtime/model";
import type { RealtimeHubGateway } from "@/features/realtime/RealtimeHubGateway";
import {
  getMentionQueryAtCursor,
  insertMention,
  tokenizeMentions,
} from "@/features/realtime/mentionUtils";
import { realtimeKeys } from "@/features/realtime/queryKeys";
import { useOptionalRealtimeHub } from "@/features/realtime/RealtimeHubProvider";
import { resolveWorkspaceDisplayTitle } from "@/features/realtime/workspaceAlias";
import { useOptionalWorkspaceConnection } from "@/features/workspace-connection/WorkspaceConnectionProvider";

export interface ChatPageProps {
  workspaceIdOverride?: string | null;
  workspaceTitleOverride?: string | null;
  standalone?: boolean;
  projectBoardGateway?: ProjectBoardGateway;
  headerExtraActions?: ReactNode;
}

interface MergedMemberItem {
  login: string;
  userId?: number;
  avatarUrl: string;
  online: boolean;
  roleLabel?: string;
}

function formatMessageTime(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }
  return parsed.toLocaleTimeString("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function mergeChatMessages(
  existing: ChatMessageRecord[],
  incoming: ChatMessageRecord[],
): ChatMessageRecord[] {
  const byId = new Map<string, ChatMessageRecord>();
  for (const msg of existing) {
    byId.set(msg.id, msg);
  }
  for (const msg of incoming) {
    byId.set(msg.id, msg);
  }
  return Array.from(byId.values()).sort((a, b) => {
    const cmp = a.createdAt.localeCompare(b.createdAt);
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });
}

export function ChatPage({
  workspaceIdOverride = null,
  workspaceTitleOverride = null,
  standalone = false,
  projectBoardGateway,
  headerExtraActions,
}: ChatPageProps = {}) {
  const queryClient = useQueryClient();
  const activeProject = useOptionalActiveProject();
  const connection = useOptionalWorkspaceConnection();
  const realtime = useOptionalRealtimeHub();

  const workspace = useMemo(() => {
    if (workspaceIdOverride) {
      const matched = activeProject?.workspaces.find(
        (item) => item.id === workspaceIdOverride,
      );
      if (matched) {
        return matched;
      }
      return {
        id: workspaceIdOverride,
        title: workspaceTitleOverride ?? workspaceIdOverride,
        project: null,
        docsRepository: null,
      };
    }
    return activeProject?.activeWorkspace ?? null;
  }, [activeProject, workspaceIdOverride, workspaceTitleOverride]);

  const workspaceId = workspace?.id ?? null;
  const isAuthenticated = connection?.account.status === "authenticated";
  const currentUserId =
    connection?.account.status === "authenticated"
      ? connection.account.user.id
      : null;
  const currentUserLogin =
    connection?.account.status === "authenticated"
      ? connection.account.user.login
      : null;

  const isRealtimeReady =
    Boolean(realtime) &&
    isAuthenticated &&
    Boolean(workspaceId) &&
    realtime?.status.state === "connected";

  const [draft, setDraft] = useState("");
  const [cursorIndex, setCursorIndex] = useState(0);
  const [mentionHighlightIdx, setMentionHighlightIdx] = useState(0);
  const [dismissedMentionAt, setDismissedMentionAt] = useState<number | null>(
    null,
  );
  const [sendError, setSendError] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderExhausted, setOlderExhausted] = useState(false);
  const [membersOpen, setMembersOpen] = useState(!standalone);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingBody, setEditingBody] = useState("");
  const [pendingImages, setPendingImages] = useState<
    Array<CompressedWebpImage & { localId: string }>
  >([]);
  const [compressingImages, setCompressingImages] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const listBottomRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lightboxCloseRef = useRef<HTMLButtonElement | null>(null);
  const lastFocusedBeforeLightboxRef = useRef<HTMLElement | null>(null);
  const lastTypingSentAtRef = useRef<number>(0);
  const typingStopTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!realtime || !workspaceId) {
      return;
    }
    realtime.setActiveChatWorkspaceId(workspaceId);
    setOlderExhausted(false);
    setEditingId(null);
    setPendingImages([]);
    setLightboxUrl(null);
    return () => {
      realtime.setActiveChatWorkspaceId(null);
      if (typingStopTimerRef.current !== null) {
        window.clearTimeout(typingStopTimerRef.current);
        typingStopTimerRef.current = null;
      }
    };
  }, [realtime, workspaceId]);

  // 로컬 디스크 캐시를 즉시(0ms) 불러와 React Query 캐시에 선반영
  useEffect(() => {
    if (!realtime || !workspaceId) {
      return;
    }
    let active = true;
    void realtime.gateway
      .listCachedChatMessages(workspaceId)
      .then((cached) => {
        if (!active || cached.length === 0) {
          return;
        }
        queryClient.setQueryData<ChatHistoryPage | undefined>(
          realtimeKeys.chat(workspaceId),
          (current) => {
            if (!current || current.messages.length === 0) {
              return {
                messages: cached,
                nextBefore:
                  cached.length >= 100
                    ? `${cached[0].createdAt}|${cached[0].id}`
                    : null,
              };
            }
            const merged = mergeChatMessages(current.messages, cached);
            return {
              ...current,
              messages: merged,
            };
          },
        );
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [queryClient, realtime, workspaceId]);

  const chatQuery = useQuery<ChatHistoryPage>({
    queryKey: realtimeKeys.chat(workspaceId ?? "none"),
    queryFn: async () => {
      if (!realtime || !workspaceId) {
        return { messages: [], nextBefore: null };
      }
      const sync = await realtime.gateway.syncChatMessages(workspaceId);
      const msgs = sync.messages;
      return {
        messages: msgs,
        nextBefore:
          msgs.length >= 100 && !olderExhausted
            ? `${msgs[0].createdAt}|${msgs[0].id}`
            : null,
      };
    },
    enabled: Boolean(realtime && workspaceId && isAuthenticated),
    staleTime: 10_000,
    retry: 1,
  });

  const participantsQuery = useQuery({
    queryKey: ["realtime", "participants", workspaceId ?? "none"],
    queryFn: () => realtime!.gateway.listChatParticipants(workspaceId!),
    enabled: Boolean(isRealtimeReady && workspaceId),
    staleTime: 60_000,
    retry: 1,
  });

  const teamAssigneesQuery = useQuery({
    queryKey: ["realtime", "team-members", workspaceId ?? "none"],
    queryFn: () => projectBoardGateway!.getWorkspaceTeamAssignees!(),
    enabled: Boolean(
      isAuthenticated &&
        workspaceId &&
        projectBoardGateway?.getWorkspaceTeamAssignees,
    ),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const messages = useMemo(
    () => chatQuery.data?.messages ?? [],
    [chatQuery.data?.messages],
  );
  const nextBefore = !olderExhausted ? (chatQuery.data?.nextBefore ?? null) : null;
  const lastMessageId = messages.at(-1)?.id;
  const lastMessageAt = messages.at(-1)?.createdAt;

  // 통합 팀 멤버 리스트 (DO 온라인 + D1 채팅 참여자 + GitHub 팀 멤버)
  const mergedMembers = useMemo<MergedMemberItem[]>(() => {
    const map = new Map<string, MergedMemberItem>();
    const onlineLogins = new Set(
      (realtime?.onlineUsers ?? []).map((u) => u.login.toLowerCase()),
    );

    const ensureEntry = (
      login: string,
      patch: Partial<MergedMemberItem>,
    ) => {
      const key = login.trim().toLowerCase();
      if (!key) return;
      const prev = map.get(key);
      map.set(key, {
        login: prev?.login ?? login.trim(),
        userId: patch.userId ?? prev?.userId,
        avatarUrl: patch.avatarUrl || prev?.avatarUrl || "",
        online: patch.online ?? prev?.online ?? onlineLogins.has(key),
        roleLabel: patch.roleLabel ?? prev?.roleLabel,
      });
    };

    for (const user of realtime?.onlineUsers ?? []) {
      ensureEntry(user.login, {
        userId: user.userId,
        avatarUrl: user.avatarUrl,
        online: true,
      });
    }
    for (const participant of participantsQuery.data ?? []) {
      ensureEntry(participant.login, {
        userId: participant.userId,
        avatarUrl: participant.avatarUrl,
      });
    }
    const snapshot = teamAssigneesQuery.data;
    if (snapshot) {
      const roleLabels = new Map<string, string>();
      for (const login of snapshot.assignees.planning) {
        roleLabels.set(login.toLowerCase(), "기획");
      }
      for (const login of snapshot.assignees.design) {
        roleLabels.set(login.toLowerCase(), "디자인");
      }
      for (const login of snapshot.assignees.frontend) {
        roleLabels.set(login.toLowerCase(), "프론트엔드");
      }
      for (const login of snapshot.assignees.backend) {
        roleLabels.set(login.toLowerCase(), "백엔드");
      }
      for (const member of snapshot.members) {
        ensureEntry(member.login, {
          avatarUrl: member.avatarUrl ?? "",
          roleLabel: roleLabels.get(member.login.toLowerCase()),
        });
      }
    }

    return Array.from(map.values()).sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.login.localeCompare(b.login);
    });
  }, [
    participantsQuery.data,
    realtime?.onlineUsers,
    teamAssigneesQuery.data,
  ]);

  const onlineMemberList = useMemo(
    () => mergedMembers.filter((m) => m.online),
    [mergedMembers],
  );
  const offlineMemberList = useMemo(
    () => mergedMembers.filter((m) => !m.online),
    [mergedMembers],
  );

  // @멘션 자동완성 매치
  const activeMention = useMemo(() => {
    const match = getMentionQueryAtCursor(draft, cursorIndex);
    if (!match || match.startIndex === dismissedMentionAt) {
      return null;
    }
    return match;
  }, [cursorIndex, dismissedMentionAt, draft]);

  const mentionCandidates = useMemo(() => {
    if (!activeMention) return [];
    const query = activeMention.query.toLowerCase();
    const candidates = mergedMembers.filter((member) => {
      if (
        currentUserLogin &&
        member.login.toLowerCase() === currentUserLogin.toLowerCase()
      ) {
        return false;
      }
      return !query || member.login.toLowerCase().includes(query);
    });
    return candidates.slice(0, 8);
  }, [activeMention, currentUserLogin, mergedMembers]);

  useEffect(() => {
    setMentionHighlightIdx(0);
  }, [activeMention?.query, activeMention?.startIndex]);

  // 마지막 메시지 자동 읽음 처리
  useEffect(() => {
    if (!isRealtimeReady || !realtime || !workspaceId || !lastMessageId) {
      return;
    }
    void realtime
      .markWorkspaceChatRead(workspaceId, lastMessageId, lastMessageAt)
      .catch(() => undefined);
  }, [isRealtimeReady, lastMessageAt, lastMessageId, realtime, workspaceId]);

  useEffect(() => {
    if (!loadingOlder) {
      listBottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [lastMessageId, loadingOlder]);

  const sendMutation = useMutation({
    mutationFn: async ({
      body,
      images,
    }: {
      body: string;
      images: Array<CompressedWebpImage & { localId: string }>;
    }) => {
      if (!realtime || !workspaceId) {
        throw new Error("활성 워크스페이스를 찾을 수 없습니다.");
      }
      const uploadedAttachments: ChatAttachmentRecord[] = [];
      for (const img of images) {
        const record = await realtime.gateway.uploadChatImage(
          workspaceId,
          img.bytesBase64,
          img.width,
          img.height,
        );
        uploadedAttachments.push(record);
      }
      return realtime.gateway.sendChatMessage(
        workspaceId,
        body,
        uploadedAttachments,
      );
    },
    onSuccess: (created) => {
      setDraft("");
      setPendingImages([]);
      setCursorIndex(0);
      setDismissedMentionAt(null);
      setSendError(null);
      if (workspaceId && realtime) {
        void realtime.gateway
          .sendTypingIndicator(workspaceId, false)
          .catch(() => undefined);
      }
      if (!workspaceId) return;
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
            messages: mergeChatMessages(current.messages, [created]),
          };
        },
      );
    },
    onError: (error) => {
      setSendError(
        error instanceof Error ? error.message : "메시지 전송에 실패했습니다.",
      );
    },
  });

  const editMutation = useMutation({
    mutationFn: async ({
      messageId,
      body,
    }: {
      messageId: string;
      body: string;
    }) => {
      if (!realtime || !workspaceId) {
        throw new Error("활성 워크스페이스를 찾을 수 없습니다.");
      }
      return realtime.gateway.editChatMessage(workspaceId, messageId, body);
    },
    onSuccess: (updated) => {
      setEditingId(null);
      setEditingBody("");
      if (!workspaceId) return;
      queryClient.setQueryData<ChatHistoryPage | undefined>(
        realtimeKeys.chat(workspaceId),
        (current) => {
          if (!current) return current;
          return {
            ...current,
            messages: current.messages.map((item) =>
              item.id === updated.id ? updated : item,
            ),
          };
        },
      );
    },
    onError: (error) => {
      setSendError(
        error instanceof Error ? error.message : "메시지 수정에 실패했습니다.",
      );
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (messageId: string) => {
      if (!realtime || !workspaceId) {
        throw new Error("활성 워크스페이스를 찾을 수 없습니다.");
      }
      return realtime.gateway.deleteChatMessage(workspaceId, messageId);
    },
    onSuccess: (deleted) => {
      if (editingId === deleted.id) {
        setEditingId(null);
        setEditingBody("");
      }
      if (!workspaceId) return;
      queryClient.setQueryData<ChatHistoryPage | undefined>(
        realtimeKeys.chat(workspaceId),
        (current) => {
          if (!current) return current;
          return {
            ...current,
            messages: current.messages.map((item) =>
              item.id === deleted.id
                ? {
                    ...item,
                    body: "삭제된 메시지입니다.",
                    deletedAt: deleted.deletedAt,
                    mentions: [],
                    attachments: [],
                  }
                : item,
            ),
          };
        },
      );
    },
    onError: (error) => {
      setSendError(
        error instanceof Error ? error.message : "메시지 삭제에 실패했습니다.",
      );
    },
  });

  async function handleLoadOlder() {
    if (!realtime || !workspaceId || !nextBefore || loadingOlder) {
      return;
    }
    const container = scrollContainerRef.current;
    const prevScrollHeight = container?.scrollHeight ?? 0;
    const prevScrollTop = container?.scrollTop ?? 0;

    setLoadingOlder(true);
    try {
      const older = await realtime.gateway.listChatMessages(
        workspaceId,
        nextBefore,
        50,
      );
      if (!older.nextBefore || older.messages.length === 0) {
        setOlderExhausted(true);
      }
      queryClient.setQueryData<ChatHistoryPage | undefined>(
        realtimeKeys.chat(workspaceId),
        (current) => {
          const merged = mergeChatMessages(
            current?.messages ?? [],
            older.messages,
          );
          return {
            messages: merged,
            nextBefore: older.nextBefore,
          };
        },
      );
      requestAnimationFrame(() => {
        if (container) {
          const nextHeight = container.scrollHeight;
          container.scrollTop = nextHeight - prevScrollHeight + prevScrollTop;
        }
      });
    } finally {
      setLoadingOlder(false);
    }
  }

  function emitTypingThrottled(nextValue: string) {
    if (!realtime || !workspaceId || !isRealtimeReady) {
      return;
    }
    if (!nextValue.trim()) {
      if (typingStopTimerRef.current !== null) {
        window.clearTimeout(typingStopTimerRef.current);
        typingStopTimerRef.current = null;
      }
      void realtime.gateway
        .sendTypingIndicator(workspaceId, false)
        .catch(() => undefined);
      return;
    }
    const now = Date.now();
    if (now - lastTypingSentAtRef.current >= 2_500) {
      lastTypingSentAtRef.current = now;
      void realtime.gateway
        .sendTypingIndicator(workspaceId, true)
        .catch(() => undefined);
    }
    if (typingStopTimerRef.current !== null) {
      window.clearTimeout(typingStopTimerRef.current);
    }
    typingStopTimerRef.current = window.setTimeout(() => {
      typingStopTimerRef.current = null;
      void realtime.gateway
        .sendTypingIndicator(workspaceId, false)
        .catch(() => undefined);
    }, 3_000);
  }

  function handleDraftChange(nextValue: string, nextCursor: number) {
    setDraft(nextValue);
    setCursorIndex(nextCursor);
    setDismissedMentionAt(null);
    emitTypingThrottled(nextValue);
  }

  function applyMentionSelection(login: string) {
    if (!activeMention) return;
    const { nextValue, nextCursorIndex } = insertMention(
      draft,
      activeMention,
      login,
    );
    setDraft(nextValue);
    setCursorIndex(nextCursorIndex);
    setDismissedMentionAt(null);
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursorIndex, nextCursorIndex);
      }
    });
  }

  function insertMentionFromMemberClick(login: string) {
    if (!isRealtimeReady) return;
    const prefix =
      draft && !draft.endsWith(" ") && !draft.endsWith("\n") ? " " : "";
    const appended = `${draft}${prefix}@${login} `;
    setDraft(appended);
    setCursorIndex(appended.length);
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(appended.length, appended.length);
      }
    });
  }

  async function handleAttachFiles(fileList: FileList | File[]) {
    const allFiles = Array.from(fileList);
    const hasSvg = allFiles.some(
      (file) =>
        file.type.trim().toLowerCase() === "image/svg+xml" ||
        /\.svg$/i.test(file.name),
    );
    const incoming = allFiles.filter((file) => {
      const mime = file.type.trim().toLowerCase();
      if (mime === "image/svg+xml" || /\.svg$/i.test(file.name)) {
        return false;
      }
      return (
        mime === "image/png" ||
        mime === "image/jpeg" ||
        mime === "image/webp" ||
        mime === "image/gif" ||
        /\.(png|jpe?g|webp|gif)$/i.test(file.name)
      );
    });
    if (incoming.length === 0) {
      if (hasSvg) {
        setSendError(
          "보안상 SVG 이미지는 전송할 수 없습니다. PNG/JPG/WebP/GIF 이미지를 사용해 주세요.",
        );
      }
      return;
    }
    const availableSlots = Math.max(0, 4 - pendingImages.length);
    if (availableSlots === 0) {
      setSendError("이미지는 한 번에 최대 4장까지 첨부할 수 있습니다.");
      return;
    }
    if (hasSvg) {
      setSendError(
        "보안상 SVG 이미지는 제외되었습니다. PNG/JPG/WebP/GIF 이미지만 첨부할 수 있습니다.",
      );
    } else if (incoming.length > availableSlots) {
      setSendError("이미지는 한 번에 최대 4장까지 첨부할 수 있습니다.");
    } else {
      setSendError(null);
    }

    setCompressingImages(true);
    try {
      const nextItems: Array<CompressedWebpImage & { localId: string }> = [];
      for (const file of incoming.slice(0, availableSlots)) {
        const compressed = await compressImageToWebp(file, 0.9);
        nextItems.push({
          ...compressed,
          localId: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        });
      }
      setPendingImages((prev) => [...prev, ...nextItems].slice(0, 4));
    } catch (error) {
      setSendError(
        error instanceof Error
          ? error.message
          : "이미지를 WebP로 압축하지 못했습니다.",
      );
    } finally {
      setCompressingImages(false);
    }
  }

  useEffect(() => {
    if (!lightboxUrl) {
      return;
    }
    const previousFocus = document.activeElement;
    if (previousFocus instanceof HTMLElement) {
      lastFocusedBeforeLightboxRef.current = previousFocus;
    }
    requestAnimationFrame(() => {
      lightboxCloseRef.current?.focus();
    });

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeLightbox();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [lightboxUrl]);

  function openLightbox(url: string) {
    setLightboxUrl(url);
  }

  function closeLightbox() {
    setLightboxUrl(null);
    const restoreTarget = lastFocusedBeforeLightboxRef.current;
    lastFocusedBeforeLightboxRef.current = null;
    if (restoreTarget && restoreTarget.isConnected) {
      requestAnimationFrame(() => {
        restoreTarget.focus();
      });
    }
  }

  function submitDraft() {
    const trimmed = draft.trim();
    if (
      (!trimmed && pendingImages.length === 0) ||
      !isRealtimeReady ||
      sendMutation.isPending ||
      compressingImages
    ) {
      return;
    }
    sendMutation.mutate({ body: trimmed, images: pendingImages });
  }

  const workspaceDisplayTitle = workspaceTitleOverride
    ? workspaceTitleOverride
    : workspace
      ? resolveWorkspaceDisplayTitle(workspace, realtime?.sharedWorkspaces)
      : null;

  const activeTypers = useMemo(() => {
    if (!workspaceId || !realtime) return [];
    return (realtime.typingUsersByWorkspace[workspaceId] ?? []).filter(
      (login) =>
        !currentUserLogin ||
        login.toLowerCase() !== currentUserLogin.toLowerCase(),
    );
  }, [currentUserLogin, realtime, workspaceId]);

  const showOfflineReadonlyNotice =
    Boolean(realtime && isAuthenticated && workspace) &&
    realtime?.status.state !== "connected" &&
    messages.length > 0;

  return (
    <section
      className={
        standalone
          ? "flex h-screen min-h-0 flex-col bg-[var(--color-surface)] px-[var(--space-4)] pt-[var(--space-3)] pb-[var(--space-4)]"
          : "flex h-full min-h-0 flex-col bg-[var(--color-surface)] px-[var(--page-padding-inline)] pt-[var(--page-block-start)] pb-[var(--space-6)]"
      }
      aria-labelledby="team-chat-title"
    >
      <PageHeader
        titleId="team-chat-title"
        title={
          workspaceDisplayTitle ? `${workspaceDisplayTitle} 팀 채팅` : "팀 채팅"
        }
        actions={
          <div className="flex flex-wrap items-center gap-[var(--space-2)]">
            {headerExtraActions}
            {workspace && realtime && realtime.status.state !== "unconfigured" ? (
              <Button
                type="button"
                variant="ghost"
                aria-expanded={membersOpen}
                onClick={() => setMembersOpen((prev) => !prev)}
              >
                <Users aria-hidden="true" strokeWidth={1.75} />
                {`팀 멤버 (${onlineMemberList.length}/${mergedMembers.length})`}
              </Button>
            ) : null}
            {!standalone &&
            workspace &&
            realtime &&
            realtime.status.state !== "unconfigured" ? (
              <Button
                type="button"
                variant="secondary"
                onClick={() =>
                  void realtime.gateway
                    .openChatWindow(
                      workspace.id,
                      workspaceDisplayTitle ?? undefined,
                    )
                    .catch((err) => {
                      setSendError(
                        err instanceof Error
                          ? err.message
                          : "새 채팅 창을 열지 못했습니다.",
                      );
                    })
                }
              >
                <ExternalLink aria-hidden="true" strokeWidth={1.75} />
                새 창으로 열기
              </Button>
            ) : null}
            {realtime ? (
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
            ) : null}
          </div>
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
      ) : realtime.status.state !== "connected" && messages.length === 0 ? (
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
        <div className="mt-[var(--space-4)] flex min-h-0 flex-1 gap-[var(--space-4)]">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-canvas)]">
            {showOfflineReadonlyNotice ? (
              <div className="flex items-center justify-between gap-[var(--space-2)] border-b border-[var(--color-border)] bg-[var(--color-surface)] px-[var(--space-3)] py-[var(--space-2)] text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
                <span>실시간 연결이 끊겨 로컬 캐시 메시지를 표시하고 있습니다.</span>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => void realtime.reconnect()}
                >
                  다시 연결
                </Button>
              </div>
            ) : null}

            <div
              ref={scrollContainerRef}
              role="log"
              aria-live="polite"
              aria-label="팀 채팅 메시지 목록"
              className="flex-1 overflow-y-auto p-[var(--space-4)]"
            >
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

              {chatQuery.isLoading && messages.length === 0 ? (
                <p role="status" className="text-[var(--color-text-muted)]">
                  대화 내역을 불러오는 중…
                </p>
              ) : chatQuery.isError && messages.length === 0 ? (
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
                    const isDeleted = Boolean(msg.deletedAt);
                    const isEditing = editingId === msg.id;

                    return (
                      <li
                        key={msg.id}
                        className="group rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface)] p-[var(--space-3)]"
                      >
                        <div className="flex items-center justify-between gap-[var(--space-2)]">
                          <div className="flex items-center gap-[var(--space-2)]">
                            <strong className="text-[length:var(--font-meta-size)] font-[number:var(--font-weight-control)] text-[var(--color-text-strong)]">
                              {`@${msg.authorLogin}${isMine ? " (나)" : ""}`}
                            </strong>
                          </div>
                          <div className="flex items-center gap-[var(--space-2)]">
                            {isMine && !isDeleted && !isEditing && isRealtimeReady ? (
                              <div className="flex items-center gap-[var(--space-1)]">
                                <IconButton
                                  type="button"
                                  label="메시지 수정"
                                  onClick={() => {
                                    setEditingId(msg.id);
                                    setEditingBody(msg.body);
                                  }}
                                >
                                  <Pencil
                                    aria-hidden="true"
                                    className="size-3.5"
                                    strokeWidth={1.75}
                                  />
                                </IconButton>
                                <IconButton
                                  type="button"
                                  label="메시지 삭제"
                                  disabled={deleteMutation.isPending}
                                  onClick={() => deleteMutation.mutate(msg.id)}
                                >
                                  <Trash2
                                    aria-hidden="true"
                                    className="size-3.5"
                                    strokeWidth={1.75}
                                  />
                                </IconButton>
                              </div>
                            ) : null}
                            <span className="text-[length:var(--font-meta-size)] text-[var(--color-text-muted)] tabular-nums">
                              {formatMessageTime(msg.createdAt)}
                              {msg.editedAt && !isDeleted ? " · (수정됨)" : ""}
                            </span>
                          </div>
                        </div>

                        {isDeleted ? (
                          <p className="m-0 mt-[var(--space-1)] italic text-[var(--color-text-muted)]">
                            삭제된 메시지입니다.
                          </p>
                        ) : isEditing ? (
                          <div className="mt-[var(--space-2)] grid gap-[var(--space-2)]">
                            <input
                              type="text"
                              aria-label="메시지 수정 입력"
                              value={editingBody}
                              maxLength={2000}
                              onChange={(e) => setEditingBody(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Escape") {
                                  setEditingId(null);
                                  setEditingBody("");
                                } else if (
                                  e.key === "Enter" &&
                                  !e.nativeEvent.isComposing &&
                                  editingBody.trim()
                                ) {
                                  e.preventDefault();
                                  editMutation.mutate({
                                    messageId: msg.id,
                                    body: editingBody.trim(),
                                  });
                                }
                              }}
                              className="rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-canvas)] px-[var(--space-2)] py-[var(--space-1)] text-[var(--color-text-default)]"
                            />
                            <div className="flex items-center gap-[var(--space-2)]">
                              <Button
                                type="button"
                                variant="primary"
                                disabled={
                                  !editingBody.trim() || editMutation.isPending
                                }
                                loading={editMutation.isPending}
                                onClick={() =>
                                  editMutation.mutate({
                                    messageId: msg.id,
                                    body: editingBody.trim(),
                                  })
                                }
                              >
                                <Check aria-hidden="true" strokeWidth={1.75} />
                                저장
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                onClick={() => {
                                  setEditingId(null);
                                  setEditingBody("");
                                }}
                              >
                                <X aria-hidden="true" strokeWidth={1.75} />
                                취소
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <>
                            {msg.body ? (
                              <p className="m-0 mt-[var(--space-1)] whitespace-pre-wrap break-words text-[var(--color-text-default)]">
                                {tokenizeMentions(msg.body).map(
                                  (segment, idx) =>
                                    segment.type === "mention" ? (
                                      <span
                                        key={`${msg.id}-seg-${idx}`}
                                        className="rounded-[var(--radius-sm)] bg-sky-50 px-1 py-0.5 font-medium text-sky-600 dark:bg-sky-950/60 dark:text-sky-300"
                                      >
                                        {segment.text}
                                      </span>
                                    ) : (
                                      <span key={`${msg.id}-seg-${idx}`}>
                                        {segment.text}
                                      </span>
                                    ),
                                )}
                              </p>
                            ) : null}
                            {msg.attachments && msg.attachments.length > 0 && workspaceId && realtime ? (
                              <div className="mt-[var(--space-2)] flex flex-wrap gap-[var(--space-2)]">
                                {msg.attachments.map((attachment) => (
                                  <ChatAttachmentImage
                                    key={attachment.id}
                                    workspaceId={workspaceId}
                                    attachment={attachment}
                                    gateway={realtime.gateway}
                                    onPreview={openLightbox}
                                  />
                                ))}
                              </div>
                            ) : null}
                          </>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              <div ref={listBottomRef} />
            </div>

            {activeTypers.length > 0 ? (
              <div
                aria-live="polite"
                className="border-t border-[var(--color-border)] bg-[var(--color-surface)] px-[var(--space-3)] py-[var(--space-1)] text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]"
              >
                {`${activeTypers.join(", ")}님이 입력 중...`}
              </div>
            ) : null}

            <form
              onSubmit={(event) => {
                event.preventDefault();
                submitDraft();
              }}
              onDragOver={(event) => {
                if (event.dataTransfer.types.includes("Files")) {
                  event.preventDefault();
                }
              }}
              onDrop={(event) => {
                if (event.dataTransfer.files.length > 0 && isRealtimeReady) {
                  event.preventDefault();
                  void handleAttachFiles(event.dataTransfer.files);
                }
              }}
              className="relative grid gap-[var(--space-2)] border-t border-[var(--color-border)] bg-[var(--color-surface)] p-[var(--space-3)]"
            >
              {activeMention && mentionCandidates.length > 0 ? (
                <div
                  role="listbox"
                  aria-label="멘션 자동완성"
                  className="absolute right-[var(--space-3)] bottom-full left-[var(--space-3)] z-20 mb-[var(--space-1)] max-h-56 overflow-y-auto rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface)] p-[var(--space-1)] shadow-md"
                >
                  {mentionCandidates.map((member, index) => {
                    const selected = index === mentionHighlightIdx;
                    return (
                      <Button
                        key={member.login}
                        type="button"
                        variant="ghost"
                        role="option"
                        aria-selected={selected}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applyMentionSelection(member.login);
                        }}
                        className={`h-auto w-full justify-between px-[var(--space-2)] py-[var(--space-1)] text-left text-[length:var(--font-meta-size)] ${
                          selected
                            ? "bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300"
                            : "text-[var(--color-text-default)] hover:bg-[var(--color-canvas)]"
                        }`}
                      >
                        <span className="flex items-center gap-[var(--space-2)]">
                          <span
                            className={`inline-block size-2 rounded-full ${
                              member.online ? "bg-emerald-500" : "bg-neutral-400"
                            }`}
                          />
                          <span className="font-medium">{`@${member.login}`}</span>
                        </span>
                        {member.roleLabel ? (
                          <span className="text-[var(--color-text-muted)]">
                            {member.roleLabel}
                          </span>
                        ) : null}
                      </Button>
                    );
                  })}
                </div>
              ) : null}

              {sendError ? (
                <p
                  role="alert"
                  className="m-0 text-[length:var(--font-meta-size)] text-[var(--color-error)]"
                >
                  {sendError}
                </p>
              ) : null}

              {pendingImages.length > 0 ? (
                <div className="flex flex-wrap gap-[var(--space-2)]">
                  {pendingImages.map((img) => (
                    <div
                      key={img.localId}
                      className="relative flex items-center gap-[var(--space-2)] rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-canvas)] p-[var(--space-1)]"
                    >
                      <img
                        src={img.previewUrl}
                        alt="첨부 미리보기"
                        className="h-14 w-14 rounded-[var(--radius-sm)] object-cover"
                      />
                      <span className="text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
                        {`${Math.max(1, Math.round(img.sizeBytes / 1024))}KB · WebP`}
                      </span>
                      <IconButton
                        type="button"
                        label="첨부 이미지 제거"
                        onClick={() =>
                          setPendingImages((prev) =>
                            prev.filter((item) => item.localId !== img.localId),
                          )
                        }
                      >
                        <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                      </IconButton>
                    </div>
                  ))}
                </div>
              ) : null}

              <div className="flex items-end gap-[var(--space-2)]">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  multiple
                  aria-label="이미지 파일 선택"
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files && e.target.files.length > 0) {
                      void handleAttachFiles(e.target.files);
                      e.target.value = "";
                    }
                  }}
                />
                <IconButton
                  type="button"
                  label="이미지 첨부"
                  disabled={!isRealtimeReady || compressingImages || sendMutation.isPending}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <ImagePlus aria-hidden="true" strokeWidth={1.75} />
                </IconButton>
                <textarea
                  ref={composerRef}
                  aria-label="팀 채팅 메시지 입력"
                  rows={2}
                  maxLength={2000}
                  placeholder={
                    isRealtimeReady
                      ? "작업 공유나 메모를 입력하세요… (@로 팀원 멘션, 이미지 붙여넣기 가능)"
                      : "실시간 연결 후 메시지를 보낼 수 있습니다…"
                  }
                  value={draft}
                  onChange={(e) =>
                    handleDraftChange(
                      e.target.value,
                      e.target.selectionStart ?? e.target.value.length,
                    )
                  }
                  onPaste={(e) => {
                    if (e.clipboardData.files.length > 0 && isRealtimeReady) {
                      const hasImages = Array.from(e.clipboardData.files).some(
                        (f) => f.type.startsWith("image/"),
                      );
                      if (hasImages) {
                        e.preventDefault();
                        void handleAttachFiles(e.clipboardData.files);
                      }
                    }
                  }}
                  onClick={(e) => {
                    const target = e.currentTarget;
                    setCursorIndex(target.selectionStart ?? target.value.length);
                  }}
                  onKeyUp={(e) => {
                    const target = e.currentTarget;
                    setCursorIndex(target.selectionStart ?? target.value.length);
                  }}
                  onKeyDown={(e) => {
                    if (activeMention && mentionCandidates.length > 0) {
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        setMentionHighlightIdx((prev) =>
                          (prev + 1) % mentionCandidates.length,
                        );
                        return;
                      }
                      if (e.key === "ArrowUp") {
                        e.preventDefault();
                        setMentionHighlightIdx((prev) =>
                          prev - 1 < 0 ? mentionCandidates.length - 1 : prev - 1,
                        );
                        return;
                      }
                      if (
                        (e.key === "Enter" || e.key === "Tab") &&
                        !e.shiftKey &&
                        !e.nativeEvent.isComposing
                      ) {
                        e.preventDefault();
                        const chosen =
                          mentionCandidates[mentionHighlightIdx] ??
                          mentionCandidates[0];
                        if (chosen) {
                          applyMentionSelection(chosen.login);
                        }
                        return;
                      }
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setDismissedMentionAt(activeMention.startIndex);
                        return;
                      }
                    }

                    if (
                      e.key === "Enter" &&
                      !e.shiftKey &&
                      !e.nativeEvent.isComposing
                    ) {
                      e.preventDefault();
                      submitDraft();
                    }
                  }}
                  disabled={!isRealtimeReady || sendMutation.isPending}
                  className="min-h-[44px] flex-1 resize-y rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-canvas)] px-[var(--space-3)] py-[var(--space-2)] text-[var(--color-text-default)] focus-visible:outline-[length:var(--focus-ring-width)] focus-visible:outline-solid focus-visible:outline-[var(--color-primary)]"
                />
                <Button
                  type="submit"
                  variant="primary"
                  disabled={
                    !isRealtimeReady ||
                    (!draft.trim() && pendingImages.length === 0) ||
                    compressingImages ||
                    sendMutation.isPending
                  }
                  loading={sendMutation.isPending}
                >
                  <Send aria-hidden="true" strokeWidth={1.75} />
                  전송
                </Button>
              </div>
            </form>
          </div>

          {membersOpen ? (
            <aside
              aria-label="팀 멤버 접속 현황"
              className="flex w-60 shrink-0 flex-col gap-[var(--space-3)] overflow-y-auto rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-canvas)] p-[var(--space-3)]"
            >
              <div className="flex items-center justify-between border-b border-[var(--color-border)] pb-[var(--space-2)]">
                <h2 className="m-0 text-[length:var(--font-meta-size)] font-[number:var(--font-weight-control)] text-[var(--color-text-strong)]">
                  팀 멤버 · 접속 현황
                </h2>
              </div>

              <div>
                <h3 className="m-0 mb-[var(--space-1)] text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
                  {`온라인 (${onlineMemberList.length})`}
                </h3>
                {onlineMemberList.length === 0 ? (
                  <p className="m-0 text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
                    접속 중인 팀원이 없습니다
                  </p>
                ) : (
                  <ul className="m-0 grid list-none gap-[var(--space-1)] p-0">
                    {onlineMemberList.map((member) => (
                      <li key={member.login}>
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() =>
                            insertMentionFromMemberClick(member.login)
                          }
                          className="h-auto w-full justify-between px-[var(--space-2)] py-[var(--space-1)] text-left text-[length:var(--font-meta-size)] text-[var(--color-text-strong)] hover:bg-[var(--color-surface)]"
                        >
                          <span className="flex items-center gap-[var(--space-2)] truncate">
                            <span className="inline-block size-2 shrink-0 rounded-full bg-emerald-500" />
                            <span className="truncate">{`@${member.login}`}</span>
                          </span>
                          {member.roleLabel ? (
                            <span className="text-[var(--color-text-muted)]">
                              {member.roleLabel}
                            </span>
                          ) : null}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div>
                <h3 className="m-0 mb-[var(--space-1)] text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
                  {`오프라인 (${offlineMemberList.length})`}
                </h3>
                {offlineMemberList.length === 0 ? (
                  <p className="m-0 text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
                    모든 팀원이 온라인입니다
                  </p>
                ) : (
                  <ul className="m-0 grid list-none gap-[var(--space-1)] p-0">
                    {offlineMemberList.map((member) => (
                      <li key={member.login}>
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() =>
                            insertMentionFromMemberClick(member.login)
                          }
                          className="h-auto w-full justify-between px-[var(--space-2)] py-[var(--space-1)] text-left text-[length:var(--font-meta-size)] text-[var(--color-text-muted)] hover:bg-[var(--color-surface)]"
                        >
                          <span className="flex items-center gap-[var(--space-2)] truncate">
                            <span className="inline-block size-2 shrink-0 rounded-full bg-neutral-400" />
                            <span className="truncate">{`@${member.login}`}</span>
                          </span>
                          {member.roleLabel ? (
                            <span>{member.roleLabel}</span>
                          ) : null}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </aside>
          ) : null}
        </div>
      )}

      {lightboxUrl ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="이미지 확대 보기"
          onClick={closeLightbox}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              closeLightbox();
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-[var(--space-6)]"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-h-[90vh] max-w-[90vw]"
          >
            <img
              src={lightboxUrl}
              alt="확대된 채팅 이미지"
              className="max-h-[85vh] max-w-[85vw] rounded-[var(--radius-lg)] object-contain shadow-2xl"
            />
            <div className="mt-[var(--space-2)] flex justify-end">
              <Button
                ref={lightboxCloseRef}
                type="button"
                variant="secondary"
                onClick={closeLightbox}
              >
                <X aria-hidden="true" strokeWidth={1.75} />
                닫기
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function computeAttachmentPlaceholderStyle(attachment: ChatAttachmentRecord): {
  width: number;
  height: number;
} {
  if (!attachment.width || !attachment.height) {
    return { width: 160, height: 112 };
  }
  const scale = Math.min(
    320 / attachment.width,
    224 / attachment.height,
    1,
  );
  return {
    width: Math.max(80, Math.round(attachment.width * scale)),
    height: Math.max(56, Math.round(attachment.height * scale)),
  };
}

function ChatAttachmentImage({
  workspaceId,
  attachment,
  gateway,
  onPreview,
}: {
  workspaceId: string;
  attachment: ChatAttachmentRecord;
  gateway: RealtimeHubGateway;
  onPreview: (url: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [isVisible, setIsVisible] = useState(
    () => typeof IntersectionObserver === "undefined",
  );

  useEffect(() => {
    if (isVisible || typeof IntersectionObserver === "undefined") {
      return;
    }
    const target = containerRef.current;
    if (!target) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setIsVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "240px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [isVisible]);

  const imageQuery = useQuery({
    queryKey: ["realtime", "media", workspaceId, attachment.id],
    queryFn: () => gateway.getChatImageDataUrl(workspaceId, attachment.id),
    enabled: isVisible,
    staleTime: Infinity,
    retry: 1,
  });

  const placeholderStyle = computeAttachmentPlaceholderStyle(attachment);

  if (!isVisible || imageQuery.isLoading) {
    return (
      <div
        ref={containerRef}
        style={placeholderStyle}
        className="inline-flex items-center justify-center rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-canvas)] text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]"
      >
        이미지 불러오는 중…
      </div>
    );
  }

  if (imageQuery.isError || !imageQuery.data) {
    return (
      <div
        ref={containerRef}
        className="inline-flex h-16 items-center rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-canvas)] px-[var(--space-3)] text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]"
      >
        이미지를 불러오지 못했습니다.
      </div>
    );
  }

  return (
    <div ref={containerRef}>
      <Button
        type="button"
        variant="ghost"
        aria-label="채팅 첨부 이미지 확대 보기"
        onClick={() => onPreview(imageQuery.data)}
        className="h-auto overflow-hidden rounded-[var(--radius-md)] border border-[var(--color-border)] p-0"
      >
        <img
          src={imageQuery.data}
          alt="채팅 첨부 이미지"
          className="max-h-56 max-w-xs object-contain"
        />
      </Button>
    </div>
  );
}

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { Link, useNavigate, useOutletContext } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ChevronLeft,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  Maximize2,
  MoreHorizontal,
  Paperclip,
  Pencil,
  Send,
  Smile,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { PageHeader } from "@/components/patterns/PageHeader";
import { Button, IconButton } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tooltip } from "@/components/ui/tooltip";
import {
  StatusFeedback,
  StatusFeedbackDescription,
  StatusFeedbackTitle,
} from "@/components/ui/status-feedback";
import { useOptionalActiveProject } from "@/features/active-project/ActiveProjectProvider";
import type { ProjectBoardGateway } from "@/features/project-board/ProjectBoardGateway";
import {
  compressImageToWebp,
  ALLOWED_IMAGE_MIME_TYPES,
} from "@/features/realtime/imageCompression";
import {
  ChatEmojiPicker,
  ChatMessageReactions,
  FullEmojiPicker,
  QUICK_EMOJI_CHOICES,
} from "@/features/realtime/ChatEmoji";
import type {
  ChatAttachmentRecord,
  ChatHistoryPage,
  ChatMessageRecord,
  ChatReactionsByMessage,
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
import { copyChatImage } from "@/infrastructure/realtime/copyChatImage";
import { copyToClipboard } from "@/infrastructure/web/webRuntime";
import { usePwaRuntime } from "@/features/pwa/PwaRuntimeContext";
import { fileBytesBase64, loadWindowDraft, stageWindowDraft, waitForWindowDraft, WINDOW_DRAFT_HANDOFF_MS, withWindowDraftDeadline, type ChatDraftScope, type ChatWindowDraft, type DraftAttachment, type DraftOperation, type MentionRange } from "@/features/realtime/chatWindowDraft";
import { useNavigationGuard } from "@/features/navigation/NavigationGuard";

export interface ChatPageProps {
  workspaceIdOverride?: string | null;
  workspaceTitleOverride?: string | null;
  standalone?: boolean;
  draftTransferId?: string;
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

const MAX_CHAT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_CHAT_ATTACHMENTS = 10;

function moveMentionRanges(previous: string, next: string, ranges: MentionRange[]): MentionRange[] {
  let start = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start]) start++;
  let tail = 0;
  while (tail < previous.length - start && tail < next.length - start && previous[previous.length - tail - 1] === next[next.length - tail - 1]) tail++;
  const oldEnd = previous.length - tail;
  const shift = next.length - previous.length;
  return ranges.flatMap((mark) => {
    if (mark.end <= start) return [mark];
    if (mark.start >= oldEnd) return [{ start: mark.start + shift, end: mark.end + shift }];
    return [];
  });
}

function DraftMentionText({ text, ranges }: { text: string; ranges: MentionRange[] }) {
  let cursor = 0;
  return (
    <>
      {ranges.map(({ start, end }) => {
        const plain = text.slice(cursor, start);
        cursor = end;
        return <span key={start}>{plain}<span className="chat-composer__mention">{text.slice(start, end)}</span></span>;
      })}
      {text.slice(cursor)}
      {text.endsWith("\n") ? "\u200b" : null}
    </>
  );
}

function formatFileSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${Number(mb.toFixed(1))} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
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

const messageDateFormatter = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric",
  month: "long",
  day: "numeric",
});

function formatMessageDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : messageDateFormatter.format(date);
}

function ChatAvatar({ login, src }: { login: string; src: string }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  return (
    <span
      aria-hidden="true"
      className="chat-avatar grid shrink-0 place-items-center overflow-hidden rounded-full bg-[var(--color-primary-soft)] text-xs font-semibold text-[var(--color-primary-text)]"
    >
      {src && src !== failedUrl ? (
        <img
          alt=""
          src={src}
          className="size-full object-cover"
          onError={() => setFailedUrl(src)}
        />
      ) : (
        (Array.from(login.trim())[0]?.toLocaleUpperCase() ?? "?")
      )}
    </span>
  );
}

function ChatMemberGroup({
  label,
  members,
  presence,
  onMention,
}: {
  label: string;
  members: MergedMemberItem[];
  presence: "online" | "offline" | "unknown";
  onMention: (login: string) => void;
}) {
  return (
    <div role="group" aria-label={label}>
      <h2 className="m-0 mb-[var(--space-1)] text-[length:var(--font-meta-size)] font-[number:var(--font-weight-control)] text-[var(--color-text-muted)]">
        {label}
      </h2>
      <ul className="m-0 grid list-none gap-[var(--space-1)] p-0">
        {members.map((member) => (
          <li key={member.login} className="min-w-0">
            <Button
              type="button"
              variant="ghost"
              onClick={() => onMention(member.login)}
              title={`@${member.login}`}
              className="h-auto w-full min-w-0 justify-start gap-[var(--space-1)] px-[var(--space-1)] py-[var(--space-1)] text-left text-[length:var(--font-meta-size)] sm:gap-[var(--space-2)] sm:px-[var(--space-2)]"
            >
              <span className="relative shrink-0">
                <ChatAvatar login={member.login} src={member.avatarUrl} />
                <span
                  aria-hidden="true"
                  className={`absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-[var(--color-surface)] ${
                    presence === "online"
                      ? "bg-[var(--color-success)]"
                      : presence === "offline"
                        ? "bg-[var(--color-text-muted)]"
                        : "bg-[var(--color-surface)] ring-1 ring-[var(--color-border-strong)]"
                  }`}
                />
              </span>
              <span className="min-w-0 truncate">{`@${member.login}`}</span>
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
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

const MOBILE_CHAT_MEDIA_QUERY = "(max-width: 767px)";
const LONG_PRESS_DELAY_MS = 420;
const LONG_PRESS_MOVE_THRESHOLD_PX = 10;

function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(MOBILE_CHAT_MEDIA_QUERY).matches
      : false,
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mql = window.matchMedia(MOBILE_CHAT_MEDIA_QUERY);
    const update = () => setIsMobile(mql.matches);
    update();
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", update);
      return () => mql.removeEventListener("change", update);
    }
    mql.addListener?.(update);
    return () => mql.removeListener?.(update);
  }, []);

  return isMobile;
}

export function ChatPage({
  workspaceIdOverride = null,
  workspaceTitleOverride = null,
  standalone = false,
  draftTransferId,
  projectBoardGateway,
  headerExtraActions,
}: ChatPageProps = {}) {
  const { isWebPwa } = usePwaRuntime();
  const navigate = useNavigate();
  const { chatReturnTo } = useOutletContext<{ chatReturnTo?: string | null }>() ?? {};
  const navigationGuard = useNavigationGuard();
  const isMobileViewport = useIsMobileViewport();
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
  const [draftMentions, setDraftMentions] = useState<MentionRange[]>([]);
  const [composing, setComposing] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [mobileRosterOpen, setMobileRosterOpen] = useState(false);
  const [mobileActionMsgId, setMobileActionMsgId] = useState<string | null>(null);
  const [mobileActionFullEmoji, setMobileActionFullEmoji] = useState(false);
  const [cursorIndex, setCursorIndex] = useState(0);
  const [mentionHighlightIdx, setMentionHighlightIdx] = useState(0);
  const [dismissedMentionAt, setDismissedMentionAt] = useState<number | null>(
    null,
  );
  const [sendError, setSendError] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderExhausted, setOlderExhausted] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [editingBody, setEditingBody] = useState("");
  const [pendingAttachments, setPendingAttachments] = useState<DraftAttachment[]>([]);
  const [movingDraft, setMovingDraft] = useState(false);
  const [handoffStatus, setHandoffStatus] = useState<"moving" | "checking" | "unknown" | null>(null);
  const [loadingWindowDraft, setLoadingWindowDraft] = useState(Boolean(draftTransferId));
  const [receivedWindowDraft, setReceivedWindowDraft] = useState<string | null>(null);
  const [attachmentProgress, setAttachmentProgress] = useState<{ total: number; completed: number } | null>(null);
  const [stagingAttachments, setStagingAttachments] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const lightboxImageRef = useRef<HTMLImageElement>(null);
  const copyImage = useMutation({ mutationFn: copyChatImage });
  const { isPending: copyingImage, mutate: mutateImageCopy } = copyImage;
  const copyLightboxImage = useCallback(() => {
    if (lightboxImageRef.current && !copyingImage) mutateImageCopy(lightboxImageRef.current);
  }, [copyingImage, mutateImageCopy]);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const listBottomRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const composerMirrorRef = useRef<HTMLDivElement>(null);
  const emojiTriggerRef = useRef<HTMLButtonElement>(null);
  const closeComposerEmoji = useRef(() => setEmojiOpen(false)).current;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachmentRowRef = useRef<HTMLDivElement>(null);
  const attachmentLimitAnimation = useRef<Animation | null>(null);
  const stageTokenRef = useRef<symbol | null>(null);
  const moveLock = useRef(false);
  const handoffRef = useRef<{ cancel(): void; retry(): void; dispose(): void } | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const attachmentSequence = useRef(0);
  const uploadedDraftAttachments = useRef(new Map<string, ChatAttachmentRecord>());
  const receivedDraftId = useRef<string | null>(null);
  const lightboxCloseRef = useRef<HTMLButtonElement | null>(null);
  const lastFocusedBeforeLightboxRef = useRef<HTMLElement | null>(null);
  const lastTypingSentAtRef = useRef<number>(0);
  const typingStopTimerRef = useRef<number | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const chatScope = JSON.stringify([workspaceId, currentUserId]);
  const scopeRef = useRef(chatScope);
  scopeRef.current = chatScope;
  const gateway = realtime?.gateway;
  const draftRelay = useMemo(() => !isWebPwa && gateway?.chatWindowDraft ? gateway.chatWindowDraft.bind(gateway) : null, [gateway, isWebPwa]);
  const draftScope = useMemo(() => workspaceId && currentUserId !== null ? { workspaceId, userId: currentUserId } : null, [workspaceId, currentUserId]);
  const setActiveChatWorkspace = realtime?.setActiveChatWorkspaceId;

  useEffect(() => () => handoffRef.current?.dispose(), [chatScope]);

  const cancelLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressOriginRef.current = null;
  }, []);

  const closeMobileActionSheet = useCallback(() => {
    setMobileActionMsgId(null);
    setMobileActionFullEmoji(false);
  }, []);

  const openMobileActionSheet = useCallback((messageId: string, fullEmoji = false) => {
    setMobileRosterOpen(false);
    setMobileActionMsgId(messageId);
    setMobileActionFullEmoji(fullEmoji);
  }, []);

  useEffect(() => {
    if (!isMobileViewport) {
      cancelLongPress();
      setMobileRosterOpen(false);
      closeMobileActionSheet();
    }
  }, [cancelLongPress, closeMobileActionSheet, isMobileViewport]);

  useEffect(() => {
    if (!mobileRosterOpen && !mobileActionMsgId) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (mobileActionFullEmoji) {
        setMobileActionFullEmoji(false);
        return;
      }
      setMobileRosterOpen(false);
      closeMobileActionSheet();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeMobileActionSheet, mobileActionFullEmoji, mobileActionMsgId, mobileRosterOpen]);

  useEffect(() => {
    if (!setActiveChatWorkspace || !workspaceId) {
      return;
    }
    setActiveChatWorkspace(workspaceId);
    return () => setActiveChatWorkspace(null);
  }, [setActiveChatWorkspace, workspaceId]);

  useEffect(() => {
    setOlderExhausted(false);
    setEditingId(null);
    setPendingDeleteId(null);
    setDraft("");
    setDraftMentions([]);
    setCursorIndex(0);
    setDismissedMentionAt(null);
    setSendError(null);
    setEmojiOpen(false);
    setMobileRosterOpen(false);
    setMobileActionMsgId(null);
    setMobileActionFullEmoji(false);
    setComposing(false);
    attachmentLimitAnimation.current?.cancel();
    attachmentLimitAnimation.current = null;
    stageTokenRef.current = null;
    setStagingAttachments(false);
    setMovingDraft(false);
    setHandoffStatus(null);
    setPendingAttachments([]);
    setAttachmentProgress(null);
    uploadedDraftAttachments.current.clear();
    receivedDraftId.current = null;
    setLightboxUrl(null);
    return () => {
      cancelLongPress();
      if (typingStopTimerRef.current !== null) {
        window.clearTimeout(typingStopTimerRef.current);
        typingStopTimerRef.current = null;
      }
    };
  }, [cancelLongPress, chatScope]);

  useEffect(() => {
    if (!draftRelay || !draftScope) return;
    let active = true;
    setLoadingWindowDraft(true);
    void (async () => {
      try {
        const saved = await loadWindowDraft(draftRelay, draftScope, draftTransferId);
        if (!active || scopeRef.current !== chatScope) return;
        if (!saved) {
          if (draftTransferId) setSendError("초안을 가져오지 못했어요. 원래 채팅에 초안이 남아 있어요.");
          return;
        }
        if (draftTransferId && !(await draftRelay<boolean>(draftScope, { kind: "accept", id: saved.id }))) {
          throw new Error("Draft transfer was cancelled");
        }
        if (!active || scopeRef.current !== chatScope) return;
        receivedDraftId.current = saved.id;
        setDraft(saved.draft.body);
        setDraftMentions(saved.draft.mentions);
        setCursorIndex(saved.draft.body.length);
        setPendingAttachments(saved.draft.attachments);
        for (const item of saved.draft.attachments) {
          attachmentSequence.current = Math.max(attachmentSequence.current, Number(item.localId) || 0);
        }
        uploadedDraftAttachments.current = new Map(saved.draft.uploaded);
        if (draftTransferId) setReceivedWindowDraft(JSON.stringify([chatScope, draftTransferId]));
        if (!standalone) {
          await draftRelay(draftScope, { kind: "clear", id: saved.id });
          if (active) receivedDraftId.current = null;
        }
      } catch {
        if (active && scopeRef.current === chatScope) setSendError("채팅 초안을 가져오지 못했어요.");
      } finally {
        if (active && scopeRef.current === chatScope) setLoadingWindowDraft(false);
      }
    })();
    return () => { active = false; };
  }, [chatScope, draftRelay, draftScope, draftTransferId, standalone]);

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
  const messageIds = useMemo(() => messages.filter((item) => !item.deletedAt).map((item) => item.id), [messages]);
  const reactionKey = ["realtime", "chat-reactions", workspaceId, currentUserId, messageIds] as const;
  const reactionsQuery = useQuery({
    queryKey: reactionKey,
    queryFn: async (): Promise<ChatReactionsByMessage> => {
      if (!realtime || !workspaceId) return {};
      const batches: ChatReactionsByMessage[] = [];
      for (let i = 0; i < messageIds.length; i += 40) {
        batches.push(await realtime.gateway.listChatReactions(workspaceId, messageIds.slice(i, i + 40)));
      }
      const result: ChatReactionsByMessage = Object.assign({}, ...batches);
      return Object.fromEntries(messageIds.map((id) => [id, Object.hasOwn(result, id) ? result[id] : []]));
    },
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2] === workspaceId && previousQuery?.queryKey[3] === currentUserId ? previous : undefined,
    enabled: isRealtimeReady && messageIds.length > 0,
    refetchInterval: 4_000,
    retry: false,
  });

  async function setChatReaction(messageId: string, emoji: string, active: boolean) {
    if (!isRealtimeReady || !realtime || !workspaceId) return;
    const prefix = reactionKey.slice(0, 4);
    await queryClient.cancelQueries({ queryKey: prefix });
    if (scopeRef.current !== chatScope) return;
    const reactions = await realtime.gateway.setChatReaction(workspaceId, messageId, emoji, active);
    // Cancel snapshots read before the mutation settled so they cannot overwrite its result.
    await queryClient.cancelQueries({ queryKey: prefix });
    queryClient.setQueriesData<ChatReactionsByMessage>({
      queryKey: prefix,
      predicate: (query) => Array.isArray(query.queryKey[4]) && query.queryKey[4].includes(messageId),
    }, (old) => ({ ...old, [messageId]: reactions }));
    void queryClient.invalidateQueries({ queryKey: prefix });
  }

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
      attachments,
      scope,
    }: {
      body: string;
      attachments: DraftAttachment[];
      scope: string;
    }) => {
      if (!realtime || !workspaceId) {
        throw new Error("활성 워크스페이스를 찾을 수 없습니다.");
      }
      const uploadedAttachments: ChatAttachmentRecord[] = [];
      const requireCurrentScope = () => {
        if (scopeRef.current !== scope) throw new Error("워크스페이스가 바뀌었어요.");
      };
      for (const item of attachments) {
        requireCurrentScope();
        let record = uploadedDraftAttachments.current.get(item.localId);
        if (!record && item.kind === "image") {
          const image = item.image;
          record = await realtime.gateway.uploadChatImage(workspaceId, image.bytesBase64, image.width, image.height);
        } else if (!record && item.kind === "file") {
          const bytes = await fileBytesBase64(item.file);
          requireCurrentScope();
          record = await realtime.gateway.uploadChatFile(workspaceId, item.file.name.trim(), bytes);
        }
        requireCurrentScope();
        if (!record) throw new Error("첨부 파일을 올리지 못했어요.");
        uploadedDraftAttachments.current.set(item.localId, record);
        uploadedAttachments.push(record);
        setAttachmentProgress({ total: attachments.length, completed: uploadedAttachments.length });
      }
      requireCurrentScope();
      return realtime.gateway.sendChatMessage(
        workspaceId,
        body,
        uploadedAttachments,
      );
    },
    onSuccess: (created, { scope }) => {
      if (scopeRef.current !== scope) return;
      const recoveredId = receivedDraftId.current;
      if (recoveredId && draftRelay && draftScope) {
        void draftRelay(draftScope, { kind: "clear", id: recoveredId }).catch(() => undefined);
      }
      setDraft("");
      setDraftMentions([]);
      setPendingAttachments([]);
      setAttachmentProgress(null);
      uploadedDraftAttachments.current.clear();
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
    onError: (error, { scope }) => {
      if (scopeRef.current !== scope) return;
      setAttachmentProgress(null);
      setSendError(
        error instanceof Error ? error.message : "메시지 전송에 실패했습니다.",
      );
    },
  });

  const draftSnapshot = useRef<ChatWindowDraft>({ body: "", mentions: [], attachments: [], uploaded: [] });
  draftSnapshot.current = {
    body: draft,
    mentions: draftMentions,
    attachments: pendingAttachments,
    uploaded: [...uploadedDraftAttachments.current],
  };
  const draftTransferPending = Boolean(draftTransferId && receivedWindowDraft !== JSON.stringify([chatScope, draftTransferId]));
  const draftLocked = movingDraft || loadingWindowDraft || draftTransferPending;
  const closeBusy = movingDraft || loadingWindowDraft || stagingAttachments || sendMutation.isPending || composing;
  const composerBusy = closeBusy || draftTransferPending;
  const closeBusyRef = useRef(closeBusy);
  closeBusyRef.current = closeBusy;

  useEffect(() => {
    if (!standalone || !draftRelay || !draftScope || !gateway?.onChatWindowClose) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void gateway.onChatWindowClose(async () => {
      if (!active || closeBusyRef.current || moveLock.current) return false;
      moveLock.current = true;
      setMovingDraft(true);
      try {
        const current = draftSnapshot.current;
        if (current.body || current.attachments.length > 0) {
          const id = crypto.randomUUID();
          await stageWindowDraft(draftRelay, draftScope, id, current);
          receivedDraftId.current = id;
        } else if (receivedDraftId.current) {
          await draftRelay(draftScope, { kind: "clear", id: receivedDraftId.current });
        }
        return true;
      } catch {
        if (active) setSendError("작성 중인 내용을 보관하지 못했어요. 창을 다시 닫아 주세요.");
        return false;
      } finally {
        moveLock.current = false;
        if (active) setMovingDraft(false);
      }
    }).then(stop => { if (active) unlisten = stop; else stop(); }).catch(() => undefined);
    return () => { active = false; unlisten?.(); };
  }, [standalone, draftRelay, draftScope, gateway]);

  async function detachChatWindow() {
    if (!gateway || !workspaceId || composerBusy || moveLock.current) return;
    const transferGateway = gateway;
    const transferWorkspace = workspaceId;
    const signalController = new AbortController();
    const { signal } = signalController;
    const stillCurrent = () => handoffRef.current === handoff && mounted.current && scopeRef.current === chatScope;
    let id: string | undefined;
    let opening: Promise<void> | undefined;
    let openSettled = false;
    let opened = false;
    let cancelledByUser = false;
    let checking = false;
    moveLock.current = true;
    setMovingDraft(true);
    closeComposerEmoji();
    setSendError(null);
    const unblock = navigationGuard.register((_continue, cancel) => cancel?.());
    const progressTimer = setTimeout(() => {
      if (stillCurrent()) setHandoffStatus(checking ? "checking" : "moving");
    }, 500);

    function release() {
      clearTimeout(progressTimer);
      unblock();
      if (handoffRef.current !== handoff) return;
      const current = stillCurrent();
      handoffRef.current = null;
      moveLock.current = false;
      if (current) {
        setHandoffStatus(null);
        setMovingDraft(false);
      }
    }

    function continueInNewWindow() {
      if (id && draftRelay && draftScope) {
        void draftRelay(draftScope, { kind: "finish", id }).catch(() => undefined);
      }
      const current = stillCurrent();
      release();
      if (current) void navigate(chatReturnTo ?? "/home", { replace: true });
    }

    async function settleFailedHandoff() {
      if (checking) return;
      checking = true;
      if (stillCurrent()) setHandoffStatus(previous => previous ? "checking" : null);
      try {
        // The native relay orders cancellation against acceptance. A timeout is not proof
        // of cancellation, so the original composer must stay locked until we know.
        if (id && draftRelay && draftScope) {
          const operation = { kind: "cancel", id } as const;
          const accepted = await withWindowDraftDeadline(() => draftRelay<boolean>(draftScope, operation));
          if (accepted === true) {
            continueInNewWindow();
            return;
          }
          if (accepted !== false) throw new Error("Unknown draft handoff outcome");
          const discardWindow = () => {
            void transferGateway.abortChatWindow?.(transferWorkspace, operation.id).catch(() => undefined);
          };
          if (opening) {
            discardWindow();
            if (!openSettled) void opening.then(discardWindow, () => undefined);
          }
        }
        if (stillCurrent() && !cancelledByUser) {
          setSendError(opened ? "초안을 옮기지 못했어요. 작성 중인 내용은 그대로예요." : "새 채팅 창을 열지 못했어요.");
        }
        release();
      } catch {
        clearTimeout(progressTimer);
        if (stillCurrent()) setHandoffStatus("unknown");
        else release();
      } finally {
        checking = false;
      }
    }

    const handoff = {
      cancel() {
        cancelledByUser = true;
        signalController.abort();
      },
      retry() { void settleFailedHandoff(); },
      dispose() {
        signalController.abort();
        release();
      },
    };
    handoffRef.current = handoff;
    try {
      const current = draftSnapshot.current;
      const hasDraft = Boolean(current.body || current.attachments.length > 0);
      if (hasDraft && (!draftRelay || !draftScope)) throw new Error("Draft relay unavailable");
      if (!hasDraft && await withWindowDraftDeadline(() => gateway.focusChatWindow(workspaceId), signal)) {
        continueInNewWindow();
        return;
      }
      if (draftRelay && draftScope) {
        const transferId = id = crypto.randomUUID();
        const boundedRelay = <T,>(scope: ChatDraftScope, operation: DraftOperation) =>
          withWindowDraftDeadline(() => draftRelay<T>(scope, operation), signal);
        await withWindowDraftDeadline(
          () => stageWindowDraft(boundedRelay, draftScope, transferId, current),
          signal,
          WINDOW_DRAFT_HANDOFF_MS,
        );
      }
      if (!stillCurrent()) throw new Error("Chat scope changed");
      await withWindowDraftDeadline(() => {
        opening = gateway.openChatWindow(workspaceId, workspaceDisplayTitle ?? undefined, id)
          .then(() => { opened = true; })
          .finally(() => { openSettled = true; });
        return opening;
      }, signal, WINDOW_DRAFT_HANDOFF_MS);
      if (id && draftRelay && draftScope) {
        await waitForWindowDraft(draftRelay, draftScope, id, signal);
      }
      continueInNewWindow();
    } catch {
      signalController.abort();
      await settleFailedHandoff();
    }
  }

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

  function handleDraftChange(nextValue: string, nextCursor: number, mention?: MentionRange) {
    setDraftMentions((previous) => {
      const ranges = moveMentionRanges(draft, nextValue, previous);
      return mention ? [...ranges.filter((mark) => mark.end <= mention.start || mark.start >= mention.end), mention].sort((a, b) => a.start - b.start) : ranges;
    });
    setDraft(nextValue);
    setCursorIndex(nextCursor);
    setDismissedMentionAt(null);
    emitTypingThrottled(nextValue);
  }

  function focusComposer(index: number) {
    requestAnimationFrame(() => {
      const el = composerRef.current;
      el?.focus();
      el?.setSelectionRange(index, index);
    });
  }

  function insertComposerEmoji(emoji: string) {
    if (draftLocked || moveLock.current) return;
    const start = composerRef.current?.selectionStart ?? cursorIndex;
    const end = composerRef.current?.selectionEnd ?? cursorIndex;
    const next = draft.slice(0, start) + emoji + draft.slice(end);
    closeComposerEmoji();
    if (next.length <= 2_000) handleDraftChange(next, start + emoji.length);
    focusComposer(next.length <= 2_000 ? start + emoji.length : start);
  }

  function applyMentionSelection(login: string) {
    if (!activeMention) return;
    const { nextValue, nextCursorIndex } = insertMention(
      draft,
      activeMention,
      login,
    );
    if (nextValue.length > 2_000) return;
    handleDraftChange(nextValue, nextCursorIndex, { start: activeMention.startIndex, end: nextCursorIndex - 1 });
    focusComposer(nextCursorIndex);
  }

  function insertMentionFromMemberClick(login: string) {
    if (draftLocked || moveLock.current) return;
    if (!isRealtimeReady) return;
    const prefix =
      draft && !draft.endsWith(" ") && !draft.endsWith("\n") ? " " : "";
    const appended = `${draft}${prefix}@${login} `;
    if (appended.length > 2_000) return;
    handleDraftChange(appended, appended.length, { start: draft.length + prefix.length, end: appended.length - 1 });
    focusComposer(appended.length);
  }

  async function handleAttachFiles(fileList: FileList | File[]) {
    if (draftLocked || moveLock.current) return;
    if (!isRealtimeReady || stageTokenRef.current || sendMutation.isPending) return;
    const availableSlots = Math.max(0, MAX_CHAT_ATTACHMENTS - pendingAttachments.length);
    if (fileList.length > availableSlots) {
      setSendError(availableSlots > 0
        ? `${availableSlots}개 더 첨부할 수 있어요. 파일을 줄여서 다시 선택해 주세요.`
        : `한 메시지에 최대 ${MAX_CHAT_ATTACHMENTS}개까지 첨부할 수 있어요. 기존 첨부를 빼고 다시 선택해 주세요.`);
      attachmentLimitAnimation.current?.cancel();
      attachmentLimitAnimation.current = null;
      const row = attachmentRowRef.current;
      if (row?.animate && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        attachmentLimitAnimation.current = row.animate(
          [0, -4, 4, -2, 2, 0].map(offset => ({ transform: `translateX(${offset}px)` })),
          { duration: 220, easing: "ease-out" },
        );
      }
      return;
    }
    const token = Symbol();
    stageTokenRef.current = token;
    setStagingAttachments(true);
    setSendError(null);
    const nextItems: DraftAttachment[] = [];
    let warning: string | null = null;
    try {
      for (const file of Array.from(fileList)) {
        if (stageTokenRef.current !== token || scopeRef.current !== chatScope) return;
        const mime = file.type.trim().toLowerCase();
        const name = file.name.trim();
        const localId = String(++attachmentSequence.current);
        if (mime === "image/svg+xml" || /\.svg$/i.test(name)) {
          warning ??= "SVG 파일은 첨부할 수 없어요.";
        } else if (ALLOWED_IMAGE_MIME_TYPES.has(mime)) {
          try {
            const image = await compressImageToWebp(file, 0.9);
            nextItems.push({ kind: "image", localId, image, fileName: file.name });
          } catch (error) {
            warning ??= error instanceof Error ? error.message : "이미지를 첨부하지 못했어요.";
          }
        } else if (file.size === 0 || file.size > MAX_CHAT_FILE_BYTES) {
          warning ??= "비어 있지 않은 10 MB 이하의 파일만 첨부할 수 있어요.";
        } else if (!name || name === "." || name === ".." || new TextEncoder().encode(name).length > 180 || /[\\/\p{Cc}\p{Cf}]/u.test(name)) {
          warning ??= "이 파일 이름은 사용할 수 없어요. 이름을 바꿔 주세요.";
        } else {
          nextItems.push({ kind: "file", localId, file });
        }
      }
      if (stageTokenRef.current !== token || scopeRef.current !== chatScope) return;
      setPendingAttachments((prev) => [...prev, ...nextItems]);
      setSendError(warning);
    } finally {
      if (stageTokenRef.current === token) {
        stageTokenRef.current = null;
        setStagingAttachments(false);
      }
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

  useEffect(() => {
    if (!lightboxUrl) return;
    const onCopy = (event: Event) => {
      event.preventDefault();
      copyLightboxImage();
    };
    const onShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "c") {
        onCopy(event);
      }
    };
    // WebKit may dispatch Copy through the native Edit menu, even if the
    // previous field still has focus when the image opens.
    window.addEventListener("copy", onCopy, true);
    window.addEventListener("keydown", onShortcut, true);
    return () => {
      window.removeEventListener("copy", onCopy, true);
      window.removeEventListener("keydown", onShortcut, true);
    };
  }, [copyLightboxImage, lightboxUrl]);

  function openLightbox(url: string) {
    copyImage.reset();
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
    if (draftLocked || moveLock.current) return;
    const trimmed = draft.trim();
    if (
      (!trimmed && pendingAttachments.length === 0) ||
      !isRealtimeReady ||
      sendMutation.isPending ||
      stagingAttachments
    ) {
      return;
    }
    setSendError(null);
    setAttachmentProgress(pendingAttachments.length ? { total: pendingAttachments.length, completed: 0 } : null);
    closeComposerEmoji();
    sendMutation.mutate({ body: trimmed, attachments: pendingAttachments, scope: chatScope });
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

  const mobileActionMessage = useMemo(
    () =>
      mobileActionMsgId
        ? messages.find((item) => item.id === mobileActionMsgId && !item.deletedAt) ?? null
        : null,
    [messages, mobileActionMsgId],
  );

  const startLongPress = (
    messageId: string,
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (!isMobileViewport) return;
    if (event.button !== 0) return;
    if (
      event.target instanceof Element &&
      event.target.closest("button, a, input, textarea, img")
    ) {
      return;
    }
    cancelLongPress();
    longPressOriginRef.current = { x: event.clientX, y: event.clientY };
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      longPressOriginRef.current = null;
      try {
        navigator.vibrate?.(10);
      } catch {
        // Vibration feedback is optional.
      }
      openMobileActionSheet(messageId, false);
    }, LONG_PRESS_DELAY_MS);
  };

  const moveLongPress = (event: React.PointerEvent<HTMLDivElement>) => {
    const origin = longPressOriginRef.current;
    if (!origin) return;
    const dx = event.clientX - origin.x;
    const dy = event.clientY - origin.y;
    if (Math.hypot(dx, dy) > LONG_PRESS_MOVE_THRESHOLD_PX) {
      cancelLongPress();
    }
  };

  return (
    <section
      className={
        standalone
          ? "team-chat-page team-chat-page--standalone flex h-screen min-h-0 flex-col bg-[var(--color-surface)]"
          : "team-chat-page flex h-full min-h-0 flex-col bg-[var(--color-surface)] px-[var(--page-padding-inline)] pt-[var(--page-block-start)] pb-[var(--space-6)]"
      }
      aria-labelledby="team-chat-title"
    >
      <PageHeader
        titleId="team-chat-title"
        title="팀 채팅"
        description={!standalone && workspaceDisplayTitle ? `${workspaceDisplayTitle} 워크스페이스` : undefined}
        actions={
          <div className="flex flex-wrap items-center gap-[var(--space-2)]">
            {isMobileViewport &&
            workspace &&
            isAuthenticated &&
            realtime &&
            realtime.status.state !== "unconfigured" ? (
              <Button
                type="button"
                variant="secondary"
                aria-label="참여자 목록"
                aria-expanded={mobileRosterOpen}
                className="chat-mobile-members-btn"
                onClick={() => {
                  closeMobileActionSheet();
                  setMobileRosterOpen(true);
                }}
              >
                <Users aria-hidden="true" strokeWidth={1.75} />
                {isRealtimeReady ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="size-2 rounded-full bg-[var(--color-success)]"
                    />
                    <span>{onlineMemberList.length}</span>
                  </>
                ) : (
                  <span>{mergedMembers.length}</span>
                )}
              </Button>
            ) : null}
            {!standalone &&
            !isWebPwa &&
            workspace &&
            realtime &&
            realtime.status.state !== "unconfigured" ? (
              <IconButton
                type="button"
                label="새 창으로 열기"
                tooltip
                disabled={composerBusy}
                onClick={() => void detachChatWindow()}
              >
                <ExternalLink aria-hidden="true" strokeWidth={1.75} />
              </IconButton>
            ) : null}
            {headerExtraActions}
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
      ) : (
        <div className="mt-[var(--space-3)] flex min-h-0 flex-1 gap-[var(--space-2)] border-t border-[var(--color-border)] pt-[var(--space-3)] sm:gap-[var(--space-4)]">
          <div className="chat-conversation flex min-h-0 min-w-0 flex-1 flex-col">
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
              className="chat-conversation__log flex min-h-0 flex-1 flex-col overflow-y-auto"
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

              {!isRealtimeReady && messages.length === 0 ? (
                <StatusFeedback
                  variant="content"
                  tone={realtime.status.state === "error" ? "error" : "info"}
                  action={
                    <Button type="button" variant="secondary" onClick={() => void realtime.reconnect()}>
                      다시 연결
                    </Button>
                  }
                >
                  <StatusFeedbackTitle>
                    {realtime.status.state === "connecting" ? "채팅에 연결하는 중이에요." : "채팅에 연결하지 못했어요."}
                  </StatusFeedbackTitle>
                  {realtime.status.lastError ? (
                    <StatusFeedbackDescription>{realtime.status.lastError}</StatusFeedbackDescription>
                  ) : null}
                </StatusFeedback>
              ) : chatQuery.isLoading && messages.length === 0 ? (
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
                  아직 메시지가 없어요.
                </p>
              ) : (
                <ul className="m-0 mt-auto grid shrink-0 list-none gap-[var(--space-3)] p-0">
                  {messages.map((msg, index) => {
                    const isMine = currentUserId === msg.authorId;
                    const isDeleted = Boolean(msg.deletedAt);
                    const isEditing = editingId === msg.id;
                    const date = formatMessageDate(msg.createdAt);
                    const previous = messages[index - 1];
                    const canLongPress = isMobileViewport && !isDeleted && !isEditing;

                    return (
                      <li key={msg.id} className="min-w-0">
                        {date && (!previous || date !== formatMessageDate(previous.createdAt)) ? (
                          <div className={`mb-[var(--space-3)] flex items-center text-[length:var(--font-meta-size)] text-[var(--color-text-muted)] ${
                            standalone
                              ? "justify-center"
                              : "gap-[var(--space-2)] before:h-px before:flex-1 before:bg-[var(--color-border)] after:h-px after:flex-1 after:bg-[var(--color-border)]"
                          }`}>
                            {date}
                          </div>
                        ) : null}
                        <div
                          className="chat-message flex items-start"
                          data-mobile-selected={
                            isMobileViewport && mobileActionMsgId === msg.id
                              ? "true"
                              : undefined
                          }
                          onPointerDown={
                            canLongPress
                              ? (event) => startLongPress(msg.id, event)
                              : undefined
                          }
                          onPointerMove={canLongPress ? moveLongPress : undefined}
                          onPointerUp={canLongPress ? cancelLongPress : undefined}
                          onPointerCancel={canLongPress ? cancelLongPress : undefined}
                          onPointerLeave={canLongPress ? cancelLongPress : undefined}
                          onContextMenu={
                            canLongPress
                              ? (event) => {
                                  event.preventDefault();
                                  cancelLongPress();
                                  openMobileActionSheet(msg.id, false);
                                }
                              : undefined
                          }
                        >
                          <ChatAvatar login={msg.authorLogin} src={msg.authorAvatarUrl} />
                          <div className="chat-message__body min-w-0 flex-1">
                            <div className="chat-message__header flex min-w-0 items-baseline gap-x-[var(--space-2)]">
                              <div className="flex min-w-0 items-baseline gap-x-[var(--space-1)]">
                                <strong
                                  title={`@${msg.authorLogin}`}
                                  className="min-w-0 truncate text-[length:var(--font-meta-size)] font-[number:var(--font-weight-control)] text-[var(--color-text-strong)]"
                                >
                                  {`@${msg.authorLogin}`}
                                </strong>
                                {isMine && (
                                  <span className="shrink-0 whitespace-nowrap text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
                                    (나)
                                  </span>
                                )}
                              </div>
                              <span className="shrink-0 whitespace-nowrap text-[length:var(--font-meta-size)] text-[var(--color-text-muted)] tabular-nums">
                                {formatMessageTime(msg.createdAt)}
                                {msg.editedAt && !isDeleted ? " · (수정됨)" : ""}
                              </span>
                            </div>

                            {isDeleted ? (
                              <p className="m-0 mt-[var(--space-1)] italic text-[var(--color-text-muted)]">
                                삭제된 메시지입니다.
                              </p>
                            ) : isEditing ? (
                              <div className="mt-[var(--space-2)] grid gap-[var(--space-2)]">
                                <input
                                  type="text"
                                  autoFocus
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
                                            className="chat-mention"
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
                                {msg.attachments && msg.attachments.length > 0 && workspaceId && realtime && (
                                  <ChatSentAttachments attachments={msg.attachments} workspaceId={workspaceId}
                                    gateway={realtime.gateway} enabled={isRealtimeReady} onPreview={openLightbox} />
                                )}
                              </>
                            )}
                            {!isDeleted && !isEditing && (
                              <ChatMessageReactions
                                enabled={isRealtimeReady && Object.hasOwn(reactionsQuery.data ?? {}, msg.id)}
                                reactions={Object.hasOwn(reactionsQuery.data ?? {}, msg.id) ? reactionsQuery.data![msg.id] : []}
                                setReaction={(emoji, active) => setChatReaction(msg.id, emoji, active)}
                                hideTools={isMobileViewport}
                                onOpenInlinePicker={
                                  isMobileViewport
                                    ? () => openMobileActionSheet(msg.id, true)
                                    : undefined
                                }
                                actions={isMine && isRealtimeReady ? (
                                  <>
                                    <IconButton type="button" label="메시지 수정" tooltip className="chat-message__action"
                                      onClick={() => { setEditingId(msg.id); setEditingBody(msg.body); }}>
                                      <Pencil aria-hidden="true" strokeWidth={1.75} />
                                    </IconButton>
                                    <IconButton type="button" label="메시지 삭제" tooltip className="chat-message__action"
                                      disabled={deleteMutation.isPending} onClick={() => setPendingDeleteId(msg.id)}>
                                      <Trash2 aria-hidden="true" strokeWidth={1.75} />
                                    </IconButton>
                                  </>
                                ) : undefined}
                              />
                            )}
                          </div>
                        </div>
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
              className="relative grid gap-[var(--space-2)]"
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

              <div className="chat-composer__surface">
              {handoffStatus && (
                <div className="chat-composer__detail flex flex-wrap items-center gap-[var(--space-2)]">
                  <p role="status" className="chat-attachment-status min-w-0 flex-1">
                    {handoffStatus === "unknown" ? "초안 이동 상태를 확인하지 못했어요."
                      : handoffStatus === "checking" ? "초안 이동 상태를 확인하는 중…"
                      : "초안을 옮기는 중…"}
                  </p>
                  {handoffStatus !== "checking" && (
                    <Button type="button" variant="ghost" onClick={() => {
                      if (handoffStatus === "unknown") handoffRef.current?.retry();
                      else handoffRef.current?.cancel();
                    }}>
                      {handoffStatus === "unknown" ? "다시 확인" : "취소"}
                    </Button>
                  )}
                </div>
              )}
              {sendError ? (
                <p
                  role="alert"
                  className="chat-composer__detail chat-attachment-status chat-attachment-status--error"
                >
                  {sendError}
                </p>
              ) : null}

              {stagingAttachments && <p role="status" className="chat-composer__detail chat-attachment-status">첨부 파일을 준비하는 중…</p>}
              {pendingAttachments.length > 0 && (
                <div className="chat-composer__detail chat-composer__attachments"
                  role="region" aria-label="전송 전 첨부 목록" tabIndex={0}>
                  <ChatDraftAttachments rowRef={attachmentRowRef} attachments={pendingAttachments} sending={sendMutation.isPending || draftLocked}
                    onRemove={(id) => {
                      uploadedDraftAttachments.current.delete(id);
                      setPendingAttachments((previous) => previous.filter((entry) => entry.localId !== id));
                      setSendError(null);
                    }} />
                </div>
              )}
              {attachmentProgress && (
                <div className="chat-composer__detail chat-attachment-progress">
                  <div role="status">
                    <span>{attachmentProgress.completed < attachmentProgress.total ? "첨부 파일 전송 중" : "메시지 전송 중"}</span>
                    <span>{attachmentProgress.completed} / {attachmentProgress.total}개 완료</span>
                  </div>
                  <progress aria-label="첨부 파일 전송 진행 상태" value={attachmentProgress.completed} max={attachmentProgress.total} />
                </div>
              )}

              <div className="chat-composer__row">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  aria-label="첨부할 파일 선택"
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
                  label="파일 첨부"
                  className="chat-composer__attach"
                  tooltip
                  disabled={!isRealtimeReady || stagingAttachments || sendMutation.isPending || draftLocked}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Paperclip aria-hidden="true" strokeWidth={1.75} />
                </IconButton>
                <div className="chat-composer__field" data-composing={composing}>
                  <div ref={composerMirrorRef} className="chat-composer__mirror" aria-hidden="true">
                    <DraftMentionText text={draft} ranges={draftMentions} />
                  </div>
                  <textarea
                    ref={composerRef}
                    aria-label="팀 채팅 메시지 입력"
                    rows={1}
                    maxLength={2000}
                    placeholder={
                      isRealtimeReady
                        ? "메시지 쓰기"
                        : "연결 후 메시지를 보낼 수 있어요"
                    }
                    value={draft}
                    onChange={(e) =>
                      handleDraftChange(
                        e.target.value,
                        e.target.selectionStart ?? e.target.value.length,
                      )
                    }
                    onCompositionStart={() => setComposing(true)}
                    onCompositionEnd={() => setComposing(false)}
                    onScroll={(event) => {
                      if (composerMirrorRef.current) composerMirrorRef.current.scrollTop = event.currentTarget.scrollTop;
                    }}
                    onPaste={(e) => {
                      if (!isRealtimeReady) return;
                      const files = Array.from(e.clipboardData.files);
                      const images = files.filter(file => file.type.startsWith("image/"));
                      if (!images.length) {
                        for (const item of Array.from(e.clipboardData.items ?? [])) {
                          if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
                          const file = item.getAsFile();
                          if (file) images.push(file);
                        }
                      }
                      if (!images.length) return;
                      e.preventDefault();
                      void handleAttachFiles(images);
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
                    disabled={!isRealtimeReady || sendMutation.isPending || draftLocked}
                    className="chat-composer__input"
                  />
                </div>
                <div className="chat-composer__actions">
                  <IconButton type="button" label="이모지 넣기" tooltip ref={emojiTriggerRef}
                    disabled={!isRealtimeReady || sendMutation.isPending || draftLocked} aria-expanded={emojiOpen}
                    onClick={() => setEmojiOpen((open) => !open)}>
                    <Smile aria-hidden="true" strokeWidth={1.75} />
                  </IconButton>
                  {emojiOpen && isRealtimeReady && (
                    <ChatEmojiPicker placement="composer" label="이모지 넣기" trigger={emojiTriggerRef}
                      onClose={closeComposerEmoji} onChoose={insertComposerEmoji} />
                  )}
                  <Tooltip content="전송" disabled={sendMutation.isPending}>
                    <Button
                      type="submit"
                      variant="primary"
                      aria-label={sendMutation.isPending ? "전송 중…" : "전송"}
                      className="w-[var(--control-height)] shrink-0 p-0"
                      disabled={
                        !isRealtimeReady ||
                        draftLocked ||
                        (!draft.trim() && pendingAttachments.length === 0) ||
                        stagingAttachments ||
                        sendMutation.isPending
                      }
                      loading={sendMutation.isPending}
                    >
                      {!sendMutation.isPending && <Send aria-hidden="true" strokeWidth={1.75} />}
                    </Button>
                  </Tooltip>
                </div>
              </div>
              </div>
            </form>
          </div>

          {!isMobileViewport ? (
            <aside
              aria-label="팀원 목록"
              className="flex w-[clamp(5.5rem,24%,12rem)] shrink-0 flex-col gap-[var(--space-3)] overflow-y-auto overflow-x-hidden border-s border-[var(--color-border)] ps-[var(--space-1)] sm:ps-[var(--space-3)]"
            >
              {isRealtimeReady ? (
                <>
                  <ChatMemberGroup
                    label="온라인"
                    members={onlineMemberList}
                    presence="online"
                    onMention={insertMentionFromMemberClick}
                  />
                  <ChatMemberGroup
                    label="오프라인"
                    members={offlineMemberList}
                    presence="offline"
                    onMention={insertMentionFromMemberClick}
                  />
                </>
              ) : (
                <ChatMemberGroup
                  label="상태 확인 불가"
                  members={mergedMembers}
                  presence="unknown"
                  onMention={insertMentionFromMemberClick}
                />
              )}
            </aside>
          ) : null}
        </div>
      )}

      {isMobileViewport && mobileRosterOpen ? (
        <div
          className="chat-mobile-sheet__backdrop"
          onClick={() => setMobileRosterOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="참여자 목록"
            className="chat-mobile-sheet"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="chat-mobile-sheet__handle" aria-hidden="true" />
            <div className="chat-mobile-sheet__header">
              <strong className="text-[length:var(--font-group-size)] font-[number:var(--font-weight-section-title)] text-[var(--color-text-strong)]">
                참여자
              </strong>
              <IconButton
                type="button"
                label="닫기"
                onClick={() => setMobileRosterOpen(false)}
              >
                <X aria-hidden="true" strokeWidth={1.75} />
              </IconButton>
            </div>
            <div className="chat-mobile-sheet__roster-body">
              {isRealtimeReady ? (
                <>
                  <ChatMemberGroup
                    label={`온라인 (${onlineMemberList.length})`}
                    members={onlineMemberList}
                    presence="online"
                    onMention={(login) => {
                      insertMentionFromMemberClick(login);
                      setMobileRosterOpen(false);
                    }}
                  />
                  <ChatMemberGroup
                    label={`오프라인 (${offlineMemberList.length})`}
                    members={offlineMemberList}
                    presence="offline"
                    onMention={(login) => {
                      insertMentionFromMemberClick(login);
                      setMobileRosterOpen(false);
                    }}
                  />
                </>
              ) : (
                <ChatMemberGroup
                  label="상태 확인 불가"
                  members={mergedMembers}
                  presence="unknown"
                  onMention={(login) => {
                    insertMentionFromMemberClick(login);
                    setMobileRosterOpen(false);
                  }}
                />
              )}
            </div>
          </div>
        </div>
      ) : null}

      {isMobileViewport && mobileActionMessage ? (() => {
        const selectedReactions = Object.hasOwn(
          reactionsQuery.data ?? {},
          mobileActionMessage.id,
        )
          ? reactionsQuery.data![mobileActionMessage.id]
          : [];
        const canReactOnSelected =
          isRealtimeReady &&
          Object.hasOwn(reactionsQuery.data ?? {}, mobileActionMessage.id);
        const isSelectedMine = currentUserId === mobileActionMessage.authorId;
        const previewText =
          mobileActionMessage.body.trim() ||
          (mobileActionMessage.attachments?.length ? "첨부 파일" : "");

        const handleMobileEmojiSelect = (emoji: string) => {
          if (!canReactOnSelected) return;
          const reactedByMe = Boolean(
            selectedReactions.find((entry) => entry.emoji === emoji)?.reactedByMe,
          );
          closeMobileActionSheet();
          void setChatReaction(mobileActionMessage.id, emoji, !reactedByMe).catch(
            () => undefined,
          );
        };

        return (
          <div
            className="chat-mobile-sheet__backdrop"
            onClick={closeMobileActionSheet}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label="메시지 동작"
              className="chat-mobile-sheet"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="chat-mobile-sheet__handle" aria-hidden="true" />
              {mobileActionFullEmoji ? (
                <>
                  <div className="chat-mobile-sheet__header">
                    <div className="flex items-center gap-[var(--space-1)]">
                      <IconButton
                        type="button"
                        label="이전"
                        onClick={() => setMobileActionFullEmoji(false)}
                      >
                        <ChevronLeft aria-hidden="true" strokeWidth={1.75} />
                      </IconButton>
                      <strong className="text-[length:var(--font-group-size)] font-[number:var(--font-weight-section-title)] text-[var(--color-text-strong)]">
                        이모지로 반응
                      </strong>
                    </div>
                    <IconButton
                      type="button"
                      label="닫기"
                      onClick={closeMobileActionSheet}
                    >
                      <X aria-hidden="true" strokeWidth={1.75} />
                    </IconButton>
                  </div>
                  <div className="chat-mobile-sheet__emoji-body">
                    <FullEmojiPicker onChoose={handleMobileEmojiSelect} />
                  </div>
                </>
              ) : (
                <>
                  <div className="chat-mobile-sheet__header">
                    <div className="chat-mobile-sheet__preview">
                      <strong className="truncate text-[length:var(--font-meta-size)] font-[number:var(--font-weight-control)] text-[var(--color-text-strong)]">
                        {`@${mobileActionMessage.authorLogin}`}
                      </strong>
                      {previewText ? (
                        <span className="truncate text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
                          {previewText}
                        </span>
                      ) : null}
                    </div>
                    <IconButton
                      type="button"
                      label="닫기"
                      onClick={closeMobileActionSheet}
                    >
                      <X aria-hidden="true" strokeWidth={1.75} />
                    </IconButton>
                  </div>

                  {canReactOnSelected ? (
                    <div
                      className="chat-mobile-sheet__quick-emojis"
                      role="group"
                      aria-label="빠른 이모지 반응"
                    >
                      {QUICK_EMOJI_CHOICES.map(([emoji, name]) => {
                        const reactedByMe = Boolean(
                          selectedReactions.find((entry) => entry.emoji === emoji)
                            ?.reactedByMe,
                        );
                        return (
                          <Button
                            key={emoji}
                            type="button"
                            variant="ghost"
                            aria-label={name}
                            aria-pressed={reactedByMe}
                            className="chat-mobile-sheet__emoji-btn"
                            onClick={() => handleMobileEmojiSelect(emoji)}
                          >
                            {emoji}
                          </Button>
                        );
                      })}
                      <IconButton
                        type="button"
                        label="전체 이모지"
                        className="chat-mobile-sheet__emoji-btn"
                        onClick={() => setMobileActionFullEmoji(true)}
                      >
                        <MoreHorizontal aria-hidden="true" strokeWidth={1.75} />
                      </IconButton>
                    </div>
                  ) : null}

                  <div className="chat-mobile-sheet__actions">
                    {mobileActionMessage.body ? (
                      <Button
                        type="button"
                        variant="ghost"
                        className="chat-mobile-sheet__action"
                        onClick={() => {
                          const body = mobileActionMessage.body;
                          closeMobileActionSheet();
                          void copyToClipboard(body).catch(() => undefined);
                        }}
                      >
                        <Copy aria-hidden="true" strokeWidth={1.75} />
                        메시지 복사
                      </Button>
                    ) : null}
                    {isSelectedMine && isRealtimeReady ? (
                      <>
                        <Button
                          type="button"
                          variant="ghost"
                          className="chat-mobile-sheet__action"
                          onClick={() => {
                            const targetId = mobileActionMessage.id;
                            const targetBody = mobileActionMessage.body;
                            closeMobileActionSheet();
                            setEditingId(targetId);
                            setEditingBody(targetBody);
                          }}
                        >
                          <Pencil aria-hidden="true" strokeWidth={1.75} />
                          메시지 수정
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          disabled={deleteMutation.isPending}
                          className="chat-mobile-sheet__action chat-mobile-sheet__action--danger"
                          onClick={() => {
                            const targetId = mobileActionMessage.id;
                            closeMobileActionSheet();
                            setPendingDeleteId(targetId);
                          }}
                        >
                          <Trash2 aria-hidden="true" strokeWidth={1.75} />
                          메시지 삭제
                        </Button>
                      </>
                    ) : null}
                  </div>
                </>
              )}
            </div>
          </div>
        );
      })() : null}

      <Dialog open={pendingDeleteId !== null} onOpenChange={open => { if (!open) setPendingDeleteId(null); }}>
        <DialogContent aria-label="메시지를 삭제할까요?">
          <DialogHeader><DialogTitle>메시지를 삭제할까요?</DialogTitle></DialogHeader>
          <DialogDescription>삭제한 메시지는 되돌릴 수 없어요.</DialogDescription>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setPendingDeleteId(null)}>취소</Button>
            <Button type="button" variant="destructive" disabled={!isRealtimeReady || deleteMutation.isPending}
              onClick={() => {
                if (!pendingDeleteId) return;
                deleteMutation.mutate(pendingDeleteId);
                setPendingDeleteId(null);
              }}>삭제</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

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
              ref={lightboxImageRef}
              src={lightboxUrl}
              alt="확대된 채팅 이미지"
              className="max-h-[75dvh] max-w-[85vw] rounded-[var(--radius-lg)] object-contain shadow-2xl"
            />
            <div className="mt-[var(--space-2)] flex flex-wrap items-center justify-end gap-[var(--space-2)]">
              <span role="status" className={copyImage.isError ? "text-white" : "sr-only"}>
                {copyImage.isSuccess ? "이미지를 복사했어요." : copyImage.isError ? "이미지를 복사하지 못했어요." : null}
              </span>
              <IconButton
                type="button"
                label="이미지 복사"
                tooltip
                disabled={copyImage.isPending}
                onClick={copyLightboxImage}
              >
                {copyImage.isSuccess ? <Check aria-hidden="true" strokeWidth={1.75} /> : <Copy aria-hidden="true" strokeWidth={1.75} />}
              </IconButton>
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

function ChatAttachmentGroups({ label, images, files }: { label: string; images: ReactNode[]; files: ReactNode[] }) {
  return (
    <div className="chat-attachments" role="group" aria-label={label}>
      {images.length > 0 && <div className="chat-attachments__images" data-single={images.length === 1}>{images}</div>}
      {files.length > 0 && <div className="chat-attachments__files">{files}</div>}
    </div>
  );
}

function ChatFileRow({ name, size, children }: { name: string; size: number; children?: ReactNode }) {
  const extension = /\.([a-z0-9]{1,6})$/i.exec(name)?.[1].toUpperCase();
  return (
    <div className="chat-file">
      <FileText aria-hidden="true" strokeWidth={1.75} className="size-4 shrink-0" />
      <span className="chat-file__details">
        <strong>{name}</strong>
        <small>{extension ? `${extension} · ${formatFileSize(size)}` : formatFileSize(size)}</small>
      </span>
      {children}
    </div>
  );
}

function ChatDraftAttachments({ rowRef, attachments, sending, onRemove }: {
  rowRef: Ref<HTMLDivElement>;
  attachments: DraftAttachment[];
  sending: boolean;
  onRemove: (id: string) => void;
}) {
  const cards = attachments.map((attachment) => {
    const name = attachment.kind === "image" ? attachment.fileName : attachment.file.name;
    const remove = !sending && (
      <IconButton type="button" label={`${name} 첨부 제거`} tooltip
        className={attachment.kind === "image" ? "chat-attachment-thumb__remove" : undefined}
        onClick={() => onRemove(attachment.localId)}>
        <X aria-hidden="true" strokeWidth={1.75} />
      </IconButton>
    );
    if (attachment.kind === "image") {
      const { image } = attachment;
      return (
        <div className="chat-draft-image" key={attachment.localId}>
          <div className="chat-attachment-thumb">
            <img src={image.previewUrl} alt="첨부 미리보기" />
            {remove}
          </div>
          <small>{`${Math.max(1, Math.round(image.sizeBytes / 1024))}KB · WebP`}</small>
        </div>
      );
    }
    return <ChatFileRow key={attachment.localId} name={name} size={attachment.file.size}>{remove}</ChatFileRow>;
  });
  return (
    <div className="chat-draft-attachments-track">
      <div ref={rowRef} className="chat-draft-attachments" role="group" aria-label="작성 중인 첨부">{cards}</div>
    </div>
  );
}

function ChatSentAttachments({ attachments, workspaceId, gateway, enabled, onPreview }: {
  attachments: ChatAttachmentRecord[];
  workspaceId: string;
  gateway: RealtimeHubGateway;
  enabled: boolean;
  onPreview: (url: string) => void;
}) {
  const images: ReactNode[] = [], files: ReactNode[] = [];
  for (const attachment of attachments) {
    if (attachment.mimeType === "image/webp") {
      images.push(<ChatAttachmentImage key={attachment.id} workspaceId={workspaceId} attachment={attachment}
        gateway={gateway} onPreview={onPreview} enabled={enabled} />);
    } else {
      files.push(<ChatFileAttachment key={attachment.id} workspaceId={workspaceId} attachment={attachment}
        gateway={gateway} enabled={enabled} />);
    }
  }
  return (
    <div className="mt-[var(--space-2)]">
      <ChatAttachmentGroups label="메시지 첨부" images={images} files={files} />
    </div>
  );
}

function ChatFileAttachment({
  workspaceId, attachment, gateway, enabled,
}: {
  workspaceId: string;
  attachment: ChatAttachmentRecord;
  gateway: RealtimeHubGateway;
  enabled: boolean;
}) {
  const name = attachment.fileName || "첨부 파일";
  const save = useMutation({
    mutationFn: () => gateway.saveChatFile(workspaceId, attachment.id, name),
  });
  return (
    <div className="chat-file-wrap">
      <ChatFileRow name={name} size={attachment.sizeBytes}>
        <IconButton type="button" label={`${name} 저장`} tooltip
          disabled={!enabled || save.isPending || !attachment.fileName}
          onClick={() => save.mutate()}>
          <Download aria-hidden="true" strokeWidth={1.75} />
        </IconButton>
      </ChatFileRow>
      {save.isPending && <p className="chat-attachment-status" role="status">파일을 저장하는 중…</p>}
      {save.isError && <p className="chat-attachment-status chat-attachment-status--error" role="status">파일을 저장하지 못했어요. 다시 시도해 주세요.</p>}
    </div>
  );
}

function ChatAttachmentImage({
  workspaceId,
  attachment,
  gateway,
  enabled,
  onPreview,
}: {
  workspaceId: string;
  attachment: ChatAttachmentRecord;
  gateway: RealtimeHubGateway;
  enabled: boolean;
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
    enabled: enabled && isVisible,
    staleTime: Infinity,
    retry: 1,
  });

  const url = imageQuery.data;
  return (
    <div className="chat-attachment-thumb" ref={containerRef}>
      {url ? (
        <Button type="button" variant="ghost" aria-label="채팅 첨부 이미지 확대 보기"
          onClick={() => onPreview(url)} className="chat-attachment-thumb__open">
          <img src={url} alt="채팅 첨부 이미지" />
          <span className="chat-attachment-thumb__expand"><Maximize2 aria-hidden="true" strokeWidth={1.75} /></span>
        </Button>
      ) : (
        <div className="chat-attachment-thumb__placeholder">
          <ImageIcon aria-hidden="true" size={16} strokeWidth={1.75} />
          <span role="status">{!enabled ? "아직 불러오지 않은 이미지예요." :
            imageQuery.isError && !imageQuery.isFetching ? "이미지를 불러오지 못했어요." : "이미지 불러오는 중…"}</span>
          {enabled && imageQuery.isError && !imageQuery.isFetching && (
            <Button type="button" variant="ghost" className="chat-attachment-thumb__retry" onClick={() => void imageQuery.refetch()}>
              다시 불러오기
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

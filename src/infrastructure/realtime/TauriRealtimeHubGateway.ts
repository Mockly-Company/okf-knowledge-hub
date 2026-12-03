import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { ChatDraftScope, DraftOperation } from "@/features/realtime/chatWindowDraft";
import type {
  RealtimeHubGateway,
  Unlisten,
} from "@/features/realtime/RealtimeHubGateway";
import type {
  ChatAttachmentRecord,
  ChatHistoryPage,
  ChatMessageDeletedEvent,
  ChatMessageRecord,
  ChatParticipantRecord,
  ChatReaction,
  ChatReactionsByMessage,
  ChatSyncResult,
  ChatTypingEvent,
  PrNotificationEvent,
  PresenceUser,
  PublishSharedWorkspaceInput,
  RealtimeStatus,
  SharedWorkspaceRecord,
} from "@/features/realtime/model";

const REALTIME_STATUS_EVENT = "realtime:status";
const REALTIME_PR_NOTIFICATION_EVENT = "realtime:pr-notification";
const REALTIME_CHAT_MESSAGE_EVENT = "realtime:chat-message";
const REALTIME_PRESENCE_EVENT = "realtime:presence";
const REALTIME_TYPING_EVENT = "realtime:typing";
const REALTIME_CHAT_UPDATED_EVENT = "realtime:chat-updated";
const REALTIME_CHAT_DELETED_EVENT = "realtime:chat-deleted";

function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

const UNCONFIGURED_STATUS: RealtimeStatus = {
  state: "unconfigured",
  hubUrl: null,
  installationIds: [],
  lastError: null,
};

export class TauriRealtimeHubGateway implements RealtimeHubGateway {
  async getStatus(): Promise<RealtimeStatus> {
    if (!isTauriRuntime()) {
      return UNCONFIGURED_STATUS;
    }
    return invoke<RealtimeStatus>("get_realtime_status");
  }

  async setHubUrl(url: string | null): Promise<RealtimeStatus> {
    if (!isTauriRuntime()) {
      return UNCONFIGURED_STATUS;
    }
    return invoke<RealtimeStatus>("set_realtime_hub_url", { url });
  }

  async reconnect(): Promise<RealtimeStatus> {
    if (!isTauriRuntime()) {
      return UNCONFIGURED_STATUS;
    }
    return invoke<RealtimeStatus>("reconnect_realtime_hub");
  }

  async listSharedWorkspaces(): Promise<SharedWorkspaceRecord[]> {
    if (!isTauriRuntime()) {
      return [];
    }
    return invoke<SharedWorkspaceRecord[]>("list_shared_workspaces");
  }

  async publishSharedWorkspace(
    input: PublishSharedWorkspaceInput,
  ): Promise<SharedWorkspaceRecord> {
    if (!isTauriRuntime()) {
      throw new Error("데스크톱 앱에서만 사용할 수 있습니다.");
    }
    return invoke<SharedWorkspaceRecord>("publish_shared_workspace", { input });
  }

  async deleteSharedWorkspace(workspaceId: string): Promise<void> {
    if (!isTauriRuntime()) {
      throw new Error("데스크톱 앱에서만 사용할 수 있습니다.");
    }
    await invoke<void>("delete_shared_workspace", { workspaceId });
  }

  async listNotifications(
    since?: string,
    limit?: number,
  ): Promise<PrNotificationEvent[]> {
    if (!isTauriRuntime()) {
      return [];
    }
    return invoke<PrNotificationEvent[]>("list_realtime_notifications", {
      since: since ?? null,
      limit: limit ?? null,
    });
  }

  async listChatMessages(
    workspaceId: string,
    before?: string,
    limit?: number,
  ): Promise<ChatHistoryPage> {
    if (!isTauriRuntime()) {
      return { messages: [], nextBefore: null };
    }
    return invoke<ChatHistoryPage>("list_workspace_chat_messages", {
      workspaceId,
      before: before ?? null,
      limit: limit ?? null,
    });
  }

  async listCachedChatMessages(workspaceId: string): Promise<ChatMessageRecord[]> {
    if (!isTauriRuntime()) {
      return [];
    }
    return invoke<ChatMessageRecord[]>("list_cached_workspace_chat_messages", {
      workspaceId,
    });
  }

  async syncChatMessages(workspaceId: string): Promise<ChatSyncResult> {
    if (!isTauriRuntime()) {
      return { messages: [], appendedCount: 0, fromCache: false };
    }
    return invoke<ChatSyncResult>("sync_workspace_chat_messages", {
      workspaceId,
    });
  }

  async sendChatMessage(
    workspaceId: string,
    body: string,
    attachments: ChatAttachmentRecord[] = [],
  ): Promise<ChatMessageRecord> {
    if (!isTauriRuntime()) {
      throw new Error("데스크톱 앱에서만 사용할 수 있습니다.");
    }
    return invoke<ChatMessageRecord>("send_workspace_chat_message", {
      workspaceId,
      body,
      attachments: attachments.length > 0 ? attachments : null,
    });
  }

  async uploadChatImage(
    workspaceId: string,
    bytesBase64: string,
    width: number,
    height: number,
  ): Promise<ChatAttachmentRecord> {
    if (!isTauriRuntime()) {
      throw new Error("데스크톱 앱에서만 사용할 수 있습니다.");
    }
    return invoke<ChatAttachmentRecord>("upload_workspace_chat_image", {
      workspaceId,
      bytesBase64,
      width,
      height,
    });
  }

  async getChatImageDataUrl(
    workspaceId: string,
    attachmentId: string,
  ): Promise<string> {
    if (!isTauriRuntime()) {
      throw new Error("데스크톱 앱에서만 사용할 수 있습니다.");
    }
    return invoke<string>("get_workspace_chat_image_data_url", {
      workspaceId,
      attachmentId,
    });
  }

  async uploadChatFile(
    workspaceId: string,
    fileName: string,
    dataBase64: string,
  ): Promise<ChatAttachmentRecord> {
    if (!isTauriRuntime()) {
      throw new Error("데스크톱 앱에서만 사용할 수 있습니다.");
    }
    return invoke<ChatAttachmentRecord>("realtime_upload_chat_file", {
      workspaceId,
      fileName,
      dataBase64,
    });
  }

  async saveChatFile(
    workspaceId: string,
    attachmentId: string,
    fileName: string,
  ): Promise<boolean> {
    if (!isTauriRuntime()) {
      throw new Error("데스크톱 앱에서만 사용할 수 있습니다.");
    }
    return invoke<boolean>("realtime_save_chat_file", {
      workspaceId,
      attachmentId,
      fileName,
    });
  }

  async listChatReactions(
    workspaceId: string,
    messageIds: string[],
  ): Promise<ChatReactionsByMessage> {
    if (!isTauriRuntime()) {
      return {};
    }
    return invoke<ChatReactionsByMessage>("realtime_list_chat_reactions", {
      workspaceId,
      messageIds,
    });
  }

  async setChatReaction(
    workspaceId: string,
    messageId: string,
    emoji: string,
    active: boolean,
  ): Promise<ChatReaction[]> {
    if (!isTauriRuntime()) {
      throw new Error("데스크톱 앱에서만 사용할 수 있습니다.");
    }
    return invoke<ChatReaction[]>("realtime_set_chat_reaction", {
      workspaceId,
      messageId,
      emoji,
      active,
    });
  }

  async editChatMessage(
    workspaceId: string,
    messageId: string,
    body: string,
  ): Promise<ChatMessageRecord> {
    if (!isTauriRuntime()) {
      throw new Error("데스크톱 앱에서만 사용할 수 있습니다.");
    }
    return invoke<ChatMessageRecord>("edit_workspace_chat_message", {
      workspaceId,
      messageId,
      body,
    });
  }

  async deleteChatMessage(
    workspaceId: string,
    messageId: string,
  ): Promise<ChatMessageDeletedEvent> {
    if (!isTauriRuntime()) {
      throw new Error("데스크톱 앱에서만 사용할 수 있습니다.");
    }
    return invoke<ChatMessageDeletedEvent>("delete_workspace_chat_message", {
      workspaceId,
      messageId,
    });
  }

  async sendTypingIndicator(
    workspaceId: string,
    isTyping: boolean,
  ): Promise<void> {
    if (!isTauriRuntime()) {
      return;
    }
    await invoke<void>("send_workspace_chat_typing", {
      workspaceId,
      isTyping,
    });
  }

  async listPresence(): Promise<PresenceUser[]> {
    if (!isTauriRuntime()) {
      return [];
    }
    return invoke<PresenceUser[]>("list_realtime_presence");
  }

  async listChatParticipants(
    workspaceId: string,
  ): Promise<ChatParticipantRecord[]> {
    if (!isTauriRuntime()) {
      return [];
    }
    return invoke<ChatParticipantRecord[]>("list_workspace_chat_participants", {
      workspaceId,
    });
  }

  async openChatWindow(workspaceId: string, title?: string, transferId?: string): Promise<void> {
    if (!isTauriRuntime()) {
      throw new Error("데스크톱 앱에서만 사용할 수 있습니다.");
    }
    await invoke<void>("open_chat_window", {
      workspaceId,
      title: title ?? null,
      transferId: transferId ?? null,
    });
  }

  async focusChatWindow(workspaceId: string): Promise<boolean> {
    if (!isTauriRuntime()) return false;
    return invoke<boolean>("focus_chat_window", { workspaceId });
  }

  async abortChatWindow(workspaceId: string, transferId: string): Promise<void> {
    await invoke<void>("abort_chat_window", { workspaceId, transferId });
  }

  async chatWindowDraft<T>(scope: ChatDraftScope, operation: DraftOperation): Promise<T> {
    if (!isTauriRuntime()) throw new Error("데스크톱 앱에서만 사용할 수 있습니다.");
    return invoke<T>("chat_window_draft", { ...scope, operation });
  }

  async onChatWindowClose(saveDraft: () => Promise<boolean>): Promise<Unlisten> {
    if (!isTauriRuntime()) return () => undefined;
    const appWindow = getCurrentWindow();
    let closing = false;
    return appWindow.onCloseRequested(async event => {
      event.preventDefault();
      if (closing) return;
      closing = true;
      try {
        if (await saveDraft()) await appWindow.destroy();
      } catch (error) {
        // Failed native close leaves the still-editable draft in its window.
        console.warn("Could not close the detached chat window", error);
      } finally {
        closing = false;
      }
    });
  }

  async setChatWindowAlwaysOnTop(alwaysOnTop: boolean): Promise<void> {
    if (!isTauriRuntime()) {
      return;
    }
    await invoke<void>("set_chat_window_always_on_top", {
      alwaysOnTop,
    });
  }

  async markChatRead(
    workspaceId: string,
    lastReadMessageId: string,
    lastReadAt?: string,
  ): Promise<void> {
    if (!isTauriRuntime()) {
      return;
    }
    await invoke<void>("mark_workspace_chat_read", {
      workspaceId,
      lastReadMessageId,
      lastReadAt: lastReadAt ?? null,
    });
  }

  async listUnreadCounts(): Promise<Record<string, number>> {
    if (!isTauriRuntime()) {
      return {};
    }
    return invoke<Record<string, number>>("list_workspace_chat_unread_counts");
  }

  async onStatus(
    listener: (status: RealtimeStatus) => void,
  ): Promise<Unlisten> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listen<RealtimeStatus>(REALTIME_STATUS_EVENT, (event) => {
      listener(event.payload);
    });
  }

  async onPrNotification(
    listener: (notification: PrNotificationEvent) => void,
  ): Promise<Unlisten> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listen<PrNotificationEvent>(
      REALTIME_PR_NOTIFICATION_EVENT,
      (event) => {
        listener(event.payload);
      },
    );
  }

  async onChatMessage(
    listener: (message: ChatMessageRecord) => void,
  ): Promise<Unlisten> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listen<ChatMessageRecord>(REALTIME_CHAT_MESSAGE_EVENT, (event) => {
      listener(event.payload);
    });
  }

  async onPresence(
    listener: (users: PresenceUser[]) => void,
  ): Promise<Unlisten> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listen<PresenceUser[]>(REALTIME_PRESENCE_EVENT, (event) => {
      listener(event.payload);
    });
  }

  async onTyping(
    listener: (event: ChatTypingEvent) => void,
  ): Promise<Unlisten> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listen<ChatTypingEvent>(REALTIME_TYPING_EVENT, (event) => {
      listener(event.payload);
    });
  }

  async onChatUpdated(
    listener: (message: ChatMessageRecord) => void,
  ): Promise<Unlisten> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listen<ChatMessageRecord>(REALTIME_CHAT_UPDATED_EVENT, (event) => {
      listener(event.payload);
    });
  }

  async onChatDeleted(
    listener: (event: ChatMessageDeletedEvent) => void,
  ): Promise<Unlisten> {
    if (!isTauriRuntime()) {
      return () => {};
    }
    return listen<ChatMessageDeletedEvent>(
      REALTIME_CHAT_DELETED_EVENT,
      (event) => {
        listener(event.payload);
      },
    );
  }
}

export const sharedRealtimeHubGateway: RealtimeHubGateway =
  new TauriRealtimeHubGateway();

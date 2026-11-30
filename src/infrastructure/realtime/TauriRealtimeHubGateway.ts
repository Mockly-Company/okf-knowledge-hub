import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  RealtimeHubGateway,
  Unlisten,
} from "@/features/realtime/RealtimeHubGateway";
import type {
  ChatHistoryPage,
  ChatMessageRecord,
  PrNotificationEvent,
  PublishSharedWorkspaceInput,
  RealtimeStatus,
  SharedWorkspaceRecord,
} from "@/features/realtime/model";

const REALTIME_STATUS_EVENT = "realtime:status";
const REALTIME_PR_NOTIFICATION_EVENT = "realtime:pr-notification";
const REALTIME_CHAT_MESSAGE_EVENT = "realtime:chat-message";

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

  async sendChatMessage(
    workspaceId: string,
    body: string,
  ): Promise<ChatMessageRecord> {
    if (!isTauriRuntime()) {
      throw new Error("데스크톱 앱에서만 사용할 수 있습니다.");
    }
    return invoke<ChatMessageRecord>("send_workspace_chat_message", {
      workspaceId,
      body,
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
}

export const sharedRealtimeHubGateway: RealtimeHubGateway =
  new TauriRealtimeHubGateway();

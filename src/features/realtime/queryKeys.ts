export const realtimeKeys = {
  all: ["realtime"] as const,
  status: ["realtime", "status"] as const,
  sharedWorkspaces: ["realtime", "sharedWorkspaces"] as const,
  notifications: ["realtime", "notifications"] as const,
  unreadCounts: ["realtime", "unreadCounts"] as const,
  chat: (workspaceId: string) => ["realtime", "chat", workspaceId] as const,
};

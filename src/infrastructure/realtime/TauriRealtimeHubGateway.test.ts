import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TauriRealtimeHubGateway } from "./TauriRealtimeHubGateway";

describe("TauriRealtimeHubGateway chat commands", () => {
  const gateway = new TauriRealtimeHubGateway();

  afterEach(clearMocks);

  it("uploads a named file through the desktop IPC boundary", async () => {
    const file = {
      id: "att-1",
      fileName: "notes.txt",
      mimeType: "application/octet-stream",
      width: 0,
      height: 0,
      sizeBytes: 4,
    };
    const ipc = vi.fn(() => file);
    mockIPC(ipc);

    await expect(
      gateway.uploadChatFile("wk-1", "notes.txt", "dGVzdA=="),
    ).resolves.toEqual(file);
    expect(ipc).toHaveBeenCalledWith("realtime_upload_chat_file", {
      workspaceId: "wk-1",
      fileName: "notes.txt",
      dataBase64: "dGVzdA==",
    });
  });

  it("preserves a canceled desktop file save", async () => {
    const ipc = vi.fn(() => false);
    mockIPC(ipc);

    await expect(gateway.saveChatFile("wk-1", "att-1", "notes.txt")).resolves.toBe(false);
    expect(ipc).toHaveBeenCalledWith("realtime_save_chat_file", {
      workspaceId: "wk-1",
      attachmentId: "att-1",
      fileName: "notes.txt",
    });
  });

});

import { describe, expect, it, vi } from "vitest";
import { createWebCompanionGateways } from "./createWebCompanionGateways";
import { WebDocsRepositoryGateway } from "./WebDocsRepositoryGateway";
import { WebDocumentsGateway } from "./WebDocumentsGateway";
import { WebProjectBoardGateway } from "./WebProjectBoardGateway";
import { WebRealtimeHubGateway } from "./WebRealtimeHubGateway";
import {
  DEV_REALTIME_HUB_URL,
  OFFICIAL_REALTIME_HUB_URL,
  resolveDefaultWebHubUrl,
  WebSessionStore,
} from "./WebSessionStore";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function toBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

describe("Web companion gateways (PWA)", () => {
  it("authenticates via Worker Device Flow proxy, loads shared workspaces, syncs board, updates status, and reads Markdown + companion HTML docs", async () => {
    const graphqlCalls: Array<{ query: string; variables: Record<string, unknown> }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url.endsWith("/api/auth/github/device-code")) {
        return Response.json({
          deviceCode: "dev_code_1",
          userCode: "OKHB-2026",
          verificationUri: "https://github.com/login/device",
          expiresIn: 600,
          interval: 1,
        });
      }
      if (url.endsWith("/api/auth/github/device-token")) {
        return Response.json({
          status: "authorized",
          accessToken: "ghu_web_token",
          refreshToken: "ghr_web_refresh",
          expiresIn: 28800,
          refreshTokenExpiresIn: 15897600,
        });
      }
      if (url === "https://api.github.com/user") {
        return Response.json({
          id: 77,
          login: "mira",
          avatar_url: "https://avatars.githubusercontent.com/u/77",
        });
      }
      if (url.endsWith("/api/auth/exchange")) {
        return Response.json({
          sessionToken: "hub_jwt_session",
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
          installationIds: [9001],
        });
      }
      if (url.endsWith("/api/realtime/ws-ticket")) {
        return Response.json({
          ticket: "ws_ticket_short",
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        });
      }
      if (url.endsWith("/api/workspaces")) {
        return Response.json({
          workspaces: [
            {
              workspaceId: "ws-mobile-1",
              installationId: 9001,
              baseRepositoryId: "repo-docs",
              baseRepositoryFullName: "Acme/product-docs",
              name: "모바일 앱 프로젝트",
              docsRepositoryId: "repo-docs",
              docsRepositoryFullName: "Acme/product-docs",
              projectId: "PVT_1",
              projectOwner: "Acme",
              projectNumber: 3,
              projectTitle: "Acme Roadmap",
              projectScope: "organization",
              updatedByLogin: "mira",
              updatedAt: "2026-12-01T10:00:00Z",
            },
          ],
        });
      }
      if (url.includes("/api/notifications")) {
        return Response.json({
          notifications: [
            {
              id: "notif-1",
              deliveryId: "del-1",
              installationId: 9001,
              repositoryId: "repo-docs",
              repositoryFullName: "Acme/product-docs",
              prNumber: 42,
              action: "opened",
              title: "모바일 PWA PRD 추가",
              url: "https://github.com/Acme/product-docs/pull/42",
              authorLogin: "mira",
              authorAvatarUrl: "https://avatars.githubusercontent.com/u/77",
              isDraft: false,
              createdAt: "2026-12-01T10:05:00Z",
            },
          ],
        });
      }
      if (url === "https://api.github.com/graphql") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          query: string;
          variables: Record<string, unknown>;
        };
        graphqlCalls.push(parsed);
        if (parsed.query.includes("updateProjectV2ItemFieldValue")) {
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_1" } } },
          });
        }
        if (parsed.query.includes("fields(first:50)")) {
          return Response.json({
            data: {
              organization: {
                projectV2: {
                  id: "PVT_1",
                  title: "Acme Roadmap",
                  fields: {
                    nodes: [
                      {
                        __typename: "ProjectV2SingleSelectField",
                        id: "FIELD_STATUS",
                        name: "Status",
                        options: [
                          { id: "OPT_READY", name: "Ready" },
                          { id: "OPT_IN_PROGRESS", name: "In progress" },
                          { id: "OPT_DONE", name: "Done" },
                        ],
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        return Response.json({
          data: {
            organization: {
              projectV2: {
                id: "PVT_1",
                items: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "PVTI_1",
                      content: {
                        __typename: "Issue",
                        id: "I_1",
                        number: 10,
                        title: "[프론트엔드] 모바일 PWA 구현",
                        url: "https://github.com/Acme/app/issues/10",
                        body: "이전 단계: #9\n참고: docs/pwa-spec.md",
                        createdAt: "2026-12-01T08:00:00Z",
                        updatedAt: "2026-12-01T09:00:00Z",
                        repository: { nameWithOwner: "Acme/app" },
                        labels: { nodes: [{ name: "layer:frontend" }] },
                        assignees: {
                          nodes: [
                            {
                              login: "mira",
                              avatarUrl: "https://avatars.githubusercontent.com/u/77",
                              name: "Mira",
                            },
                          ],
                        },
                        subIssues: { nodes: [] },
                      },
                      fieldValues: {
                        nodes: [
                          {
                            __typename: "ProjectV2ItemFieldSingleSelectValue",
                            name: "Ready",
                            field: { name: "Status" },
                          },
                          {
                            __typename: "ProjectV2ItemFieldSingleSelectValue",
                            name: "작업",
                            field: { name: "타입" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        });
      }
      if (url === "https://api.github.com/repos/Acme/product-docs") {
        return Response.json({ default_branch: "main" });
      }
      if (url.includes("/repos/Acme/product-docs/git/trees/main")) {
        return Response.json({
          tree: [
            { path: "docs/pwa-spec.md", type: "blob", size: 128 },
            { path: "docs/pwa-spec.html", type: "blob", size: 256 },
          ],
        });
      }
      if (url.includes("/repos/Acme/product-docs/contents/docs/pwa-spec.md")) {
        const md = "---\ntitle: 모바일 PWA 명세\ntype: screen_spec\ndomain: mobile\n---\n\n# 모바일 PWA 명세\n\n## 하단 탭 바\n";
        return Response.json({ content: toBase64Utf8(md), size: md.length });
      }
      if (url.includes("/repos/Acme/product-docs/contents/docs/pwa-spec.html")) {
        const html = "<html><body><h1>모바일 PWA 명세</h1></body></html>";
        return Response.json({ content: toBase64Utf8(html), size: html.length });
      }
      if (url.includes("/repos/Acme/product-docs/commits")) {
        return Response.json([
          {
            sha: "abcdef1234567890",
            commit: {
              message: "docs: add mobile pwa spec",
              author: { name: "Mira", date: "2026-12-01T09:30:00Z" },
            },
          },
        ]);
      }

      return new Response(`Unhandled URL: ${url}`, { status: 404 });
    });

    const storage = createMemoryStorage();
    const gateways = createWebCompanionGateways({
      fetchImpl: fetchMock,
      storage,
      defaultHubUrl: "https://hub.example.workers.dev",
    });

    // Seed auth directly (simulating completed Device Flow)
    gateways.sessionStore.setAuth({
      accessToken: "ghu_web_token",
      refreshToken: "ghr_web_refresh",
      expiresAtMs: Date.now() + 3_600_000,
      user: {
        id: 77,
        login: "mira",
        avatarUrl: "https://avatars.githubusercontent.com/u/77",
      },
    });

    expect(await gateways.workspaceGateway.getAuthState()).toEqual({
      status: "authenticated",
      user: {
        id: 77,
        login: "mira",
        avatarUrl: "https://avatars.githubusercontent.com/u/77",
      },
    });

    // List shared workspaces -> active workspace
    const wsList = await gateways.docsRepositoryGateway.listWorkspaces!();
    expect(wsList.workspaces).toHaveLength(1);
    expect(wsList.activeWorkspaceId).toBe("ws-mobile-1");
    expect(wsList.workspaces[0]?.project?.owner).toBe("Acme");

    // Project Board sync & status update
    const board = await gateways.projectBoardGateway.syncProjectBoard();
    expect(board.issues).toHaveLength(1);
    expect(board.issues[0]).toMatchObject({
      number: 10,
      layer: "frontend",
      status: "ready",
      kind: "작업",
      dependsOn: 9,
      linkedDocPaths: ["docs/pwa-spec.md"],
    });

    await gateways.projectBoardGateway.updateBoardItem!({
      issueNumber: 10,
      repositoryFullName: "Acme/app",
      status: "in_progress",
    });
    expect(
      graphqlCalls.some(
        (c) =>
          c.query.includes("updateProjectV2ItemFieldValue") &&
          c.variables.optionId === "OPT_IN_PROGRESS",
      ),
    ).toBe(true);

    // Documents session + Markdown & companion HTML reading
    const docSession = await gateways.documentsGateway.startSession("req-1");
    expect(docSession.catalog.documents).toHaveLength(1);
    expect(docSession.catalog.documents[0]?.hasCompanionHtml).toBe(true);

    const docContent = await gateways.documentsGateway.readDocument(
      docSession.sessionId,
      "req-2",
      "docs/pwa-spec.md",
    );
    expect(docContent.summary.title).toBe("모바일 PWA 명세");
    expect(docContent.companionHtml?.html).toContain("<h1>모바일 PWA 명세</h1>");
    expect(docContent.tableOfContents.map((t) => t.title)).toEqual([
      "모바일 PWA 명세",
      "하단 탭 바",
    ]);

    // Personal Dashboard combines board tasks + realtime PR notifications
    const dashboard = await gateways.personalDashboardGateway.getPersonalDashboard();
    expect(dashboard.viewerLogin).toBe("mira");
    expect(dashboard.tasks).toHaveLength(1);
    expect(dashboard.notifications).toHaveLength(1);
    expect(dashboard.notifications[0]?.prNumber).toBe(42);
  });

  it("connects WebRealtimeHubGateway via short-lived ws-ticket and dispatches live chat and presence frames", async () => {
    const createdSockets: Array<{
      url: string;
      readyState: number;
      OPEN: number;
      onmessage: ((ev: { data: string }) => void) | null;
      onclose: (() => void) | null;
      onerror: (() => void) | null;
      sent: string[];
      send(data: string): void;
      close(): void;
    }> = [];

    class FakeWebSocket {
      static readonly OPEN = 1;
      readonly OPEN = 1;
      readyState = 1;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      sent: string[] = [];

      constructor(public readonly url: string) {
        createdSockets.push(this);
      }

      send(data: string): void {
        this.sent.push(data);
      }

      close(): void {
        this.readyState = 3;
      }
    }

    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/auth/exchange")) {
        return Response.json({
          sessionToken: "jwt-1",
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
          installationIds: [501],
        });
      }
      if (url.endsWith("/api/realtime/ws-ticket")) {
        return Response.json({
          ticket: "ws-ticket-xyz",
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        });
      }
      if (url.endsWith("/api/workspaces")) {
        return Response.json({ workspaces: [] });
      }
      return new Response("Not found", { status: 404 });
    });

    const session = new WebSessionStore({
      fetchImpl: fetchMock,
      storage: createMemoryStorage(),
      defaultHubUrl: "https://hub.example.workers.dev",
    });
    session.setAuth({
      accessToken: "ghu_1",
      refreshToken: null,
      expiresAtMs: Date.now() + 3_600_000,
      user: { id: 1, login: "alice", avatarUrl: "" },
    });

    const gateway = new WebRealtimeHubGateway(
      session,
      FakeWebSocket as unknown as typeof WebSocket,
    );

    const receivedChat: string[] = [];
    const receivedPresence: string[][] = [];
    await gateway.onChatMessage((msg) => receivedChat.push(msg.body));
    await gateway.onPresence((users) =>
      receivedPresence.push(users.map((u) => u.login)),
    );

    const status = await gateway.reconnect();
    expect(status.state).toBe("connected");
    expect(createdSockets).toHaveLength(1);
    expect(createdSockets[0]?.url).toBe(
      "wss://hub.example.workers.dev/api/realtime/ws?installationId=501&ticket=ws-ticket-xyz",
    );

    createdSockets[0]?.onmessage?.({
      data: JSON.stringify({
        type: "presence",
        installationId: 501,
        onlineUsers: [{ userId: 2, login: "bob", avatarUrl: "" }],
      }),
    });
    createdSockets[0]?.onmessage?.({
      data: JSON.stringify({
        type: "chat_message",
        message: {
          id: "m-1",
          workspaceId: "ws-1",
          installationId: 501,
          authorId: 2,
          authorLogin: "bob",
          authorAvatarUrl: "",
          body: "모바일에서 잘 보이나요?",
          createdAt: "2026-12-01T10:10:00Z",
          mentions: [],
          attachments: [],
        },
      }),
    });

    expect(receivedPresence).toEqual([["bob"]]);
    expect(receivedChat).toEqual(["모바일에서 잘 보이나요?"]);
  });

  it("selects dev or prod realtime hub URL based on Vite mode when not served on HTTPS", () => {
    expect(resolveDefaultWebHubUrl(true)).toBe(DEV_REALTIME_HUB_URL);
    expect(resolveDefaultWebHubUrl(false)).toBe(OFFICIAL_REALTIME_HUB_URL);
  });

  it("uploads chat files and manages emoji reactions via WebRealtimeHubGateway", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body });

      if (url.endsWith("/api/auth/exchange")) {
        return Response.json({
          sessionToken: "hub-jwt",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          installationIds: [501],
        });
      }
      if (url.endsWith("/api/workspaces")) {
        return Response.json({ workspaces: [] });
      }
      if (url.includes("/chat/attachments?") && method === "POST") {
        return Response.json({
          attachment: {
            id: "file-12345678",
            fileName: "report.pdf",
            mimeType: "application/octet-stream",
            width: 0,
            height: 0,
            sizeBytes: 3,
          },
        });
      }
      if (url.includes("/chat/reactions?") && method === "GET") {
        return Response.json({
          reactionsByMessage: {
            "m-1": [{ emoji: "👍", count: 2, reactedByMe: true }],
          },
        });
      }
      if (url.endsWith("/chat/reactions") && method === "POST") {
        return Response.json({
          reactions: [{ emoji: "🎉", count: 1, reactedByMe: true }],
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const session = new WebSessionStore({
      fetchImpl: fetchMock,
      storage: createMemoryStorage(),
      defaultHubUrl: "https://hub.example.workers.dev",
    });
    session.setAuth({
      accessToken: "ghu_test",
      refreshToken: null,
      expiresAtMs: Date.now() + 3_600_000,
      user: { id: 1, login: "alice", avatarUrl: "" },
    });

    const gateway = new WebRealtimeHubGateway(session);
    const attachment = await gateway.uploadChatFile("ws-1", "report.pdf", toBase64Utf8("abc"));
    expect(attachment.id).toBe("file-12345678");
    expect(attachment.fileName).toBe("report.pdf");

    const listed = await gateway.listChatReactions("ws-1", ["m-1"]);
    expect(listed["m-1"]).toEqual([{ emoji: "👍", count: 2, reactedByMe: true }]);

    const updated = await gateway.setChatReaction("ws-1", "m-1", "🎉", true);
    expect(updated).toEqual([{ emoji: "🎉", count: 1, reactedByMe: true }]);
    expect(calls.some((c) => c.url.includes("fileName=report.pdf"))).toBe(true);
  });

  it("marks realtime status as error when /api/realtime/ws-ticket fails during reconnect", async () => {
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/auth/exchange")) {
        return Response.json({
          sessionToken: "hub_jwt_1",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          installationIds: [901],
        });
      }
      if (url.endsWith("/api/workspaces")) {
        return Response.json({ workspaces: [] });
      }
      if (url.endsWith("/api/realtime/ws-ticket")) {
        return new Response("ticket failure", { status: 500 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const session = new WebSessionStore({
      fetchImpl: fetchMock,
      storage: createMemoryStorage(),
      defaultHubUrl: "https://hub.example.workers.dev",
    });
    session.setAuth({
      accessToken: "ghu_test",
      refreshToken: null,
      expiresAtMs: Date.now() + 3_600_000,
      user: { id: 1, login: "alice", avatarUrl: "" },
    });

    const FakeWs = vi.fn() as unknown as typeof WebSocket;
    const gateway = new WebRealtimeHubGateway(session, FakeWs);
    try {
      const status = await gateway.reconnect();
      expect(status.state).toBe("error");
      expect(status.lastError).toContain("500");
      expect(FakeWs).not.toHaveBeenCalled();
    } finally {
      session.clearAuth();
    }
  });

  it("evicts LRU image blob URLs past cache cap and revokes them on sign-out", async () => {
    let seq = 0;
    const createSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:mock-${++seq}`);
    const revokeSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);

    try {
      const fetchMock: typeof fetch = vi.fn(async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/api/auth/exchange")) {
          return Response.json({
            sessionToken: "hub_jwt_1",
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            installationIds: [77],
          });
        }
        if (url.includes("/chat/attachments/")) {
          return new Response(new Blob(["img"], { type: "image/png" }), {
            status: 200,
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });
      const session = new WebSessionStore({
        fetchImpl: fetchMock,
        storage: createMemoryStorage(),
        defaultHubUrl: "https://hub.example.workers.dev",
      });
      session.setAuth({
        accessToken: "ghu_test",
        refreshToken: null,
        expiresAtMs: Date.now() + 3_600_000,
        user: { id: 1, login: "alice", avatarUrl: "" },
      });
      session.setSharedWorkspaces([
        {
          workspaceId: "ws-1",
          installationId: 77,
          baseRepositoryId: "repo-1",
          baseRepositoryFullName: "acme/docs",
          name: "Workspace 1",
          docsRepositoryId: "repo-1",
          docsRepositoryFullName: "acme/docs",
          projectId: "PVT_1",
          projectOwner: "acme",
          projectNumber: 1,
          projectTitle: "Roadmap",
          projectScope: "organization",
          updatedAt: "2026-12-01T00:00:00Z",
          updatedByLogin: "alice",
        },
      ]);

      const gateway = new WebRealtimeHubGateway(session);
      for (let i = 1; i <= 51; i += 1) {
        await gateway.getChatImageDataUrl("ws-1", `att-${i}`);
      }
      expect(createSpy).toHaveBeenCalledTimes(51);
      expect(revokeSpy).toHaveBeenCalledWith("blob:mock-1");

      session.clearAuth();
      expect(revokeSpy).toHaveBeenCalledWith("blob:mock-51");
      expect(revokeSpy).toHaveBeenCalledTimes(51);
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it("disambiguates same issue numbers across multiple repositories in project board lookup", async () => {
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://api.github.com/graphql") {
        return Response.json({
          data: {
            organization: {
              projectV2: {
                id: "PVT_multi",
                title: "Multi Repo Board",
                fields: { nodes: [] },
                items: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "PVTI_a",
                      content: {
                        __typename: "Issue",
                        id: "I_a",
                        number: 10,
                        title: "Issue 10 in Repo A",
                        url: "https://github.com/acme/repo-a/issues/10",
                        body: "Body A",
                        repository: { nameWithOwner: "acme/repo-a" },
                        assignees: { nodes: [] },
                        labels: { nodes: [] },
                        subIssues: { nodes: [] },
                      },
                      fieldValues: { nodes: [] },
                    },
                    {
                      id: "PVTI_b",
                      content: {
                        __typename: "Issue",
                        id: "I_b",
                        number: 10,
                        title: "Issue 10 in Repo B",
                        url: "https://github.com/acme/repo-b/issues/10",
                        body: "Body B",
                        repository: { nameWithOwner: "acme/repo-b" },
                        assignees: { nodes: [] },
                        labels: { nodes: [] },
                        subIssues: { nodes: [] },
                      },
                      fieldValues: { nodes: [] },
                    },
                  ],
                },
              },
            },
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const session = new WebSessionStore({
      fetchImpl: fetchMock,
      storage: createMemoryStorage(),
      defaultHubUrl: "https://hub.example.workers.dev",
    });
    session.setAuth({
      accessToken: "ghu_test",
      refreshToken: null,
      expiresAtMs: Date.now() + 3_600_000,
      user: { id: 1, login: "alice", avatarUrl: "" },
    });
    session.setSharedWorkspaces([
      {
        workspaceId: "ws-1",
        installationId: 77,
        baseRepositoryId: "repo-1",
        baseRepositoryFullName: "acme/docs",
        name: "Workspace 1",
        docsRepositoryId: "repo-1",
        docsRepositoryFullName: "acme/docs",
        projectId: "PVT_multi",
        projectOwner: "acme",
        projectNumber: 1,
        projectTitle: "Multi Repo Board",
        projectScope: "organization",
        updatedAt: "2026-12-01T00:00:00Z",
        updatedByLogin: "alice",
      },
    ]);
    session.setActiveWorkspaceId("ws-1");

    const gateway = new WebProjectBoardGateway(session);
    await expect(gateway.getIssueDetail(10)).rejects.toThrow("여러 저장소");

    const detailA = await gateway.getIssueDetail(10, "acme/repo-a");
    expect(detailA.title).toBe("Issue 10 in Repo A");
    expect(detailA.repositoryFullName).toBe("acme/repo-a");

    const detailB = await gateway.getIssueDetail(10, "acme/repo-b");
    expect(detailB.title).toBe("Issue 10 in Repo B");
    expect(detailB.repositoryFullName).toBe("acme/repo-b");
  });

  it("loads shared workspace GitHub projects on cold start and refreshes stale workspace caches", async () => {
    let apiWorkspacesCalls = 0;
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/auth/exchange")) {
        return Response.json({
          sessionToken: "hub_jwt_1",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          installationIds: [55],
        });
      }
      if (url.endsWith("/api/workspaces")) {
        apiWorkspacesCalls += 1;
        return Response.json({
          workspaces: [
            {
              workspaceId: "ws-team",
              installationId: 55,
              baseRepositoryId: "repo-team",
              baseRepositoryFullName: "acme/docs",
              name: "Team Workspace",
              docsRepositoryId: "repo-team",
              docsRepositoryFullName: "acme/docs",
              projectId: "PVT_12",
              projectOwner: "acme",
              projectNumber: 12,
              projectTitle: "Team Roadmap",
              projectScope: "organization",
              updatedAt: "2026-12-02T00:00:00Z",
              updatedByLogin: "teammate",
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const session = new WebSessionStore({
      fetchImpl: fetchMock,
      storage: createMemoryStorage(),
      defaultHubUrl: "https://hub.example.workers.dev",
    });
    session.setAuth({
      accessToken: "ghu_test",
      refreshToken: null,
      expiresAtMs: Date.now() + 3_600_000,
      user: { id: 1, login: "alice", avatarUrl: "" },
    });

    const realtime = new WebRealtimeHubGateway(session);
    const boardGateway = new WebProjectBoardGateway(session, () =>
      realtime.listSharedWorkspaces(),
    );

    const linkedProjects = await boardGateway.listLinkedProjects();
    expect(linkedProjects).toEqual([
      {
        id: "PVT_12",
        owner: "acme",
        number: 12,
        title: "Team Roadmap",
        scope: "organization",
      },
    ]);
    expect(apiWorkspacesCalls).toBe(1);

    // Even if session has stale cached workspaces without project info, listWorkspaces refreshes from Worker.
    session.setSharedWorkspaces([
      {
        workspaceId: "ws-stale",
        installationId: 55,
        baseRepositoryId: "repo-old",
        baseRepositoryFullName: "acme/old",
        name: "Old Workspace",
        docsRepositoryId: "repo-old",
        docsRepositoryFullName: "acme/old",
        projectOwner: null,
        projectNumber: null,
        projectTitle: null,
        updatedAt: "2026-11-01T00:00:00Z",
        updatedByLogin: "alice",
      },
    ]);
    const docsRepoGateway = new WebDocsRepositoryGateway(session, realtime);
    const refreshed = await docsRepoGateway.listWorkspaces();
    expect(apiWorkspacesCalls).toBe(2);
    expect(refreshed.workspaces).toHaveLength(1);
    expect(refreshed.workspaces[0]?.project?.number).toBe(12);
  });

  it("paginates document history across multiple pages using cursor", async () => {
    const requestedUrls: string[] = [];
    const page1Commits = Array.from({ length: 21 }, (_, idx) => ({
      sha: `sha-${idx + 1}`,
      commit: {
        message: `Commit ${idx + 1}`,
        author: { name: "Alice", date: "2026-12-01T00:00:00Z" },
      },
    }));
    const page2Commits = [
      page1Commits[19], // boundary commit returned by GitHub ?sha=sha-20
      {
        sha: "sha-21",
        commit: {
          message: "Commit 21",
          author: { name: "Alice", date: "2026-11-30T00:00:00Z" },
        },
      },
    ];

    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      if (url === "https://api.github.com/repos/acme/docs") {
        return Response.json({ default_branch: "main" });
      }
      if (url.includes("git/trees/main")) {
        return Response.json({
          tree: [{ path: "docs/spec.md", type: "blob", sha: "blob-1" }],
          truncated: false,
        });
      }
      if (url.includes("/commits?") && url.includes("sha=main")) {
        return Response.json(page1Commits);
      }
      if (url.includes("/commits?") && url.includes("sha=sha-20")) {
        return Response.json(page2Commits);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const session = new WebSessionStore({
      fetchImpl: fetchMock,
      storage: createMemoryStorage(),
      defaultHubUrl: "https://hub.example.workers.dev",
    });
    session.setAuth({
      accessToken: "ghu_test",
      refreshToken: null,
      expiresAtMs: Date.now() + 3_600_000,
      user: { id: 1, login: "alice", avatarUrl: "" },
    });
    session.setSharedWorkspaces([
      {
        workspaceId: "ws-1",
        installationId: 77,
        baseRepositoryId: "repo-docs",
        baseRepositoryFullName: "acme/docs",
        name: "Docs Workspace",
        docsRepositoryId: "repo-docs",
        docsRepositoryFullName: "acme/docs",
        projectOwner: null,
        projectNumber: null,
        projectTitle: null,
        updatedAt: "2026-12-01T00:00:00Z",
        updatedByLogin: "alice",
      },
    ]);
    session.setActiveWorkspaceId("ws-1");

    const docsGateway = new WebDocumentsGateway(session);
    const snapshot = await docsGateway.startSession("req-1");

    const firstPage = await docsGateway.listDocumentHistory(
      snapshot.sessionId,
      "docs/spec.md",
      null,
    );
    expect(firstPage.items).toHaveLength(20);
    expect(firstPage.items[0]?.commitOid).toBe("sha-1");
    expect(firstPage.items[19]?.commitOid).toBe("sha-20");
    expect(firstPage.nextCursor).toEqual({
      beforeCommitOid: "sha-20",
      trackedPath: "docs/spec.md",
    });

    const secondPage = await docsGateway.listDocumentHistory(
      snapshot.sessionId,
      "docs/spec.md",
      firstPage.nextCursor,
    );
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.items[0]?.commitOid).toBe("sha-21");
    expect(secondPage.nextCursor).toBeNull();
    expect(requestedUrls.some((u) => u.includes("sha=sha-20&per_page=22"))).toBe(
      true,
    );
  });

  it("lists open organization and personal GitHub Projects v2 via GraphQL with owner filter and shared fallback", async () => {
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://api.github.com/graphql") {
        return Response.json({
          data: {
            viewer: {
              login: "alice",
              organizations: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    login: "Mockly-Company",
                    projectsV2: {
                      pageInfo: { hasNextPage: true },
                      nodes: [
                        {
                          id: "PVT_org_open",
                          number: 1,
                          title: "Mockly Hub",
                          closed: false,
                        },
                        {
                          id: "PVT_org_closed",
                          number: 2,
                          title: "Archived Board",
                          closed: true,
                        },
                        {
                          id: "",
                          number: 3,
                          title: "Invalid Id",
                          closed: false,
                        },
                      ],
                    },
                  },
                ],
              },
              projectsV2: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  {
                    id: "PVT_user_open",
                    number: 7,
                    title: "Personal Notes",
                    closed: false,
                  },
                ],
              },
            },
          },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const session = new WebSessionStore({
      fetchImpl: fetchMock,
      storage: createMemoryStorage(),
      defaultHubUrl: "https://hub.example.workers.dev",
    });

    const boardGateway = new WebProjectBoardGateway(session);
    // Unauthenticated returns empty without network call.
    await expect(boardGateway.listGithubProjects()).resolves.toEqual({
      projects: [],
      truncated: false,
    });

    session.setAuth({
      accessToken: "ghu_test",
      refreshToken: null,
      expiresAtMs: Date.now() + 3_600_000,
      user: { id: 1, login: "alice", avatarUrl: "" },
    });
    session.setSharedWorkspaces([
      {
        workspaceId: "ws-extra",
        installationId: 55,
        baseRepositoryId: "repo-extra",
        baseRepositoryFullName: "other-org/docs",
        name: "Other Org Docs",
        docsRepositoryId: "repo-extra",
        docsRepositoryFullName: "other-org/docs",
        projectId: "PVT_shared_only",
        projectOwner: "other-org",
        projectNumber: 9,
        projectTitle: "External Board",
        projectScope: "organization",
        updatedAt: "2026-12-02T00:00:00Z",
        updatedByLogin: "teammate",
      },
    ]);

    const all = await boardGateway.listGithubProjects();
    expect(all.truncated).toBe(true);
    expect(all.projects).toEqual([
      {
        id: "PVT_org_open",
        owner: "Mockly-Company",
        number: 1,
        title: "Mockly Hub",
        scope: "organization",
      },
      {
        id: "PVT_user_open",
        owner: "alice",
        number: 7,
        title: "Personal Notes",
        scope: "user",
      },
      {
        id: "PVT_shared_only",
        owner: "other-org",
        number: 9,
        title: "External Board",
        scope: "organization",
      },
    ]);

    const filtered = await boardGateway.listGithubProjects("mockly-company");
    expect(filtered.projects).toEqual([
      {
        id: "PVT_org_open",
        owner: "Mockly-Company",
        number: 1,
        title: "Mockly Hub",
        scope: "organization",
      },
    ]);
  });

  it("syncs WebSessionStore shared workspaces cache on publishSharedWorkspace and deleteSharedWorkspace", async () => {
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "https://hub.example.workers.dev/api/auth/exchange") {
        return Response.json({
          sessionToken: "jwt-1",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          installationIds: [99],
        });
      }
      if (
        url === "https://hub.example.workers.dev/api/workspaces" &&
        method === "GET"
      ) {
        return Response.json({ workspaces: [] });
      }
      if (
        url === "https://hub.example.workers.dev/api/workspaces/ws-new" &&
        method === "PUT"
      ) {
        return Response.json({
          workspace: {
            workspaceId: "ws-new",
            installationId: 99,
            baseRepositoryId: "repo-1",
            baseRepositoryFullName: "Mockly-Company/hub-knowledge",
            name: "OkHub 정식",
            docsRepositoryId: "repo-1",
            docsRepositoryFullName: "Mockly-Company/hub-knowledge",
            projectId: "PVT_1",
            projectOwner: "Mockly-Company",
            projectNumber: 1,
            projectTitle: "OkHub Board",
            projectScope: "organization",
            updatedAt: "2026-12-02T00:00:00Z",
            updatedByLogin: "alice",
          },
        });
      }
      if (
        url === "https://hub.example.workers.dev/api/workspaces/ws-new" &&
        method === "DELETE"
      ) {
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    const session = new WebSessionStore({
      fetchImpl: fetchMock,
      storage: createMemoryStorage(),
      defaultHubUrl: "https://hub.example.workers.dev",
    });
    session.setAuth({
      accessToken: "ghu_test",
      refreshToken: null,
      expiresAtMs: Date.now() + 3_600_000,
      user: { id: 1, login: "alice", avatarUrl: "" },
    });

    const realtime = new WebRealtimeHubGateway(session);
    await realtime.publishSharedWorkspace({
      workspaceId: "ws-new",
      baseRepositoryId: "repo-1",
      baseRepositoryFullName: "Mockly-Company/hub-knowledge",
      name: "OkHub 정식",
      docsRepositoryId: "repo-1",
      docsRepositoryFullName: "Mockly-Company/hub-knowledge",
      projectId: "PVT_1",
      projectOwner: "Mockly-Company",
      projectNumber: 1,
      projectTitle: "OkHub Board",
      projectScope: "organization",
    });
    expect(session.getSharedWorkspaces().map((w) => w.workspaceId)).toEqual([
      "ws-new",
    ]);

    await realtime.deleteSharedWorkspace("ws-new");
    expect(session.getSharedWorkspaces()).toEqual([]);
  });
});

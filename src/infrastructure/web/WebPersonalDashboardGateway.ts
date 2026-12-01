import type {
  GetPersonalDashboardOptions,
  PersonalDashboardGateway,
} from "@/features/dashboard/PersonalDashboardGateway";
import type {
  DashboardNotificationItem,
  DashboardTaskItem,
  DashboardWorkspaceFailure,
  PersonalDashboardResult,
} from "@/features/dashboard/model";
import type { BoardAssignee, BoardIssue } from "@/features/project-board/model";
import type { WebProjectBoardGateway } from "./WebProjectBoardGateway";
import type { WebRealtimeHubGateway } from "./WebRealtimeHubGateway";
import {
  sharedWorkspaceToHubWorkspace,
  type WebSessionStore,
} from "./WebSessionStore";

const LAST_SEEN_KEY = "okhub.web.dashboard-last-seen.v1";
const CHECKED_NOTIFS_KEY = "okhub.web.dashboard-checked-notifs.v1";

function flattenIssues(issues: BoardIssue[]): BoardIssue[] {
  const result: BoardIssue[] = [];
  const visit = (list: BoardIssue[]) => {
    for (const issue of list) {
      result.push(issue);
      if (issue.children.length > 0) {
        visit(issue.children);
      }
    }
  };
  visit(issues);
  return result;
}

function repoFromIssueUrl(url: string): string | null {
  const match = url.match(/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/\d+/i);
  return match ? match[1] : null;
}

export class WebPersonalDashboardGateway implements PersonalDashboardGateway {
  constructor(
    private readonly session: WebSessionStore,
    private readonly realtime: WebRealtimeHubGateway,
    private readonly projectBoard: WebProjectBoardGateway,
    private readonly storage: Storage | null = typeof localStorage !== "undefined"
      ? localStorage
      : null,
  ) {}

  private readCheckedIds(): Set<string> {
    try {
      const raw = this.storage?.getItem(CHECKED_NOTIFS_KEY);
      if (!raw) return new Set();
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed)
        ? new Set(parsed.filter((item): item is string => typeof item === "string"))
        : new Set();
    } catch {
      return new Set();
    }
  }

  private writeCheckedIds(ids: Set<string>): void {
    try {
      this.storage?.setItem(CHECKED_NOTIFS_KEY, JSON.stringify(Array.from(ids)));
    } catch {
      // ignore storage errors
    }
  }

  async getDashboardLastSeenAt(): Promise<string | null> {
    try {
      return this.storage?.getItem(LAST_SEEN_KEY) ?? null;
    } catch {
      return null;
    }
  }

  async markDashboardSeen(timestamp?: string | null): Promise<string> {
    const next = timestamp?.trim() || new Date().toISOString();
    try {
      this.storage?.setItem(LAST_SEEN_KEY, next);
    } catch {
      // ignore storage errors
    }
    return next;
  }

  async setDashboardNotificationChecked(
    notificationId: string,
    checked: boolean,
  ): Promise<void> {
    const set = this.readCheckedIds();
    if (checked) {
      set.add(notificationId);
    } else {
      set.delete(notificationId);
    }
    this.writeCheckedIds(set);
  }

  async getPersonalDashboard(
    options: GetPersonalDashboardOptions = {},
  ): Promise<PersonalDashboardResult> {
    const auth = this.session.getAuth();
    const fetchedAt = new Date().toISOString();
    const lastSeenAt = await this.getDashboardLastSeenAt();
    if (!auth) {
      return {
        viewerLogin: null,
        fetchedAt,
        lastSeenAt,
        assigneeOptions: [],
        tasks: [],
        unreadNewCount: 0,
        readyTaskCount: 0,
        notifications: [],
        unreadNotificationCount: 0,
        totalUnreadCount: 0,
        failures: [],
      };
    }

    let sharedWorkspaces = this.session.getSharedWorkspaces();
    if (sharedWorkspaces.length === 0 || options.forceSync) {
      try {
        sharedWorkspaces = await this.realtime.listSharedWorkspaces();
      } catch {
        // use existing shared workspaces
      }
    }

    const hubWorkspaces = sharedWorkspaces.map(sharedWorkspaceToHubWorkspace);
    const tasks: DashboardTaskItem[] = [];
    const failures: DashboardWorkspaceFailure[] = [];
    const assigneeMap = new Map<string, BoardAssignee>();
    const viewerLower = auth.user.login.toLowerCase();
    const filterLogin =
      options.assigneeFilter && options.assigneeFilter !== "all"
        ? options.assigneeFilter.toLowerCase()
        : options.assigneeFilter === "all"
          ? null
          : viewerLower;

    await Promise.all(
      hubWorkspaces.map(async (ws) => {
        if (!ws.project) return;
        if (options.retryWorkspaceId && options.retryWorkspaceId !== ws.id) {
          return;
        }
        try {
          const board = await this.projectBoard.fetchBoardForProject(ws.project);
          const allIssues = flattenIssues(board.issues);
          const statusByNumber = new Map<number, string>();
          for (const issue of allIssues) {
            statusByNumber.set(issue.number, issue.status);
            for (const a of issue.assignees ?? []) {
              if (!assigneeMap.has(a.login.toLowerCase())) {
                assigneeMap.set(a.login.toLowerCase(), a);
              }
            }
          }

          for (const issue of allIssues) {
            if (issue.status === "done") continue;
            const assignees = issue.assignees ?? [];
            if (
              filterLogin &&
              !assignees.some((a) => a.login.toLowerCase() === filterLogin)
            ) {
              continue;
            }
            const predecessorDone =
              !issue.dependsOn || statusByNumber.get(issue.dependsOn) === "done";
            const readyToStart =
              (issue.status === "backlog" || issue.status === "ready") &&
              predecessorDone;
            const isNew = Boolean(
              lastSeenAt &&
                issue.updatedAt &&
                issue.updatedAt > lastSeenAt,
            );
            tasks.push({
              workspaceId: ws.id,
              workspaceTitle: ws.title,
              projectOwner: ws.project.owner,
              projectNumber: ws.project.number,
              projectTitle: ws.project.title,
              repositoryFullName: repoFromIssueUrl(issue.url),
              issueNumber: issue.number,
              title: issue.title,
              url: issue.url,
              status: issue.status,
              layer: issue.layer,
              kind: issue.kind,
              dependsOn: issue.dependsOn ?? null,
              predecessorDone,
              readyToStart,
              isNew,
              assignees,
              createdAt: issue.createdAt ?? null,
              updatedAt: issue.updatedAt ?? null,
            });
          }
        } catch (error) {
          failures.push({
            workspaceId: ws.id,
            workspaceTitle: ws.title,
            scope: "board",
            message:
              error instanceof Error
                ? error.message
                : "프로젝트 보드를 불러오지 못했습니다.",
          });
        }
      }),
    );

    const checkedIds = this.readCheckedIds();
    const rawNotifications = await this.realtime
      .listNotifications(undefined, 50)
      .catch(() => []);
    const workspaceByRepo = new Map(
      hubWorkspaces
        .filter((w) => w.docsRepository?.fullName)
        .map((w) => [w.docsRepository!.fullName.toLowerCase(), w]),
    );

    const notifications: DashboardNotificationItem[] = rawNotifications.map(
      (n) => {
        const ws = workspaceByRepo.get(n.repositoryFullName.toLowerCase());
        const isMerged = n.action === "merged";
        const isNew = Boolean(!lastSeenAt || n.createdAt > lastSeenAt);
        return {
          id: n.id,
          workspaceId: ws?.id ?? hubWorkspaces[0]?.id ?? n.repositoryId,
          workspaceTitle: ws?.title ?? n.repositoryFullName,
          repositoryFullName: n.repositoryFullName,
          kind: isMerged ? "merged_doc" : "open_pr",
          prNumber: n.prNumber,
          title: n.title,
          summary: `${n.action} · #${n.prNumber}`,
          authorLogin: n.authorLogin,
          url: n.url,
          primaryDocPath: null,
          hasCompanionHtml: false,
          timestamp: n.createdAt,
          isNew,
          isChecked: checkedIds.has(n.id),
        };
      },
    );

    const unreadNewCount = tasks.filter((t) => t.isNew).length;
    const unreadNotificationCount = notifications.filter(
      (n) => n.isNew && !n.isChecked,
    ).length;

    return {
      viewerLogin: auth.user.login,
      fetchedAt,
      lastSeenAt,
      assigneeOptions: Array.from(assigneeMap.values()).sort((a, b) =>
        a.login.localeCompare(b.login),
      ),
      tasks,
      unreadNewCount,
      readyTaskCount: tasks.filter((t) => t.readyToStart).length,
      notifications,
      unreadNotificationCount,
      totalUnreadCount: unreadNewCount + unreadNotificationCount,
      failures,
    };
  }
}

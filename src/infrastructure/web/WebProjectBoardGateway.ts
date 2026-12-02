import type {
  ActiveProjectResult,
  BoardLinkedDocument,
  BoardSubIssueSummary,
  ProjectBoardGateway,
  ProjectBoardIssueDetail,
  UpdateBoardItemInput,
} from "@/features/project-board/ProjectBoardGateway";
import type {
  BoardAssignee,
  BoardIssue,
  BoardLayer,
  BoardStatus,
  ProjectBoard,
  ProjectList,
  ResolvedGithubProject,
  WorkspaceTeamAssignees,
  WorkspaceTeamAssigneesSnapshot,
} from "@/features/project-board/model";
import type { SharedWorkspaceRecord } from "@/features/realtime/model";
import {
  sharedWorkspaceToHubWorkspace,
  type WebSessionStore,
} from "./WebSessionStore";

interface RawProjectItemNode {
  id: string;
  content:
    | {
        __typename: "Issue";
        id: string;
        number: number;
        title: string;
        url: string;
        body?: string | null;
        createdAt?: string | null;
        updatedAt?: string | null;
        repository?: { nameWithOwner?: string | null } | null;
        labels?: { nodes?: Array<{ name?: string | null } | null> | null } | null;
        assignees?: {
          nodes?: Array<{
            login?: string | null;
            avatarUrl?: string | null;
            name?: string | null;
          } | null> | null;
        } | null;
        subIssues?: {
          nodes?: Array<{
            number?: number;
            title?: string;
            url?: string;
          } | null> | null;
        } | null;
      }
    | { __typename: string }
    | null;
  fieldValues?: {
    nodes?: Array<{
      __typename?: string;
      name?: string | null;
      field?: { name?: string | null } | null;
    } | null> | null;
  } | null;
}

interface ProjectSchemaField {
  id: string;
  name: string;
  options: Array<{ id: string; name: string }>;
}

interface ParsedItemMeta {
  itemId: string;
  issueNumber: number;
  repositoryFullName: string | null;
  body: string;
  priority: string | null;
  subIssues: BoardSubIssueSummary[];
  issue: BoardIssue;
}

const BOARD_ITEMS_QUERY = (root: "organization" | "user") => `
query($login:String!,$number:Int!,$after:String){
  ${root}(login:$login){
    projectV2(number:$number){
      id
      items(first:100,after:$after){
        pageInfo{ hasNextPage endCursor }
        nodes{
          id
          content{
            __typename
            ... on Issue{
              id
              number
              title
              url
              body
              createdAt
              updatedAt
              repository{ nameWithOwner }
              labels(first:50){ nodes{ name } }
              assignees(first:20){ nodes{ login avatarUrl name } }
              subIssues(first:50){ nodes{ number title url } }
            }
          }
          fieldValues(first:30){
            nodes{
              __typename
              ... on ProjectV2ItemFieldSingleSelectValue{
                name
                field{ ... on ProjectV2SingleSelectField{ name } }
              }
            }
          }
        }
      }
    }
  }
}
`;

const PROJECT_FIELDS_QUERY = (root: "organization" | "user") => `
query($login:String!,$number:Int!){
  ${root}(login:$login){
    projectV2(number:$number){
      id
      title
      fields(first:50){
        nodes{
          __typename
          ... on ProjectV2SingleSelectField{
            id
            name
            options{ id name }
          }
        }
      }
    }
  }
}
`;

const UPDATE_FIELD_MUTATION = `
mutation($projectId:ID!,$itemId:ID!,$fieldId:ID!,$optionId:String!){
  updateProjectV2ItemFieldValue(
    input:{
      projectId:$projectId
      itemId:$itemId
      fieldId:$fieldId
      value:{ singleSelectOptionId:$optionId }
    }
  ){
    projectV2Item{ id }
  }
}
`;

const LIST_GITHUB_PROJECTS_QUERY = `
query {
  viewer {
    login
    organizations(first: 20) {
      pageInfo { hasNextPage }
      nodes {
        login
        projectsV2(first: 100) {
          pageInfo { hasNextPage }
          nodes { id number title closed }
        }
      }
    }
    projectsV2(first: 100) {
      pageInfo { hasNextPage }
      nodes { id number title closed }
    }
  }
}
`;

interface RawProjectListNode {
  id?: string | null;
  number?: number | null;
  title?: string | null;
  closed?: boolean | null;
}

interface RawProjectsConnection {
  pageInfo?: { hasNextPage?: boolean | null } | null;
  nodes?: Array<RawProjectListNode | null> | null;
}

interface ListGithubProjectsQueryResult {
  viewer?: {
    login?: string | null;
    organizations?: {
      pageInfo?: { hasNextPage?: boolean | null } | null;
      nodes?: Array<{
        login?: string | null;
        projectsV2?: RawProjectsConnection | null;
      } | null> | null;
    } | null;
    projectsV2?: RawProjectsConnection | null;
  } | null;
}

export function parseDependsOnFromBody(body: string | null | undefined): number | null {
  if (!body) return null;
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    const match = trimmed.match(/^(?:이전\s*단계|depends-on)\s*:\s*#?(\d+)/i);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return null;
}

export function extractLinkedDocPaths(body: string | null | undefined): string[] {
  if (!body) return [];
  const seen = new Set<string>();
  const paths: string[] = [];
  const regex = /(?:docs\/[A-Za-z0-9가-힣._/-]+\.(?:md|html))/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(body)) !== null) {
    const normalized = match[0].replace(/\.html$/i, ".md");
    if (!seen.has(normalized)) {
      seen.add(normalized);
      paths.push(normalized);
    }
  }
  return paths;
}

function normalizeStatus(raw: string | null | undefined): BoardStatus {
  const key = (raw ?? "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  switch (key) {
    case "ready":
      return "ready";
    case "inprogress":
    case "진행중":
      return "in_progress";
    case "inreview":
    case "리뷰중":
    case "검토중":
      return "in_review";
    case "done":
    case "완료":
      return "done";
    case "backlog":
    default:
      return "backlog";
  }
}

function normalizeLayer(
  fieldValue: string | null | undefined,
  labels: string[],
): BoardLayer {
  const candidates = [fieldValue ?? "", ...labels];
  for (const raw of candidates) {
    const key = raw.trim().toLowerCase();
    if (key === "layer:planning" || key === "planning" || key === "기획") {
      return "planning";
    }
    if (key === "layer:design" || key === "design" || key === "디자인") {
      return "design";
    }
    if (
      key === "layer:frontend" ||
      key === "frontend" ||
      key === "프론트엔드" ||
      key === "프론트"
    ) {
      return "frontend";
    }
    if (key === "layer:backend" || key === "backend" || key === "백엔드") {
      return "backend";
    }
  }
  return "unassigned";
}

function statusToOptionKeywords(status: BoardStatus): string[] {
  switch (status) {
    case "backlog":
      return ["backlog", "백로그"];
    case "ready":
      return ["ready", "준비"];
    case "in_progress":
      return ["in progress", "inprogress", "진행 중", "진행중"];
    case "in_review":
      return ["in review", "inreview", "리뷰", "검토"];
    case "done":
      return ["done", "완료"];
  }
}

function layerToOptionKeywords(layer: BoardLayer): string[] {
  switch (layer) {
    case "planning":
      return ["기획", "planning"];
    case "design":
      return ["디자인", "design"];
    case "frontend":
      return ["프론트엔드", "프론트", "frontend"];
    case "backend":
      return ["백엔드", "backend"];
    case "unassigned":
      return ["미지정", "unassigned"];
  }
}

function findMatchingOption(
  field: ProjectSchemaField,
  keywords: string[],
): { id: string; name: string } | null {
  const normalizedKeywords = keywords.map((k) =>
    k.trim().toLowerCase().replace(/[\s_-]+/g, ""),
  );
  for (const option of field.options) {
    const key = option.name.trim().toLowerCase().replace(/[\s_-]+/g, "");
    if (normalizedKeywords.includes(key)) {
      return option;
    }
  }
  return null;
}

export class WebProjectBoardGateway implements ProjectBoardGateway {
  private cachedBoards = new Map<string, ProjectBoard>();
  private cachedItemMeta = new Map<string, Map<string, ParsedItemMeta>>();
  private cachedItemsByNumber = new Map<string, Map<number, ParsedItemMeta[]>>();
  private cachedProjectIds = new Map<string, string>();
  private cachedFields = new Map<string, ProjectSchemaField[]>();

  constructor(
    private readonly session: WebSessionStore,
    private readonly loadSharedWorkspaces?: () => Promise<SharedWorkspaceRecord[]>,
  ) {}

  private getActiveProject(): ResolvedGithubProject | null {
    return this.session.getActiveHubWorkspace()?.project ?? null;
  }

  private projectCacheKey(project: ResolvedGithubProject): string {
    return `${project.scope}:${project.owner}#${project.number}`;
  }

  private itemKey(issueNumber: number, repoFullName?: string | null): string {
    return `${(repoFullName ?? "").toLowerCase()}#${issueNumber}`;
  }

  private lookupItemMeta(
    key: string,
    issueNumber: number,
    repositoryFullName?: string | null,
  ): ParsedItemMeta | null {
    const metaMap = this.cachedItemMeta.get(key);
    if (!metaMap) {
      return null;
    }
    if (repositoryFullName) {
      return metaMap.get(this.itemKey(issueNumber, repositoryFullName)) ?? null;
    }
    const candidates = this.cachedItemsByNumber.get(key)?.get(issueNumber) ?? [];
    if (candidates.length > 1) {
      throw new Error(
        `#${issueNumber} 이슈가 여러 저장소에 존재합니다. 저장소를 지정해 주세요.`,
      );
    }
    return candidates[0] ?? null;
  }

  async getProjectBoard(): Promise<ProjectBoard> {
    const project = this.getActiveProject();
    if (!project || !this.session.getAuth()) {
      return { issues: [], fetchedAt: null, skipped: 0, truncated: false };
    }
    const key = this.projectCacheKey(project);
    const cached = this.cachedBoards.get(key);
    if (cached) {
      return cached;
    }
    return this.syncProjectBoard();
  }

  async syncProjectBoard(): Promise<ProjectBoard> {
    const project = this.getActiveProject();
    if (!project || !this.session.getAuth()) {
      return { issues: [], fetchedAt: null, skipped: 0, truncated: false };
    }
    return this.fetchBoardForProject(project);
  }

  async fetchBoardForProject(project: ResolvedGithubProject): Promise<ProjectBoard> {
    const root = project.scope === "user" ? "user" : "organization";
    const key = this.projectCacheKey(project);
    const allNodes: RawProjectItemNode[] = [];
    let after: string | null = null;
    let truncated = false;
    let projectNodeId = project.id;

    type BoardItemsQueryResult = Record<
      string,
      {
        projectV2?: {
          id?: string;
          items?: {
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
            nodes?: Array<RawProjectItemNode | null>;
          };
        } | null;
      } | null
    >;

    for (let page = 0; page < 5; page += 1) {
      const data: BoardItemsQueryResult =
        await this.session.githubGraphql<BoardItemsQueryResult>(
          BOARD_ITEMS_QUERY(root),
          {
            login: project.owner,
            number: project.number,
            after,
          },
        );

      const pv2 = data?.[root]?.projectV2;
      if (!pv2) {
        break;
      }
      if (pv2.id) {
        projectNodeId = pv2.id;
      }
      for (const node of pv2.items?.nodes ?? []) {
        if (node) {
          allNodes.push(node);
        }
      }
      if (pv2.items?.pageInfo?.hasNextPage && pv2.items.pageInfo.endCursor) {
        after = pv2.items.pageInfo.endCursor;
        if (page === 4) {
          truncated = true;
        }
      } else {
        break;
      }
    }

    this.cachedProjectIds.set(key, projectNodeId);

    const metaMap = new Map<string, ParsedItemMeta>();
    const byNumber = new Map<number, ParsedItemMeta[]>();
    const byUrl = new Map<string, ParsedItemMeta>();
    let skipped = 0;

    for (const node of allNodes) {
      if (!node.content || node.content.__typename !== "Issue") {
        skipped += 1;
        continue;
      }
      const issueContent = node.content as Extract<
        RawProjectItemNode["content"],
        { __typename: "Issue" }
      >;
      const fields = new Map<string, string>();
      for (const fv of node.fieldValues?.nodes ?? []) {
        const fieldName = fv?.field?.name?.trim().toLowerCase();
        const valueName = fv?.name?.trim();
        if (fieldName && valueName) {
          fields.set(fieldName, valueName);
        }
      }

      const labels = (issueContent.labels?.nodes ?? [])
        .map((l) => l?.name?.trim() ?? "")
        .filter(Boolean);
      const assignees: BoardAssignee[] = (issueContent.assignees?.nodes ?? [])
        .filter((a): a is NonNullable<typeof a> => Boolean(a?.login))
        .map((a) => ({
          login: a.login!,
          avatarUrl: a.avatarUrl ?? null,
          name: a.name ?? null,
        }));
      const subIssues: BoardSubIssueSummary[] = (
        issueContent.subIssues?.nodes ?? []
      )
        .filter(
          (s): s is { number: number; title: string; url: string } =>
            typeof s?.number === "number" &&
            typeof s?.title === "string" &&
            typeof s?.url === "string",
        )
        .map((s) => ({ number: s.number, title: s.title, url: s.url }));

      const status = normalizeStatus(fields.get("status") ?? fields.get("상태"));
      const layer = normalizeLayer(
        fields.get("영역") ?? fields.get("layer") ?? fields.get("role"),
        labels,
      );
      const kind =
        fields.get("타입") ?? fields.get("type") ?? fields.get("kind") ?? null;
      const priority = fields.get("priority") ?? fields.get("우선순위") ?? null;
      const body = issueContent.body ?? "";
      const repoFullName = issueContent.repository?.nameWithOwner ?? null;

      const boardIssue: BoardIssue = {
        number: issueContent.number,
        title: issueContent.title,
        url: issueContent.url,
        layer,
        status,
        children: [],
        kind,
        dependsOn: parseDependsOnFromBody(body),
        linkedDocPaths: extractLinkedDocPaths(body),
        childrenTruncated: false,
        assignees,
        createdAt: issueContent.createdAt ?? null,
        updatedAt: issueContent.updatedAt ?? null,
      };

      const meta: ParsedItemMeta = {
        itemId: node.id,
        issueNumber: issueContent.number,
        repositoryFullName: repoFullName,
        body,
        priority,
        subIssues,
        issue: boardIssue,
      };

      metaMap.set(this.itemKey(issueContent.number, repoFullName), meta);
      const list = byNumber.get(issueContent.number) ?? [];
      list.push(meta);
      byNumber.set(issueContent.number, list);
      byUrl.set(issueContent.url, meta);
    }

    // Build parent-child tree from GitHub Sub-issues
    const childUrls = new Set<string>();
    for (const meta of byUrl.values()) {
      for (const sub of meta.subIssues) {
        const child = byUrl.get(sub.url);
        if (child && child.issue.url !== meta.issue.url) {
          meta.issue.children.push(child.issue);
          childUrls.add(child.issue.url);
        }
      }
    }

    const topLevelIssues: BoardIssue[] = [];
    for (const meta of byUrl.values()) {
      if (!childUrls.has(meta.issue.url)) {
        topLevelIssues.push(meta.issue);
      }
    }

    const board: ProjectBoard = {
      issues: topLevelIssues,
      fetchedAt: new Date().toISOString(),
      skipped,
      truncated,
    };

    this.cachedItemMeta.set(key, metaMap);
    this.cachedItemsByNumber.set(key, byNumber);
    this.cachedBoards.set(key, board);
    return board;
  }

  private async ensureProjectFields(
    project: ResolvedGithubProject,
  ): Promise<{ projectId: string; fields: ProjectSchemaField[] }> {
    const key = this.projectCacheKey(project);
    const existingFields = this.cachedFields.get(key);
    const existingProjectId = this.cachedProjectIds.get(key);
    if (existingFields && existingProjectId) {
      return { projectId: existingProjectId, fields: existingFields };
    }
    const root = project.scope === "user" ? "user" : "organization";
    const data = await this.session.githubGraphql<
      Record<
        string,
        {
          projectV2?: {
            id?: string;
            fields?: {
              nodes?: Array<{
                __typename?: string;
                id?: string;
                name?: string;
                options?: Array<{ id?: string; name?: string }>;
              } | null>;
            };
          } | null;
        } | null
      >
    >(PROJECT_FIELDS_QUERY(root), {
      login: project.owner,
      number: project.number,
    });
    const pv2 = data?.[root]?.projectV2;
    const projectId = pv2?.id ?? project.id;
    const fields: ProjectSchemaField[] = (pv2?.fields?.nodes ?? [])
      .filter(
        (f): f is { __typename: string; id: string; name: string; options: Array<{ id: string; name: string }> } =>
          f?.__typename === "ProjectV2SingleSelectField" &&
          typeof f.id === "string" &&
          typeof f.name === "string" &&
          Array.isArray(f.options),
      )
      .map((f) => ({
        id: f.id,
        name: f.name,
        options: f.options
          .filter(
            (o): o is { id: string; name: string } =>
              typeof o?.id === "string" && typeof o?.name === "string",
          )
          .map((o) => ({ id: o.id, name: o.name })),
      }));
    this.cachedProjectIds.set(key, projectId);
    this.cachedFields.set(key, fields);
    return { projectId, fields };
  }

  async resolveGithubProject(url: string): Promise<ResolvedGithubProject> {
    const match = url.match(
      /github\.com\/(orgs|users)\/([^/]+)\/projects\/(\d+)/i,
    );
    if (!match) {
      throw new Error("올바른 GitHub Project URL이 아닙니다.");
    }
    const scope = match[1].toLowerCase() === "users" ? "user" : "organization";
    const owner = match[2];
    const number = Number(match[3]);
    const root = scope === "user" ? "user" : "organization";
    const data = await this.session.githubGraphql<
      Record<string, { projectV2?: { id: string; title: string } | null } | null>
    >(
      `query($login:String!,$number:Int!){${root}(login:$login){projectV2(number:$number){id title}}}`,
      { login: owner, number },
    );
    const pv2 = data?.[root]?.projectV2;
    if (!pv2) {
      throw new Error("해당 GitHub Project를 찾을 수 없습니다.");
    }
    return { id: pv2.id, owner, number, title: pv2.title, scope };
  }

  async listGithubProjects(owner?: string): Promise<ProjectList> {
    if (!this.session.getAuth()) {
      return { projects: [], truncated: false };
    }

    const data = await this.session.githubGraphql<ListGithubProjectsQueryResult>(
      LIST_GITHUB_PROJECTS_QUERY,
    );
    const viewer = data?.viewer;
    let truncated =
      Boolean(viewer?.organizations?.pageInfo?.hasNextPage) ||
      Boolean(viewer?.projectsV2?.pageInfo?.hasNextPage);

    const byId = new Map<string, ResolvedGithubProject>();
    const appendOpenNodes = (
      nodes: Array<RawProjectListNode | null> | null | undefined,
      nodeOwner: string,
      scope: "organization" | "user",
    ) => {
      for (const node of nodes ?? []) {
        if (
          !node ||
          node.closed ||
          typeof node.id !== "string" ||
          !node.id.trim() ||
          typeof node.title !== "string" ||
          !node.title.trim() ||
          typeof node.number !== "number" ||
          !Number.isInteger(node.number) ||
          node.number <= 0
        ) {
          continue;
        }
        if (!byId.has(node.id)) {
          byId.set(node.id, {
            id: node.id,
            owner: nodeOwner,
            number: node.number,
            title: node.title,
            scope,
          });
        }
      }
    };

    for (const org of viewer?.organizations?.nodes ?? []) {
      const orgLogin = org?.login?.trim() ?? "";
      if (!orgLogin) {
        continue;
      }
      if (org?.projectsV2?.pageInfo?.hasNextPage) {
        truncated = true;
      }
      appendOpenNodes(org?.projectsV2?.nodes, orgLogin, "organization");
    }

    const viewerLogin = viewer?.login?.trim() ?? "";
    if (viewerLogin) {
      appendOpenNodes(viewer?.projectsV2?.nodes, viewerLogin, "user");
    }

    // Preserve any already-shared workspace projects not present in the first 20 orgs.
    for (const record of this.session.getSharedWorkspaces()) {
      const project = sharedWorkspaceToHubWorkspace(record).project;
      if (project && !byId.has(project.id)) {
        byId.set(project.id, project);
      }
    }

    const normalizedOwner = owner?.trim().toLowerCase() ?? "";
    const projects = [...byId.values()].filter((project) =>
      normalizedOwner ? project.owner.toLowerCase() === normalizedOwner : true,
    );

    return { projects, truncated };
  }

  async linkGithubProject(): Promise<void> {
    // Shared workspaces are managed from the desktop app.
  }

  async setActiveProject(id: string): Promise<ActiveProjectResult> {
    const matched = this.session
      .getSharedWorkspaces()
      .map(sharedWorkspaceToHubWorkspace)
      .find((ws) => ws.project?.id === id || ws.id === id);
    if (matched) {
      this.session.setActiveWorkspaceId(matched.id);
      return { docsRepository: matched.docsRepository };
    }
    return { docsRepository: null };
  }

  async listLinkedProjects(): Promise<ResolvedGithubProject[]> {
    let workspaces = this.session.getSharedWorkspaces();
    if (
      workspaces.length === 0 &&
      this.session.getAuth() &&
      this.loadSharedWorkspaces
    ) {
      try {
        workspaces = await this.loadSharedWorkspaces();
      } catch {
        workspaces = this.session.getSharedWorkspaces();
      }
    }
    return workspaces
      .map(sharedWorkspaceToHubWorkspace)
      .map((w) => w.project)
      .filter((p): p is ResolvedGithubProject => p !== null);
  }

  async getIssueDetail(
    issueNumber: number,
    repositoryFullName?: string | null,
  ): Promise<ProjectBoardIssueDetail> {
    const project = this.getActiveProject();
    if (!project) {
      throw new Error("활성 프로젝트가 선택되어 있지 않습니다.");
    }
    const key = this.projectCacheKey(project);
    let metaMap = this.cachedItemMeta.get(key);
    if (!metaMap) {
      await this.syncProjectBoard();
      metaMap = this.cachedItemMeta.get(key);
    }
    const meta = this.lookupItemMeta(key, issueNumber, repositoryFullName);
    if (!meta) {
      throw new Error(`#${issueNumber} 이슈 정보를 보드에서 찾을 수 없습니다.`);
    }

    let priorityOptions: string[] = [];
    try {
      const { fields } = await this.ensureProjectFields(project);
      const priorityField = fields.find((f) => {
        const name = f.name.trim().toLowerCase();
        return name === "priority" || name === "우선순위";
      });
      priorityOptions = priorityField?.options.map((o) => o.name) ?? [];
    } catch {
      priorityOptions = [];
    }

    let predecessor: ParsedItemMeta | null = null;
    if (meta.issue.dependsOn && metaMap) {
      predecessor =
        metaMap.get(
          this.itemKey(meta.issue.dependsOn, meta.repositoryFullName),
        ) ?? null;
      if (!predecessor) {
        const candidates =
          this.cachedItemsByNumber.get(key)?.get(meta.issue.dependsOn) ?? [];
        if (candidates.length === 1) {
          predecessor = candidates[0] ?? null;
        }
      }
    }
    const predecessorDone = predecessor
      ? predecessor.issue.status === "done"
      : true;

    const linkedDocuments: BoardLinkedDocument[] = (
      meta.issue.linkedDocPaths ?? []
    ).map((path) => ({ path, hasCompanionHtml: false }));

    return {
      number: meta.issue.number,
      title: meta.issue.title,
      url: meta.issue.url,
      repositoryFullName: meta.repositoryFullName,
      layer: meta.issue.layer,
      status: meta.issue.status,
      kind: meta.issue.kind,
      priority: meta.priority,
      body: meta.body,
      dependsOn: meta.issue.dependsOn ?? null,
      predecessorDone,
      readyToStart:
        (meta.issue.status === "backlog" || meta.issue.status === "ready") &&
        predecessorDone,
      subIssues: meta.subIssues,
      linkedDocuments,
      linkedPullRequests: [],
      recommendedWorkingDir: null,
      priorityOptions,
      assignees: meta.issue.assignees ?? [],
      createdAt: meta.issue.createdAt ?? null,
      updatedAt: meta.issue.updatedAt ?? null,
    };
  }

  async updateBoardItem(request: UpdateBoardItemInput): Promise<ProjectBoard> {
    const project = this.getActiveProject();
    if (!project) {
      throw new Error("활성 프로젝트가 선택되어 있지 않습니다.");
    }
    const key = this.projectCacheKey(project);
    let metaMap = this.cachedItemMeta.get(key);
    if (!metaMap) {
      await this.syncProjectBoard();
      metaMap = this.cachedItemMeta.get(key);
    }
    const meta = this.lookupItemMeta(
      key,
      request.issueNumber,
      request.repositoryFullName,
    );
    if (!meta) {
      throw new Error("보드 항목을 찾을 수 없습니다.");
    }

    const { projectId, fields } = await this.ensureProjectFields(project);
    const updates: Array<{ fieldId: string; optionId: string }> = [];

    if (request.status) {
      const statusField = fields.find((f) => {
        const name = f.name.trim().toLowerCase();
        return name === "status" || name === "상태";
      });
      const option = statusField
        ? findMatchingOption(statusField, statusToOptionKeywords(request.status))
        : null;
      if (statusField && option) {
        updates.push({ fieldId: statusField.id, optionId: option.id });
      }
    }

    if (request.layer) {
      const layerField = fields.find((f) => {
        const name = f.name.trim().toLowerCase();
        return name === "영역" || name === "layer" || name === "role";
      });
      const option = layerField
        ? findMatchingOption(layerField, layerToOptionKeywords(request.layer))
        : null;
      if (layerField && option) {
        updates.push({ fieldId: layerField.id, optionId: option.id });
      }
    }

    if (request.kind) {
      const kindField = fields.find((f) => {
        const name = f.name.trim().toLowerCase();
        return name === "타입" || name === "type" || name === "kind";
      });
      const option = kindField
        ? findMatchingOption(kindField, [request.kind])
        : null;
      if (kindField && option) {
        updates.push({ fieldId: kindField.id, optionId: option.id });
      }
    }

    if (request.priority) {
      const priorityField = fields.find((f) => {
        const name = f.name.trim().toLowerCase();
        return name === "priority" || name === "우선순위";
      });
      const option = priorityField
        ? findMatchingOption(priorityField, [request.priority])
        : null;
      if (priorityField && option) {
        updates.push({ fieldId: priorityField.id, optionId: option.id });
      }
    }

    for (const update of updates) {
      await this.session.githubGraphql(UPDATE_FIELD_MUTATION, {
        projectId,
        itemId: meta.itemId,
        fieldId: update.fieldId,
        optionId: update.optionId,
      });
    }

    return this.syncProjectBoard();
  }

  async assignIssueToSelf(input: {
    issueNumber: number;
    repositoryFullName?: string | null;
  }): Promise<ProjectBoard> {
    const auth = this.session.getAuth();
    if (!auth) {
      throw new Error("GitHub 로그인이 필요합니다.");
    }
    const project = this.getActiveProject();
    if (!project) {
      throw new Error("활성 프로젝트가 선택되어 있지 않습니다.");
    }
    const key = this.projectCacheKey(project);
    const meta =
      this.cachedItemMeta
        .get(key)
        ?.get(this.itemKey(input.issueNumber, input.repositoryFullName)) ??
      this.cachedItemMeta.get(key)?.get(this.itemKey(input.issueNumber, null));
    const repoFullName =
      input.repositoryFullName ??
      meta?.repositoryFullName ??
      this.session.getActiveHubWorkspace()?.docsRepository?.fullName;
    if (!repoFullName) {
      throw new Error("이슈 저장소 정보를 확인할 수 없습니다.");
    }

    const res = await this.session.githubRestFetch(
      `/repos/${repoFullName}/issues/${input.issueNumber}/assignees`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assignees: [auth.user.login] }),
      },
    );
    if (!res.ok) {
      throw new Error(`담당자 배정에 실패했습니다. (HTTP ${res.status})`);
    }
    return this.syncProjectBoard();
  }

  async getWorkspaceTeamAssignees(): Promise<WorkspaceTeamAssigneesSnapshot> {
    const auth = this.session.getAuth();
    const docsRepo =
      this.session.getActiveHubWorkspace()?.docsRepository?.fullName ?? null;
    const emptyAssignees: WorkspaceTeamAssignees = {
      planning: [],
      design: [],
      frontend: [],
      backend: [],
    };
    if (!auth || !docsRepo) {
      return {
        viewerLogin: auth?.user.login ?? null,
        docsRepositoryFullName: docsRepo,
        canWriteDocsRepository: false,
        members: [],
        assignees: emptyAssignees,
        staleLogins: [],
        memberFetchFailed: false,
        fetchedAt: new Date().toISOString(),
      };
    }

    try {
      const res = await this.session.githubRestFetch(
        `/repos/${docsRepo}/collaborators?per_page=100`,
      );
      if (!res.ok) {
        return {
          viewerLogin: auth.user.login,
          docsRepositoryFullName: docsRepo,
          canWriteDocsRepository: false,
          members: [],
          assignees: emptyAssignees,
          staleLogins: [],
          memberFetchFailed: true,
          fetchedAt: new Date().toISOString(),
        };
      }
      const raw = (await res.json()) as Array<{
        login?: string;
        avatar_url?: string;
      }>;
      const members: BoardAssignee[] = raw
        .filter((m): m is { login: string; avatar_url?: string } => Boolean(m.login))
        .map((m) => ({
          login: m.login,
          avatarUrl: m.avatar_url ?? null,
          name: null,
        }));
      return {
        viewerLogin: auth.user.login,
        docsRepositoryFullName: docsRepo,
        canWriteDocsRepository: false,
        members,
        assignees: emptyAssignees,
        staleLogins: [],
        memberFetchFailed: false,
        fetchedAt: new Date().toISOString(),
      };
    } catch {
      return {
        viewerLogin: auth.user.login,
        docsRepositoryFullName: docsRepo,
        canWriteDocsRepository: false,
        members: [],
        assignees: emptyAssignees,
        staleLogins: [],
        memberFetchFailed: true,
        fetchedAt: new Date().toISOString(),
      };
    }
  }
}

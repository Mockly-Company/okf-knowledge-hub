import type { DocumentsGateway } from "@/features/documents/DocumentsGateway";
import type {
  AppError,
  ApproveAndMergeDocsPrResponse,
  CompanionHtml,
  CreateDocumentDraftResponse,
  DocsPullRequestDetail,
  DocsPullRequestSummary,
  DocumentAsset,
  DocumentCatalog,
  DocumentCommitSummary,
  DocumentContent,
  DocumentEventEnvelope,
  DocumentImplStatus,
  DocumentSearchResponse,
  DocumentSessionSnapshot,
  DocumentSummary,
  DocumentTargetValidation,
  DocumentTemplateCatalog,
  DocumentTreeEntry,
  DraftSummary,
  DuplicateTeamTemplateResponse,
  HistoryCursor,
  HistoryPage,
  PublishDocumentDraftResponse,
  RecoveredDocument,
  SaveDocumentDraftResponse,
  StandaloneDocumentPayload,
  SwitchLocalDocumentDraftResponse,
  TableOfContentsItem,
  Unlisten,
} from "@/features/documents/model";
import { copyToClipboard, openExternalUrl } from "./webRuntime";
import type { WebSessionStore } from "./WebSessionStore";

interface WebDocumentSession {
  sessionId: string;
  revision: number;
  workspaceId: string;
  repositoryFullName: string;
  branch: string;
  catalog: DocumentCatalog;
  htmlPaths: Set<string>;
}

function desktopOnlyDocError(message: string): AppError {
  return {
    code: "desktop_only",
    message,
    recovery: null,
    details: {},
  };
}

export function decodeBase64ToBytes(rawBase64: string): Uint8Array {
  const cleaned = rawBase64.replace(/\s+/g, "");
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function decodeGithubBase64Utf8(rawBase64: string): string {
  const bytes = decodeBase64ToBytes(rawBase64);
  return new TextDecoder("utf-8").decode(bytes);
}

export function parseSimpleFrontmatter(markdown: string): {
  properties: Record<string, unknown>;
  body: string;
  hasFrontmatter: boolean;
} {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { properties: {}, body: markdown, hasFrontmatter: false };
  }
  const properties: Record<string, unknown> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    let value = trimmed.slice(colon + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (value) {
      properties[key] = value;
    }
  }
  return { properties, body: match[2], hasFrontmatter: true };
}

function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\w가-힣\s-]/g, "")
    .replace(/\s+/g, "-");
}

function extractTableOfContents(body: string): TableOfContentsItem[] {
  const items: TableOfContentsItem[] = [];
  const counts = new Map<string, number>();
  let inFence = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = line.match(/^(#{1,4})\s+(.+?)\s*#*\s*$/);
    if (!match) continue;
    const level = match[1].length;
    const title = match[2].trim();
    if (!title) continue;
    const baseId = slugifyHeading(title) || `section-${items.length + 1}`;
    const count = counts.get(baseId) ?? 0;
    counts.set(baseId, count + 1);
    items.push({
      level,
      title,
      id: count === 0 ? baseId : `${baseId}-${count}`,
    });
  }
  return items;
}

function titleFromPath(path: string): string {
  const fileName = path.split("/").pop() ?? path;
  return fileName.replace(/\.md$/i, "").replace(/[-_]+/g, " ");
}

function resolveRelativeRepoPath(documentPath: string, assetPath: string): string {
  const cleanAsset = assetPath.split("?")[0].split("#")[0].trim();
  if (cleanAsset.startsWith("/")) {
    return cleanAsset.replace(/^\/+/, "");
  }
  const baseParts = documentPath.split("/").slice(0, -1);
  for (const segment of cleanAsset.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      baseParts.pop();
    } else {
      baseParts.push(segment);
    }
  }
  return baseParts.join("/");
}

function guessMimeType(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

function buildDocumentTree(documents: DocumentSummary[]): DocumentTreeEntry[] {
  interface MutableFolder {
    name: string;
    path: string;
    folders: Map<string, MutableFolder>;
    docs: DocumentSummary[];
  }
  const root: MutableFolder = {
    name: "",
    path: "",
    folders: new Map(),
    docs: [],
  };

  for (const doc of documents) {
    const segments = doc.path.split("/");
    let current = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      const nextPath = current.path ? `${current.path}/${seg}` : seg;
      let folder = current.folders.get(seg);
      if (!folder) {
        folder = { name: seg, path: nextPath, folders: new Map(), docs: [] };
        current.folders.set(seg, folder);
      }
      current = folder;
    }
    current.docs.push(doc);
  }

  function toEntries(folder: MutableFolder): DocumentTreeEntry[] {
    const folderEntries: DocumentTreeEntry[] = Array.from(folder.folders.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((sub) => ({
        kind: "folder",
        name: sub.name,
        path: sub.path,
        children: toEntries(sub),
      }));
    const docEntries: DocumentTreeEntry[] = [...folder.docs]
      .sort((a, b) => a.fileName.localeCompare(b.fileName))
      .map((summary) => ({ kind: "document", summary }));
    return [...folderEntries, ...docEntries];
  }

  return toEntries(root);
}

function encodeGithubPath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export class WebDocumentsGateway implements DocumentsGateway {
  private sessions = new Map<string, WebDocumentSession>();
  private eventListeners = new Set<(event: DocumentEventEnvelope) => void>();

  constructor(private readonly sessionStore: WebSessionStore) {}

  private emit(event: DocumentEventEnvelope): void {
    for (const listener of Array.from(this.eventListeners)) {
      listener(event);
    }
  }

  private async fetchRepoCatalog(
    repositoryFullName: string,
  ): Promise<{ branch: string; catalog: DocumentCatalog; htmlPaths: Set<string> }> {
    const repoRes = await this.sessionStore.githubRestFetch(
      `/repos/${repositoryFullName}`,
    );
    if (!repoRes.ok) {
      throw {
        code: "github_unavailable",
        message: `문서 저장소(${repositoryFullName}) 정보를 불러오지 못했습니다.`,
        recovery: "retry",
        details: {},
      } satisfies AppError;
    }
    const repoJson = (await repoRes.json()) as { default_branch?: string };
    const branch = repoJson.default_branch?.trim() || "main";

    const treeRes = await this.sessionStore.githubRestFetch(
      `/repos/${repositoryFullName}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    );
    if (!treeRes.ok) {
      throw {
        code: "github_unavailable",
        message: "저장소 문서 목록을 불러오지 못했습니다.",
        recovery: "retry",
        details: {},
      } satisfies AppError;
    }
    const treeJson = (await treeRes.json()) as {
      tree?: Array<{ path?: string; type?: string; size?: number }>;
    };
    const blobs = (treeJson.tree ?? []).filter(
      (entry): entry is { path: string; type: string; size?: number } =>
        entry.type === "blob" && typeof entry.path === "string",
    );

    const hasDocsFolder = blobs.some((b) => b.path.startsWith("docs/"));
    const candidateBlobs = hasDocsFolder
      ? blobs.filter((b) => b.path.startsWith("docs/"))
      : blobs.filter((b) => !b.path.startsWith("."));

    const htmlPaths = new Set<string>(
      candidateBlobs
        .filter((b) => b.path.toLowerCase().endsWith(".html"))
        .map((b) => b.path),
    );

    const now = Date.now();
    const documents: DocumentSummary[] = candidateBlobs
      .filter((b) => b.path.toLowerCase().endsWith(".md"))
      .map((b) => {
        const companionPath = b.path.replace(/\.md$/i, ".html");
        const fileName = b.path.split("/").pop() ?? b.path;
        return {
          path: b.path,
          fileName,
          title: titleFromPath(b.path),
          documentId: null,
          frontmatterStatus: { status: "missing" as const },
          hasCompanionHtml: htmlPaths.has(companionPath),
          modifiedAtUnixMs: now,
          size: b.size ?? 0,
        };
      })
      .sort((a, b) => a.path.localeCompare(b.path));

    return {
      branch,
      catalog: {
        documents,
        roots: buildDocumentTree(documents),
      },
      htmlPaths,
    };
  }

  private async fetchFileContent(
    repositoryFullName: string,
    path: string,
    ref: string,
  ): Promise<{ base64: string; size: number } | null> {
    const res = await this.sessionStore.githubRestFetch(
      `/repos/${repositoryFullName}/contents/${encodeGithubPath(path)}?ref=${encodeURIComponent(ref)}`,
    );
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw {
        code: "github_unavailable",
        message: `파일(${path})을 불러오지 못했습니다. (HTTP ${res.status})`,
        recovery: "retry",
        details: {},
      } satisfies AppError;
    }
    const json = (await res.json()) as {
      content?: string;
      encoding?: string;
      size?: number;
    };
    if (typeof json.content !== "string") {
      return null;
    }
    return {
      base64: json.content,
      size: json.size ?? 0,
    };
  }

  private async readDocumentFromRepo(
    repositoryFullName: string,
    branch: string,
    path: string,
    htmlPaths?: Set<string>,
  ): Promise<DocumentContent> {
    const file = await this.fetchFileContent(repositoryFullName, path, branch);
    if (!file) {
      throw {
        code: "document_path_invalid",
        message: `문서(${path})를 찾을 수 없습니다.`,
        recovery: null,
        details: { path },
      } satisfies AppError;
    }
    const markdown = decodeGithubBase64Utf8(file.base64);
    const parsed = parseSimpleFrontmatter(markdown);
    const props = parsed.properties;

    const companionPath = path.replace(/\.md$/i, ".html");
    let companionHtml: CompanionHtml | null = null;
    const shouldCheckHtml =
      htmlPaths === undefined || htmlPaths.has(companionPath);
    if (shouldCheckHtml) {
      try {
        const htmlFile = await this.fetchFileContent(
          repositoryFullName,
          companionPath,
          branch,
        );
        if (htmlFile) {
          companionHtml = {
            path: companionPath,
            html: decodeGithubBase64Utf8(htmlFile.base64),
            modifiedAtUnixMs: Date.now(),
          };
        }
      } catch {
        companionHtml = null;
      }
    }

    const firstHeading = extractTableOfContents(parsed.body)[0]?.title;
    const title =
      (typeof props.title === "string" && props.title.trim()) ||
      firstHeading ||
      titleFromPath(path);
    const rawImplStatus =
      typeof props.impl_status === "string" ? props.impl_status.trim() : null;
    const implStatus: DocumentImplStatus | null =
      rawImplStatus === "synced" ||
      rawImplStatus === "partial" ||
      rawImplStatus === "unimplemented"
        ? rawImplStatus
        : null;

    let lastCommit: DocumentCommitSummary | null = null;
    try {
      const commitsRes = await this.sessionStore.githubRestFetch(
        `/repos/${repositoryFullName}/commits?path=${encodeURIComponent(path)}&sha=${encodeURIComponent(branch)}&per_page=1`,
      );
      if (commitsRes.ok) {
        const commits = (await commitsRes.json()) as Array<{
          sha?: string;
          commit?: {
            message?: string;
            author?: { name?: string; date?: string };
          };
        }>;
        const head = commits[0];
        if (head?.sha) {
          const authoredMs = Date.parse(head.commit?.author?.date ?? "");
          lastCommit = {
            commitOid: head.sha,
            shortOid: head.sha.slice(0, 7),
            authorName: head.commit?.author?.name ?? "Unknown",
            authoredAtUnix: Number.isFinite(authoredMs)
              ? Math.floor(authoredMs / 1000)
              : Math.floor(Date.now() / 1000),
            message: (head.commit?.message ?? "").split("\n")[0] ?? "",
          };
        }
      }
    } catch {
      lastCommit = null;
    }

    const fileName = path.split("/").pop() ?? path;
    const summary: DocumentSummary = {
      path,
      fileName,
      title,
      documentId: typeof props.id === "string" ? props.id : null,
      frontmatterStatus: parsed.hasFrontmatter
        ? { status: "valid" }
        : { status: "missing" },
      docType: typeof props.type === "string" ? props.type : null,
      domain: typeof props.domain === "string" ? props.domain : null,
      status: typeof props.status === "string" ? props.status : null,
      implStatus,
      implNote: typeof props.impl_note === "string" ? props.impl_note : null,
      description:
        typeof props.description === "string" ? props.description : null,
      hasCompanionHtml: Boolean(companionHtml),
      modifiedAtUnixMs: lastCommit
        ? lastCommit.authoredAtUnix * 1000
        : Date.now(),
      size: file.size,
    };

    return {
      summary,
      markdown,
      properties: props,
      tableOfContents: extractTableOfContents(parsed.body),
      lastCommit,
      companionHtml,
      htmlSyncStatus: companionHtml ? "in_sync" : "not_applicable",
    };
  }

  async startSession(_requestId: string): Promise<DocumentSessionSnapshot> {
    const active = this.sessionStore.getActiveHubWorkspace();
    if (!this.sessionStore.getAuth() || !active?.docsRepository) {
      throw {
        code: "workspace_missing",
        message: "연결된 문서 저장소가 없습니다.",
        recovery: null,
        details: {},
      } satisfies AppError;
    }

    const { branch, catalog, htmlPaths } = await this.fetchRepoCatalog(
      active.docsRepository.fullName,
    );
    const sessionId = `web-doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const session: WebDocumentSession = {
      sessionId,
      revision: 1,
      workspaceId: active.id,
      repositoryFullName: active.docsRepository.fullName,
      branch,
      catalog,
      htmlPaths,
    };
    this.sessions.set(sessionId, session);

    return {
      sessionId,
      revision: session.revision,
      workspaceId: active.id,
      repositoryFullName: active.docsRepository.fullName,
      branch,
      catalog,
      indexStatus: { status: "ready" },
      lastOpenedPath: null,
    };
  }

  async stopSession(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }

  async refreshSession(sessionId: string): Promise<void> {
    const current = this.sessions.get(sessionId);
    if (!current) return;
    const { branch, catalog, htmlPaths } = await this.fetchRepoCatalog(
      current.repositoryFullName,
    );
    current.branch = branch;
    current.catalog = catalog;
    current.htmlPaths = htmlPaths;
    current.revision += 1;
    this.emit({
      type: "tree_changed",
      sessionId,
      catalog,
      revision: current.revision,
    });
  }

  async listDocumentTemplates(): Promise<DocumentTemplateCatalog> {
    return { templates: [], diagnostics: [] };
  }

  async validateDocumentCreation(): Promise<DocumentTargetValidation> {
    throw desktopOnlyDocError(
      "문서 작성 및 편집은 데스크톱 OkHub 앱에서 지원됩니다.",
    );
  }

  async createDocumentDraft(): Promise<CreateDocumentDraftResponse> {
    throw desktopOnlyDocError(
      "문서 작성 및 편집은 데스크톱 OkHub 앱에서 지원됩니다.",
    );
  }

  async editExistingDocumentDraft(): Promise<CreateDocumentDraftResponse> {
    throw desktopOnlyDocError(
      "문서 편집은 데스크톱 OkHub 앱에서 지원됩니다.",
    );
  }

  async duplicateTeamTemplate(): Promise<DuplicateTeamTemplateResponse> {
    throw desktopOnlyDocError(
      "템플릿 복제는 데스크톱 OkHub 앱에서 지원됩니다.",
    );
  }

  async listLocalDocumentDrafts(): Promise<DraftSummary[]> {
    return [];
  }

  async getActiveDraftRecovery(): Promise<RecoveredDocument | null> {
    return null;
  }

  async switchLocalDocumentDraft(
    _sessionId: string,
    requestId: string,
  ): Promise<SwitchLocalDocumentDraftResponse> {
    return { requestId, draft: null };
  }

  async closeLocalDocumentDraft(): Promise<void> {
    return;
  }

  async saveDocumentDraft(): Promise<SaveDocumentDraftResponse> {
    throw desktopOnlyDocError(
      "문서 저장은 데스크톱 OkHub 앱에서 지원됩니다.",
    );
  }

  async searchDocuments(
    sessionId: string,
    requestId: string,
    query: string,
    limit: number,
  ): Promise<DocumentSearchResponse> {
    const session = this.sessions.get(sessionId);
    const trimmed = query.trim().toLowerCase();
    if (!session || !trimmed) {
      return { sessionId, requestId, items: [] };
    }
    const items = session.catalog.documents
      .filter(
        (doc) =>
          doc.title.toLowerCase().includes(trimmed) ||
          doc.path.toLowerCase().includes(trimmed),
      )
      .slice(0, Math.max(limit, 1))
      .map((doc) => ({
        path: doc.path,
        title: doc.title,
        matchField: doc.title.toLowerCase().includes(trimmed)
          ? ("title" as const)
          : ("path" as const),
        matchText: query.trim(),
        snippet: doc.path,
      }));
    return { sessionId, requestId, items };
  }

  async readDocument(
    sessionId: string,
    _requestId: string,
    path: string,
  ): Promise<DocumentContent> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw {
        code: "document_session_stale",
        message: "문서 세션이 만료되었습니다. 새로고침해 주세요.",
        recovery: "retry",
        details: {},
      } satisfies AppError;
    }
    return this.readDocumentFromRepo(
      session.repositoryFullName,
      session.branch,
      path,
      session.htmlPaths,
    );
  }

  async readDocumentAsset(
    sessionId: string,
    documentPath: string,
    assetPath: string,
  ): Promise<DocumentAsset> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw {
        code: "document_session_stale",
        message: "문서 세션이 만료되었습니다.",
        recovery: "retry",
        details: {},
      } satisfies AppError;
    }
    const resolvedPath = resolveRelativeRepoPath(documentPath, assetPath);
    const file = await this.fetchFileContent(
      session.repositoryFullName,
      resolvedPath,
      session.branch,
    );
    if (!file) {
      throw {
        code: "document_path_invalid",
        message: `첨부 이미지(${resolvedPath})를 찾을 수 없습니다.`,
        recovery: null,
        details: {},
      } satisfies AppError;
    }
    if (resolvedPath.toLowerCase().endsWith(".svg")) {
      return {
        kind: "svg",
        source: decodeGithubBase64Utf8(file.base64),
      };
    }
    return {
      kind: "raster",
      mimeType: guessMimeType(resolvedPath),
      base64: file.base64.replace(/\s+/g, ""),
    };
  }

  async listDocumentHistory(
    sessionId: string,
    path: string,
    cursor: HistoryCursor | null,
  ): Promise<HistoryPage> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { items: [], nextCursor: null };
    }
    const targetPath = cursor?.trackedPath || path;
    const targetSha = cursor?.beforeCommitOid || session.branch;
    const perPage = cursor ? 22 : 21;
    const res = await this.sessionStore.githubRestFetch(
      `/repos/${session.repositoryFullName}/commits?path=${encodeURIComponent(targetPath)}&sha=${encodeURIComponent(targetSha)}&per_page=${perPage}`,
    );
    if (!res.ok) {
      return { items: [], nextCursor: null };
    }
    const commits = (await res.json()) as Array<{
      sha?: string;
      commit?: {
        message?: string;
        author?: { name?: string; date?: string };
      };
    }>;
    const validCommits = commits.filter(
      (c): c is { sha: string; commit?: typeof c.commit } =>
        Boolean(c.sha) && c.sha !== cursor?.beforeCommitOid,
    );
    const hasMore = validCommits.length > 20;
    const items = validCommits.slice(0, 20).map((c) => {
      const ms = Date.parse(c.commit?.author?.date ?? "");
      return {
        commitOid: c.sha,
        shortOid: c.sha.slice(0, 7),
        pathAtCommit: targetPath,
        authorName: c.commit?.author?.name ?? "Unknown",
        authoredAtUnix: Number.isFinite(ms)
          ? Math.floor(ms / 1000)
          : Math.floor(Date.now() / 1000),
        message: (c.commit?.message ?? "").split("\n")[0] ?? "",
      };
    });
    const lastItem = items[items.length - 1];
    const nextCursor: HistoryCursor | null =
      hasMore && lastItem
        ? { beforeCommitOid: lastItem.commitOid, trackedPath: targetPath }
        : null;
    return { items, nextCursor };
  }

  async readDocumentVersion(
    sessionId: string,
    _requestId: string,
    commitOid: string,
    pathAtCommit: string,
  ): Promise<DocumentContent> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw {
        code: "document_session_stale",
        message: "문서 세션이 만료되었습니다.",
        recovery: "retry",
        details: {},
      } satisfies AppError;
    }
    return this.readDocumentFromRepo(
      session.repositoryFullName,
      commitOid,
      pathAtCommit,
    );
  }

  async onDocumentEvent(
    listener: (event: DocumentEventEnvelope) => void,
  ): Promise<Unlisten> {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  async copyText(value: string): Promise<void> {
    await copyToClipboard(value);
  }

  async openExternal(url: string): Promise<void> {
    await openExternalUrl(url);
  }

  async listDocsPullRequests(sessionId: string): Promise<DocsPullRequestSummary[]> {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    const res = await this.sessionStore.githubRestFetch(
      `/repos/${session.repositoryFullName}/pulls?state=open&per_page=20`,
    );
    if (!res.ok) return [];
    const raw = (await res.json()) as Array<{
      number: number;
      title: string;
      body?: string | null;
      html_url: string;
      draft?: boolean;
      mergeable?: boolean | null;
      updated_at: string;
      user?: { login?: string };
      head?: { ref?: string; sha?: string };
      base?: { ref?: string; sha?: string };
    }>;
    return raw.map((pr) => ({
      number: pr.number,
      title: pr.title,
      body: pr.body ?? "",
      htmlUrl: pr.html_url,
      authorLogin: pr.user?.login ?? "unknown",
      headRef: pr.head?.ref ?? "",
      headSha: pr.head?.sha ?? "",
      baseRef: pr.base?.ref ?? session.branch,
      baseSha: pr.base?.sha ?? "",
      isDraft: Boolean(pr.draft),
      mergeable: pr.mergeable ?? null,
      updatedAt: pr.updated_at,
    }));
  }

  async getDocsPullRequestDetail(
    sessionId: string,
    number: number,
  ): Promise<DocsPullRequestDetail> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw {
        code: "document_session_stale",
        message: "문서 세션이 만료되었습니다.",
        recovery: "retry",
        details: {},
      } satisfies AppError;
    }
    const [prRes, filesRes] = await Promise.all([
      this.sessionStore.githubRestFetch(
        `/repos/${session.repositoryFullName}/pulls/${number}`,
      ),
      this.sessionStore.githubRestFetch(
        `/repos/${session.repositoryFullName}/pulls/${number}/files?per_page=50`,
      ),
    ]);
    if (!prRes.ok) {
      throw {
        code: "github_unavailable",
        message: `PR #${number} 정보를 불러오지 못했습니다.`,
        recovery: "retry",
        details: {},
      } satisfies AppError;
    }
    const pr = (await prRes.json()) as {
      number: number;
      title: string;
      body?: string | null;
      html_url: string;
      draft?: boolean;
      mergeable?: boolean | null;
      updated_at: string;
      user?: { login?: string };
      head?: { ref?: string; sha?: string };
      base?: { ref?: string; sha?: string };
    };
    const rawFiles = filesRes.ok
      ? ((await filesRes.json()) as Array<{
          filename: string;
          status?: string;
        }>)
      : [];

    const headSha = pr.head?.sha ?? "";
    const baseSha = pr.base?.sha ?? "";
    const htmlFileSet = new Set(
      rawFiles
        .map((f) => f.filename)
        .filter((name) => name.toLowerCase().endsWith(".html")),
    );
    const mdFiles = rawFiles.filter((f) =>
      f.filename.toLowerCase().endsWith(".md"),
    );

    const documents = await Promise.all(
      mdFiles.slice(0, 10).map(async (f) => {
        const companionPath = f.filename.replace(/\.md$/i, ".html");
        const hasCompanionHtml = htmlFileSet.has(companionPath);
        const [baseFile, headFile, htmlFile] = await Promise.all([
          baseSha && f.status !== "added"
            ? this.fetchFileContent(session.repositoryFullName, f.filename, baseSha).catch(() => null)
            : Promise.resolve(null),
          headSha && f.status !== "removed"
            ? this.fetchFileContent(session.repositoryFullName, f.filename, headSha).catch(() => null)
            : Promise.resolve(null),
          headSha && hasCompanionHtml
            ? this.fetchFileContent(session.repositoryFullName, companionPath, headSha).catch(() => null)
            : Promise.resolve(null),
        ]);
        const headMarkdown = headFile ? decodeGithubBase64Utf8(headFile.base64) : null;
        const baseMarkdown = baseFile ? decodeGithubBase64Utf8(baseFile.base64) : null;
        const companionHtml = htmlFile ? decodeGithubBase64Utf8(htmlFile.base64) : null;
        return {
          path: f.filename,
          title: titleFromPath(f.filename),
          status: f.status ?? "modified",
          baseMarkdown,
          headMarkdown,
          companionHtml,
          hasCompanionHtml: Boolean(companionHtml),
        };
      }),
    );

    return {
      pullRequest: {
        number: pr.number,
        title: pr.title,
        body: pr.body ?? "",
        htmlUrl: pr.html_url,
        authorLogin: pr.user?.login ?? "unknown",
        headRef: pr.head?.ref ?? "",
        headSha,
        baseRef: pr.base?.ref ?? session.branch,
        baseSha,
        isDraft: Boolean(pr.draft),
        mergeable: pr.mergeable ?? null,
        updatedAt: pr.updated_at,
      },
      viewerLogin: this.sessionStore.getAuth()?.user.login ?? "",
      documents,
    };
  }

  async publishDocumentDraft(): Promise<PublishDocumentDraftResponse> {
    throw desktopOnlyDocError(
      "문서 PR 발행은 데스크톱 OkHub 앱에서 지원됩니다.",
    );
  }

  async approveAndMergeDocsPullRequest(): Promise<ApproveAndMergeDocsPrResponse> {
    throw desktopOnlyDocError(
      "PR 승인 및 병합은 GitHub 페이지 또는 데스크톱 OkHub 앱에서 진행해 주세요.",
    );
  }

  async readStandaloneDocument(
    _workspaceId: string | null,
    path: string,
  ): Promise<StandaloneDocumentPayload> {
    const active = this.sessionStore.getActiveHubWorkspace();
    if (!active?.docsRepository) {
      throw {
        code: "workspace_missing",
        message: "문서 저장소가 연결되지 않았습니다.",
        recovery: null,
        details: {},
      } satisfies AppError;
    }
    const { branch, htmlPaths } = await this.fetchRepoCatalog(
      active.docsRepository.fullName,
    );
    const document = await this.readDocumentFromRepo(
      active.docsRepository.fullName,
      branch,
      path,
      htmlPaths,
    );
    return {
      workspaceId: active.id,
      workspaceTitle: active.title,
      repositoryFullName: active.docsRepository.fullName,
      document,
    };
  }
}

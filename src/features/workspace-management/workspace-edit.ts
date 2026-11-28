import type { FolderScopeRule, SharedRepository, SharedWorkspaceDefinition, WorkspaceSourceRef } from "./model";

export type RepositoryUse = "document" | "code";
export interface RepositorySelection {
  repository: SharedRepository;
  uses: RepositoryUse[];
  folderRules: FolderScopeRule[];
  codeEntries: SharedWorkspaceDefinition["codeRepositories"];
  documentExtra: Record<string, unknown>;
}
export interface WorkspaceEditDraft {
  repositories: RepositorySelection[];
  projects: SharedWorkspaceDefinition["projects"];
  defaultProjectId: string | null;
}
export interface WorkspaceEditSession {
  reconfirmationRequired?: boolean;
  draftId: string;
  workspaceId: string;
  workspaceName: string;
  mode: "existing" | "new";
  source: WorkspaceSourceRef;
  baseCommit: string;
  baseConfigFingerprint: string | null;
  expiresAtUnix: number;
  revision: number;
  initialDraft: WorkspaceEditDraft;
  draft: WorkspaceEditDraft;
}
export interface WorkspaceChangePreview {
  reconfirmationRequired?: boolean;
  previewId: string; draftId: string; revision: number; workspaceId: string;
  mode: "existing" | "new"; source: WorkspaceSourceRef; baseCommit: string;
  baseBranch: string;
  expiresAtUnix: number; proposedDigest: string;
  schemaVersionChange: { from: number; to: number } | null;
  initialDraft: WorkspaceEditDraft; draft: WorkspaceEditDraft;
}
export type WorkspaceEditTarget = { mode: "existing"; workspaceId: string } | { mode: "latest"; workspaceId: string; commit: string } | { mode: "new"; source: WorkspaceSourceRef; name: string };
export type EditStep = "repositories" | "purposes" | "boards" | "review";
export interface WorkspaceEditState {
  session: WorkspaceEditSession;
  authorityKey: string;
  status: "active" | "cancelled" | "invalidated";
  step: EditStep;
  draft: WorkspaceEditDraft;
  projectTitles: Record<string, string>;
}
type Scoped = { draftId: string };
export type WorkspaceEditAction =
  | { type: "authorityChanged"; authorityKey: string }
  | (Scoped & (
    | { type: "navigate"; step: EditStep }
    | { type: "addRepository"; repository: SharedRepository }
    | { type: "setUses"; repositoryId: string; uses: RepositoryUse[] }
    | { type: "setFolderRules"; repositoryId: string; rules: FolderScopeRule[] }
    | { type: "removeRepository" | "undoRepository"; repositoryId: string }
    | { type: "addProject"; project: WorkspaceEditDraft["projects"][number] }
    | { type: "removeProject" | "undoProject"; projectId: string }
    | { type: "setDefaultProject"; projectId: string | null }
    | { type: "setProjectTitle"; projectId: string; title: string }
    | { type: "restoreDraft"; draft: WorkspaceEditDraft }
    | { type: "reset" | "cancel" }
  ));

export function createEditState(session: WorkspaceEditSession, authorityKey: string): WorkspaceEditState {
  return { session: structuredClone(session), authorityKey, status: "active", step: "repositories", draft: structuredClone(session.draft), projectTitles: {} };
}

export function workspaceEditReducer(state: WorkspaceEditState, action: WorkspaceEditAction): WorkspaceEditState {
  if (action.type === "authorityChanged") {
    return action.authorityKey === state.authorityKey ? state : { ...state, status: "invalidated", draft: structuredClone(state.session.initialDraft) };
  }
  if (state.status !== "active" || action.draftId !== state.session.draftId) return state;
  if (action.type === "navigate") return { ...state, step: action.step };
  if (action.type === "setProjectTitle") return { ...state, projectTitles: { ...state.projectTitles, [action.projectId]: action.title } };
  const draft = structuredClone(state.draft);
  switch (action.type) {
    case "addRepository": {
      if (draft.repositories.some(r => r.repository.id === action.repository.id)) return state;
      const index = state.session.initialDraft.repositories.findIndex(r => r.repository.id === action.repository.id);
      if (index >= 0) draft.repositories.splice(Math.min(index, draft.repositories.length), 0, structuredClone(state.session.initialDraft.repositories[index]));
      else draft.repositories.push({ repository: structuredClone(action.repository), uses: [], folderRules: [{ path: ".", action: "include" }], codeEntries: [], documentExtra: {} });
      break;
    }
    case "setUses": {
      const row = draft.repositories.find(r => r.repository.id === action.repositoryId);
      if (!row) return state;
      row.uses = [...new Set(action.uses)].sort();
      break;
    }
    case "setFolderRules": {
      const row = draft.repositories.find(r => r.repository.id === action.repositoryId);
      if (!row) return state;
      row.folderRules = structuredClone(action.rules);
      break;
    }
    case "removeRepository": draft.repositories = draft.repositories.filter(r => r.repository.id !== action.repositoryId); break;
    case "undoRepository": {
      const index = state.session.initialDraft.repositories.findIndex(r => r.repository.id === action.repositoryId);
      draft.repositories = draft.repositories.filter(r => r.repository.id !== action.repositoryId);
      if (index >= 0) draft.repositories.splice(Math.min(index, draft.repositories.length), 0, structuredClone(state.session.initialDraft.repositories[index]));
      break;
    }
    case "addProject":
      if (draft.projects.some(p => p.id === action.project.id)) return state;
      draft.projects.push(structuredClone(state.session.initialDraft.projects.find(p => p.id === action.project.id) ?? action.project)); break;
    case "removeProject":
      draft.projects = draft.projects.filter(p => p.id !== action.projectId);
      if (draft.defaultProjectId === action.projectId) draft.defaultProjectId = null;
      break;
    case "undoProject": {
      const index = state.session.initialDraft.projects.findIndex(p => p.id === action.projectId);
      draft.projects = draft.projects.filter(p => p.id !== action.projectId);
      if (index >= 0) draft.projects.splice(Math.min(index, draft.projects.length), 0, structuredClone(state.session.initialDraft.projects[index]));
      if (state.session.initialDraft.defaultProjectId === action.projectId) draft.defaultProjectId = action.projectId;
      else if (draft.defaultProjectId === action.projectId && index < 0) draft.defaultProjectId = null;
      break;
    }
    case "setDefaultProject":
      if (action.projectId !== null && !draft.projects.some(p => p.id === action.projectId)) return state;
      draft.defaultProjectId = action.projectId; break;
    case "reset": return { ...state, draft: structuredClone(state.session.initialDraft) };
    case "restoreDraft": return { ...state, draft: structuredClone(action.draft) };
    case "cancel": return { ...state, status: "cancelled", draft: structuredClone(state.session.initialDraft) };
  }
  return { ...state, draft };
}

// Object key order is not significant; unknown metadata array order is preserved.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
export function sameEditContent(a: unknown, b: unknown): boolean { return canonical(a) === canonical(b); }
export interface EntityChange<T> { id: string; kind: "added" | "removed" | "modified"; before: T | null; after: T | null }
function changes<T>(before: T[], after: T[], id: (row: T) => string): EntityChange<T>[] {
  const ids = [...new Set([...before.map(id), ...after.map(id)])];
  return ids.flatMap(key => {
    const old = before.find(r => id(r) === key) ?? null, next = after.find(r => id(r) === key) ?? null;
    return canonical(old) === canonical(next) ? [] : [{ id: key, kind: old === null ? "added" as const : next === null ? "removed" as const : "modified" as const, before: structuredClone(old), after: structuredClone(next) }];
  });
}
export function summarizeEdit(state: WorkspaceEditState) {
  const before = state.session.initialDraft, after = state.draft;
  const rows = (values: RepositorySelection[]) => values.map(row => ({ ...row, uses: [...row.uses].sort(), folderRules: [...row.folderRules].sort((a, b) => a.path.localeCompare(b.path)) }));
  return {
    repositories: changes(rows(before.repositories), rows(after.repositories), r => r.repository.id),
    projects: changes(before.projects, after.projects, p => p.id),
    defaultProject: before.defaultProjectId === after.defaultProjectId ? null : { before: before.defaultProjectId, after: after.defaultProjectId },
  };
}
export function editIssues(draft: WorkspaceEditDraft): string[] {
  const issues: string[] = [];
  if (draft.repositories.length > 500 || draft.projects.length > 500) issues.push("선택 항목이 너무 많아요.");
  if (!draft.repositories.some(r => r.uses.includes("document"))) issues.push("문서 저장소를 선택해 주세요.");
  if (new Set(draft.repositories.map(r => r.repository.id)).size !== draft.repositories.length) issues.push("저장소가 중복돼요.");
  if (new Set(draft.projects.map(p => p.id)).size !== draft.projects.length) issues.push("보드가 중복돼요.");
  for (const row of draft.repositories) {
    if (!row.repository.id.trim() || !row.repository.full_name.trim()) issues.push("저장소 식별 정보를 확인해 주세요.");
    if (row.uses.length === 0) issues.push(`${row.repository.full_name}: 용도를 선택해 주세요.`);
    const paths = row.folderRules.map(r => normalizeFolderPath(r.path));
    if (row.folderRules.length > 1000 || (row.uses.includes("document") && !row.folderRules.some(r => r.action === "include")) || new Set(paths).size !== paths.length || paths.some(p => p === null)) issues.push(`${row.repository.full_name}: 문서 폴더 규칙을 확인해 주세요.`);
  }
  if (draft.projects.some(p => !p.id.trim() || !p.owner.trim() || !Number.isSafeInteger(p.number) || p.number <= 0)) issues.push("보드 식별 정보를 확인해 주세요.");
  if (draft.defaultProjectId !== null && !draft.projects.some(p => p.id === draft.defaultProjectId)) issues.push("기본 보드를 확인해 주세요.");
  return issues;
}
export function normalizeFolderPath(path: string): string | null {
  const normalized = path.replaceAll("\\", "/");
  if (!normalized.trim() || normalized.includes("\0") || normalized.startsWith("/") || /^[a-z]:/i.test(normalized) || normalized.split("/").includes("..")) return null;
  return normalized.split("/").filter(part => part !== "" && part !== ".").join("/") || ".";
}
export function canReviewEdit(state: WorkspaceEditState, nowUnix = Math.floor(Date.now() / 1000)): boolean {
  const summary = summarizeEdit(state);
  return state.status === "active" && nowUnix < state.session.expiresAtUnix && editIssues(state.draft).length === 0 && (summary.repositories.length > 0 || summary.projects.length > 0 || summary.defaultProject !== null);
}

import type { GithubRepositorySummary, Page } from "@/features/workspace-connection/model/protocol";

export interface WorkspaceSourceRef { repositoryId: string; fullName: string }
export interface WorkspaceError { code: string; message: string; recovery: string | null; details: Record<string, string> }
export interface WorkspaceProvenance {
  source: WorkspaceSourceRef; branch: string; commit: string; path: string;
  fetchedAtUnix: number; freshness: "live" | "stale"; sourceIsFork: boolean;
}
export interface SharedRepository { id: string; full_name: string; [key: string]: unknown }
export interface FolderScopeRule {
  path: string;
  action: "include" | "exclude";
  [key: string]: unknown;
}
export type DocumentRepository = {
  repository: SharedRepository;
  [key: string]: unknown;
} & (
  | { roots: Array<{ path: string; exclude?: string[]; [key: string]: unknown }>; rules?: never }
  | { rules: FolderScopeRule[]; roots?: never }
);
export interface SharedWorkspaceDefinition {
  id: string; name: string; sourceRepository: WorkspaceSourceRef;
  docsRepository: SharedRepository; docsRepositoryInferred: boolean; documentRoots: string[];
  documentRepositories: DocumentRepository[];
  codeRepositories: Array<{ key: string; label: string; github: SharedRepository; roles?: Array<"planning" | "design" | "frontend" | "backend">; [key: string]: unknown }>;
  projects: Array<{ id: string; owner: string; number: number; scope?: "organization" | "user"; [key: string]: unknown }>;
  defaultProjectId: string | null; provenance: WorkspaceProvenance;
  projectTitles?: Record<string, string>;
  configFingerprint: string; targetFingerprint: string;
  rules: { path: string; text: string; url: string } | null;
  targetAccess: Array<{ target: string; available: boolean; error: WorkspaceError | null }>;
  warnings: string[]; registrationRequired: boolean;
}
export type SharedWorkspaceLookup =
  | { status: "found"; workspace: SharedWorkspaceDefinition }
  | { status: "missing"; provenance: WorkspaceProvenance }
  | { status: "invalid"; provenance: WorkspaceProvenance; diagnostics: Array<{ path: string; message: string }> }
  | { status: "unavailable"; provenance: WorkspaceProvenance | null; error: WorkspaceError }
  | { status: "empty_repository"; source: WorkspaceSourceRef };
export interface RegistrationPreview {
  previewId: string | null; expiresAtUnix: number | null; requiresForkConfirmation: boolean; lookup: SharedWorkspaceLookup;
}
export interface RegistrationConfirmation { accept: boolean; acknowledgeFork: boolean }
export interface WorkspaceRegistration {
  workspaceId: string; source: WorkspaceSourceRef; acceptedCommit: string;
  acceptedConfigFingerprint: string; acceptedTargetFingerprint: string; legacyIds: string[];
}
export interface ManagedWorkspaceDetail { workspace: SharedWorkspaceDefinition; registration: WorkspaceRegistration }
export type RepositoryPage = Page<GithubRepositorySummary>;
export interface FolderRequest { repositoryId: string; parent: string; commit?: string | null; continuation?: string | null }
export interface FolderNode { path: string; name: string }
export interface FolderPage {
  repository: SharedRepository; commit: string; parent: string; nodes: FolderNode[];
  hasMore: boolean; continuation: string | null; truncated: boolean; recursiveFallback: boolean;
}
export interface ProjectCandidate { id: string; owner: string; number: number; title: string; scope: "organization" | "user" }
export interface ProjectCandidatePage { items: ProjectCandidate[]; hasMore: boolean; continuation: string | null; truncated: boolean }
export type ProjectCandidateRequest = { kind: "reference"; url: string } | { kind: "selected"; project: SharedWorkspaceDefinition["projects"][number] };

export type ManagedWorkspaceRead =
  | { status: "live"; detail: ManagedWorkspaceDetail }
  | { status: "stale"; detail: ManagedWorkspaceDetail; error: WorkspaceError }
  | { status: "unavailable"; source: WorkspaceSourceRef; error: WorkspaceError }
  | { status: "legacy"; workspace: import("@/features/docs-repository/DocsRepositoryGateway").HubWorkspace };
export interface ManagedWorkspaceSummary {
  id: string; title: string | null; source: WorkspaceSourceRef | null;
  status: "live" | "stale" | "unavailable" | "legacy"; error: WorkspaceError | null;
}
export interface ManagedWorkspaceList { workspaces: ManagedWorkspaceSummary[]; legacyError: WorkspaceError | null }

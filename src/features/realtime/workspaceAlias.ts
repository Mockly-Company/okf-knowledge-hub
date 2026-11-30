import type { HubWorkspace } from "@/features/docs-repository/DocsRepositoryGateway";
import type { SharedWorkspaceRecord } from "./model";

function normalizeIdentifier(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function normalizeFullName(value: string | null | undefined): string | null {
  const normalized = normalizeIdentifier(value);
  return normalized ? normalized.toLocaleLowerCase() : null;
}

function parseTimestamp(iso: string | null | undefined): number {
  if (!iso) {
    return 0;
  }
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function recordHasProjectConstraint(record: SharedWorkspaceRecord): boolean {
  return Boolean(
    normalizeIdentifier(record.projectId) ||
      (normalizeFullName(record.projectOwner) && record.projectNumber != null) ||
      normalizeIdentifier(record.projectTitle),
  );
}

/**
 * 로컬 워크스페이스와 팀 공유 워크스페이스 레코드가 같은
 * (GitHub Project + 문서 저장소) 조합을 가리키는지 판별한다.
 */
export function isSameWorkspaceCombination(
  workspace: HubWorkspace,
  record: SharedWorkspaceRecord,
): boolean {
  const recordRepoId = normalizeIdentifier(
    record.docsRepositoryId ?? record.baseRepositoryId,
  );
  const recordRepoFullName = normalizeFullName(
    record.docsRepositoryFullName ?? record.baseRepositoryFullName,
  );
  const wsRepoId = normalizeIdentifier(workspace.docsRepository?.repositoryId);
  const wsRepoFullName = normalizeFullName(workspace.docsRepository?.fullName);

  const repoMatches =
    (wsRepoId !== null && recordRepoId !== null && wsRepoId === recordRepoId) ||
    (wsRepoFullName !== null &&
      recordRepoFullName !== null &&
      wsRepoFullName === recordRepoFullName);

  if (!repoMatches) {
    return false;
  }

  const recordProjectId = normalizeIdentifier(record.projectId);
  const recordProjectOwner = normalizeFullName(record.projectOwner);
  const recordProjectNumber = record.projectNumber ?? null;
  const recordProjectTitle = normalizeIdentifier(record.projectTitle);

  if (!recordHasProjectConstraint(record)) {
    return workspace.project === null;
  }

  if (!workspace.project) {
    return false;
  }

  if (recordProjectId !== null) {
    return workspace.project.id === recordProjectId;
  }

  if (recordProjectOwner !== null && recordProjectNumber !== null) {
    return (
      normalizeFullName(workspace.project.owner) === recordProjectOwner &&
      workspace.project.number === recordProjectNumber
    );
  }

  if (recordProjectTitle !== null) {
    return workspace.project.title.trim() === recordProjectTitle;
  }

  return false;
}

function conflictsWithWorkspace(
  workspace: HubWorkspace,
  record: SharedWorkspaceRecord,
): boolean {
  const recordRepoFullName = normalizeFullName(
    record.docsRepositoryFullName ?? record.baseRepositoryFullName,
  );
  const wsRepoFullName = normalizeFullName(workspace.docsRepository?.fullName);
  if (
    recordRepoFullName !== null &&
    wsRepoFullName !== null &&
    recordRepoFullName !== wsRepoFullName
  ) {
    return true;
  }

  const recordProjectId = normalizeIdentifier(record.projectId);
  if (recordProjectId !== null) {
    if (!workspace.project || workspace.project.id !== recordProjectId) {
      return true;
    }
  } else if (!recordHasProjectConstraint(record) && workspace.project !== null) {
    return true;
  }

  return false;
}

/**
 * 워크스페이스에 대응하는 팀 공유 레코드를 찾는다.
 * 1순위: (Project + 문서 저장소) 조합 일치 (그중 workspaceId 일치 > 최신 updatedAt 순)
 * 2순위: 조합 충돌 없이 workspaceId 일치
 */
export function findMatchingSharedWorkspace(
  workspace: HubWorkspace | null | undefined,
  sharedWorkspaces: readonly SharedWorkspaceRecord[] | null | undefined,
): SharedWorkspaceRecord | null {
  if (!workspace || !sharedWorkspaces || sharedWorkspaces.length === 0) {
    return null;
  }

  const namedRecords = sharedWorkspaces.filter(
    (record) => normalizeIdentifier(record.name) !== null,
  );
  if (namedRecords.length === 0) {
    return null;
  }

  const combinationMatches = namedRecords.filter((record) =>
    isSameWorkspaceCombination(workspace, record),
  );
  if (combinationMatches.length > 0) {
    combinationMatches.sort((a, b) => {
      const aExactId = a.workspaceId === workspace.id ? 1 : 0;
      const bExactId = b.workspaceId === workspace.id ? 1 : 0;
      if (aExactId !== bExactId) {
        return bExactId - aExactId;
      }
      return parseTimestamp(b.updatedAt) - parseTimestamp(a.updatedAt);
    });
    return combinationMatches[0] ?? null;
  }

  const idMatches = namedRecords.filter(
    (record) =>
      record.workspaceId === workspace.id &&
      !conflictsWithWorkspace(workspace, record),
  );
  if (idMatches.length > 0) {
    idMatches.sort(
      (a, b) => parseTimestamp(b.updatedAt) - parseTimestamp(a.updatedAt),
    );
    return idMatches[0] ?? null;
  }

  return null;
}

export function resolveWorkspaceAlias(
  workspace: HubWorkspace | null | undefined,
  sharedWorkspaces: readonly SharedWorkspaceRecord[] | null | undefined,
): string | null {
  const matched = findMatchingSharedWorkspace(workspace, sharedWorkspaces);
  return normalizeIdentifier(matched?.name);
}

export function resolveWorkspaceDisplayTitle(
  workspace: HubWorkspace | null | undefined,
  sharedWorkspaces: readonly SharedWorkspaceRecord[] | null | undefined,
  fallback = "연결된 워크스페이스 없음",
): string {
  if (!workspace) {
    return fallback;
  }
  return resolveWorkspaceAlias(workspace, sharedWorkspaces) ?? workspace.title;
}

export function resolveWorkspaceTitleById(
  workspaceId: string,
  fallbackTitle: string,
  workspaces: readonly HubWorkspace[] | null | undefined,
  sharedWorkspaces: readonly SharedWorkspaceRecord[] | null | undefined,
): string {
  const matchedWorkspace = workspaces?.find((item) => item.id === workspaceId);
  if (matchedWorkspace) {
    const alias = resolveWorkspaceAlias(matchedWorkspace, sharedWorkspaces);
    if (alias) {
      return alias;
    }
    return fallbackTitle || matchedWorkspace.title;
  }

  const directMatch = sharedWorkspaces
    ?.filter(
      (record) =>
        record.workspaceId === workspaceId &&
        normalizeIdentifier(record.name) !== null,
    )
    .sort((a, b) => parseTimestamp(b.updatedAt) - parseTimestamp(a.updatedAt))[0];

  return normalizeIdentifier(directMatch?.name) ?? fallbackTitle;
}

import { Download, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useContext, useEffect, useId, useMemo, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { StatusBadge } from "@/components/patterns/StatusBadge";
import { Button, IconButton } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { StatusFeedback } from "@/components/ui/status-feedback";
import { useOptionalActiveProject } from "@/features/active-project/ActiveProjectProvider";
import { aiKeys } from "@/features/ai/queryKeys";
import { currentDocsRepositoryKey } from "@/features/docs-repository/ProjectDocsRepository";
import { useOptionalDocuments } from "@/features/documents/DocumentsProvider";
import type { ResolvedGithubProject } from "@/features/project-board/model";
import type { GithubRepositorySummary } from "@/features/workspace-connection/model/protocol";
import type {
  RepositoryPage,
  WorkspaceSourceRef,
} from "@/features/workspace-management/model";
import { sharedRepositoryGateway } from "@/features/docs-repository/ProjectDocsRepository";
import type { SharedWorkspaceRecord } from "./model";
import { useOptionalRealtimeHub } from "./RealtimeHubProvider";

export interface SharedWorkspacesPanelProps {
  registeredWorkspaceIds?: Set<string>;
  onImport?(source: WorkspaceSourceRef): void;
  listRepositories?: (cursor?: string) => Promise<RepositoryPage>;
  onComboApplied?(): void;
}

function describeActionError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim() !== "") {
    return error.message;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message: unknown }).message === "string" &&
    (error as { message: string }).message.trim() !== ""
  ) {
    return (error as { message: string }).message;
  }
  return fallback;
}

export function SharedWorkspacesPanel({
  registeredWorkspaceIds,
  onImport,
  listRepositories,
  onComboApplied,
}: SharedWorkspacesPanelProps) {
  const realtime = useOptionalRealtimeHub();
  const activeProject = useOptionalActiveProject();
  const documents = useOptionalDocuments();
  const queryClient = useContext(QueryClientContext);

  const aliasInputId = useId();
  const projectSelectId = useId();
  const repoSelectId = useId();

  const [formOpen, setFormOpen] = useState(false);
  const [alias, setAlias] = useState("");
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [selectedRepoId, setSelectedRepoId] = useState("");
  const [projects, setProjects] = useState<ResolvedGithubProject[]>([]);
  const [repositories, setRepositories] = useState<GithubRepositorySummary[]>([]);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const localProjects = useMemo(() => {
    const map = new Map<string, ResolvedGithubProject>();
    for (const ws of activeProject?.workspaces ?? []) {
      if (ws.project) {
        map.set(ws.project.id, ws.project);
      }
    }
    return map;
  }, [activeProject?.workspaces]);

  const localRepos = useMemo(() => {
    const map = new Map<string, GithubRepositorySummary>();
    for (const ws of activeProject?.workspaces ?? []) {
      if (ws.docsRepository) {
        const parts = ws.docsRepository.fullName.split("/");
        map.set(ws.docsRepository.repositoryId, {
          id: ws.docsRepository.repositoryId,
          owner: parts[0] ?? "",
          name: parts[1] ?? ws.docsRepository.fullName,
          fullName: ws.docsRepository.fullName,
          defaultBranch: null,
          isEmpty: false,
        });
      }
    }
    return map;
  }, [activeProject?.workspaces]);

  useEffect(() => {
    if (!formOpen) {
      return;
    }
    let cancelled = false;
    setLoadingOptions(true);
    setActionError(null);

    const fetchProjects = async () => {
      const merged = new Map(localProjects);
      if (activeProject) {
        try {
          const result = await activeProject.searchProjects();
          for (const p of result.projects) {
            merged.set(p.id, p);
          }
        } catch {
          // Keep locally known projects even if network search fails.
        }
      }
      if (!cancelled) {
        setProjects(
          [...merged.values()].sort((a, b) => a.title.localeCompare(b.title)),
        );
      }
    };

    const fetchRepositories = async () => {
      const merged = new Map(localRepos);
      const repoFetcher =
        listRepositories ??
        ((cursor?: string) => sharedRepositoryGateway.listRepositories(cursor));
      try {
        let cursor: string | undefined;
        const seen = new Set<string>();
        for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
          const page = await repoFetcher(cursor);
          for (const repo of page.items) {
            merged.set(repo.id, repo);
          }
          if (!page.nextCursor || seen.has(page.nextCursor)) {
            break;
          }
          seen.add(page.nextCursor);
          cursor = page.nextCursor;
        }
      } catch {
        // Keep locally known repositories if listing fails in test/offline env.
      }
      if (!cancelled) {
        setRepositories(
          [...merged.values()].sort((a, b) =>
            a.fullName.localeCompare(b.fullName),
          ),
        );
      }
    };

    void Promise.all([fetchProjects(), fetchRepositories()]).finally(() => {
      if (!cancelled) {
        setLoadingOptions(false);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [activeProject, formOpen, listRepositories, localProjects, localRepos]);

  if (!realtime || realtime.status.state !== "connected") {
    return null;
  }

  const refreshConnectedDocs = async () => {
    if (queryClient) {
      await queryClient.invalidateQueries({
        queryKey: currentDocsRepositoryKey,
      });
      await queryClient.invalidateQueries({ queryKey: aiKeys.agentsMd });
    }
    documents?.retrySession();
  };

  const isPresetConnected = (item: SharedWorkspaceRecord): boolean => {
    const targetRepoFullName =
      item.docsRepositoryFullName ?? item.baseRepositoryFullName;
    if (activeProject && item.projectId) {
      return activeProject.workspaces.some(
        (ws) =>
          ws.project?.id === item.projectId &&
          (ws.docsRepository?.fullName ?? null) === targetRepoFullName,
      );
    }
    if (activeProject && !item.projectId) {
      const matchesStandalone = activeProject.workspaces.some(
        (ws) =>
          ws.project === null &&
          ws.docsRepository?.fullName === targetRepoFullName,
      );
      if (matchesStandalone) {
        return true;
      }
    }
    return Boolean(registeredWorkspaceIds?.has(item.workspaceId));
  };

  const handleSubmitPreset = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedAlias = alias.trim();
    const repo = repositories.find((item) => item.id === selectedRepoId);
    if (!trimmedAlias || !repo) {
      setActionError("별칭과 문서 저장소를 모두 선택해 주세요.");
      return;
    }
    const project = projects.find((item) => item.id === selectedProjectId) ?? null;
    setSubmitting(true);
    setActionError(null);
    try {
      const workspaceId =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `preset-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await realtime.publishSharedWorkspace({
        workspaceId,
        baseRepositoryId: repo.id,
        baseRepositoryFullName: repo.fullName,
        name: trimmedAlias,
        docsRepositoryId: repo.id,
        docsRepositoryFullName: repo.fullName,
        projectId: project?.id ?? null,
        projectOwner: project?.owner ?? null,
        projectNumber: project?.number ?? null,
        projectTitle: project?.title ?? null,
        projectScope: project?.scope ?? null,
      });
      setAlias("");
      setSelectedProjectId("");
      setSelectedRepoId("");
      setFormOpen(false);
    } catch (error) {
      setActionError(
        describeActionError(error, "팀 공유 조합을 등록하지 못했습니다."),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleApplyPreset = async (item: SharedWorkspaceRecord) => {
    setActionError(null);
    if (
      item.projectId &&
      item.projectOwner &&
      item.projectNumber &&
      item.projectTitle &&
      activeProject
    ) {
      setApplyingId(item.workspaceId);
      try {
        await activeProject.createProjectWorkspace(
          {
            id: item.projectId,
            owner: item.projectOwner,
            number: item.projectNumber,
            title: item.projectTitle,
            scope: item.projectScope ?? "organization",
          },
          {
            repositoryId: item.docsRepositoryId ?? item.baseRepositoryId,
            fullName:
              item.docsRepositoryFullName ?? item.baseRepositoryFullName,
          },
        );
        await refreshConnectedDocs();
        onComboApplied?.();
      } catch (error) {
        setActionError(
          describeActionError(error, "선택한 조합을 불러오지 못했습니다."),
        );
      } finally {
        setApplyingId(null);
      }
      return;
    }

    if (onImport) {
      onImport({
        repositoryId: item.baseRepositoryId,
        fullName: item.baseRepositoryFullName,
      });
      return;
    }

    if (activeProject) {
      setApplyingId(item.workspaceId);
      try {
        await activeProject.createStandaloneWorkspace(
          item.docsRepositoryId ?? item.baseRepositoryId,
          item.docsRepositoryFullName ?? item.baseRepositoryFullName,
        );
        await refreshConnectedDocs();
        onComboApplied?.();
      } catch (error) {
        setActionError(
          describeActionError(error, "저장소 조합을 불러오지 못했습니다."),
        );
      } finally {
        setApplyingId(null);
      }
    }
  };

  const handleDeletePreset = async (workspaceId: string) => {
    setDeletingId(workspaceId);
    setActionError(null);
    try {
      await realtime.deleteSharedWorkspace(workspaceId);
    } catch (error) {
      setActionError(
        describeActionError(error, "공유 조합을 삭제하지 못했습니다."),
      );
    } finally {
      setDeletingId(null);
    }
  };

  const items = realtime.sharedWorkspaces;

  return (
    <section
      aria-labelledby="shared-workspaces-heading"
      className="mt-[var(--space-6)] rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface)] p-[var(--space-4)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-[var(--space-2)]">
        <div className="flex items-center gap-[var(--space-2)]">
          <h3
            id="shared-workspaces-heading"
            className="m-0 text-[length:var(--font-group-size)] font-[number:var(--font-weight-section-title)] text-[var(--color-text-strong)]"
          >
            팀에서 공유된 워크스페이스
          </h3>
          <StatusBadge tone="info">{`${items.length}`}</StatusBadge>
        </div>
        <div className="flex items-center gap-[var(--space-2)]">
          <Button
            type="button"
            variant="secondary"
            onClick={() => setFormOpen((open) => !open)}
          >
            <Plus aria-hidden="true" strokeWidth={1.75} />
            {formOpen ? "닫기" : "조합 추가"}
          </Button>
          <IconButton
            label="공유 워크스페이스 새로고침"
            disabled={realtime.isLoadingSharedWorkspaces}
            onClick={() => void realtime.refreshSharedWorkspaces()}
          >
            <RefreshCw aria-hidden="true" strokeWidth={1.75} />
          </IconButton>
        </div>
      </div>

      <p className="m-0 mt-[var(--space-1)] text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
        팀원이 별칭과 함께 등록한 Project + 저장소 조합을 그대로 가져와 내 워크스페이스에 연결합니다.
      </p>

      {actionError ? (
        <StatusFeedback variant="field" tone="error" className="mt-[var(--space-3)]">
          {actionError}
        </StatusFeedback>
      ) : null}

      {formOpen ? (
        <form
          onSubmit={(event) => void handleSubmitPreset(event)}
          className="mt-[var(--space-3)] grid gap-[var(--space-3)] rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-canvas)] p-[var(--space-3)]"
        >
          {(activeProject?.workspaces.length ?? 0) > 0 ? (
            <div className="flex flex-wrap items-center gap-[var(--space-2)]">
              <span className="text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
                현재 연결에서 채우기:
              </span>
              {activeProject!.workspaces.map((ws) => (
                <Button
                  key={ws.id}
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setAlias(ws.title);
                    setSelectedProjectId(ws.project?.id ?? "");
                    setSelectedRepoId(ws.docsRepository?.repositoryId ?? "");
                    setActionError(null);
                  }}
                >
                  {ws.title}
                </Button>
              ))}
            </div>
          ) : null}

          <div className="grid gap-[var(--space-1)]">
            <label
              htmlFor={aliasInputId}
              className="text-[length:var(--font-meta-size)] font-[number:var(--font-weight-control)] text-[var(--color-text-strong)]"
            >
              별칭 / 제목
            </label>
            <Input
              id={aliasInputId}
              value={alias}
              onChange={(event) => setAlias(event.target.value)}
              placeholder="예: OkHub 정식 (hub-knowledge)"
              disabled={submitting}
            />
          </div>

          <div className="grid gap-[var(--space-2)] sm:grid-cols-2">
            <div className="grid gap-[var(--space-1)]">
              <label
                htmlFor={projectSelectId}
                className="text-[length:var(--font-meta-size)] font-[number:var(--font-weight-control)] text-[var(--color-text-strong)]"
              >
                GitHub Project
              </label>
              <select
                id={projectSelectId}
                value={selectedProjectId}
                onChange={(event) => setSelectedProjectId(event.target.value)}
                disabled={submitting || loadingOptions}
                className="h-[var(--control-height)] min-w-0 rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[var(--color-text-strong)]"
              >
                <option value="">Project 없이 문서 저장소만</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {`${project.title} (${project.owner} #${project.number})`}
                  </option>
                ))}
              </select>
            </div>

            <div className="grid gap-[var(--space-1)]">
              <label
                htmlFor={repoSelectId}
                className="text-[length:var(--font-meta-size)] font-[number:var(--font-weight-control)] text-[var(--color-text-strong)]"
              >
                문서 저장소 (Repo)
              </label>
              <select
                id={repoSelectId}
                value={selectedRepoId}
                onChange={(event) => setSelectedRepoId(event.target.value)}
                disabled={submitting || loadingOptions}
                className="h-[var(--control-height)] min-w-0 rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[var(--color-text-strong)]"
              >
                <option value="">저장소를 선택하세요</option>
                {repositories.map((repo) => (
                  <option key={repo.id} value={repo.id}>
                    {repo.fullName}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex justify-end gap-[var(--space-2)]">
            <Button
              type="button"
              variant="ghost"
              disabled={submitting}
              onClick={() => setFormOpen(false)}
            >
              취소
            </Button>
            <Button type="submit" loading={submitting}>
              조합 등록
            </Button>
          </div>
        </form>
      ) : null}

      {items.length === 0 ? (
        <p className="m-0 mt-[var(--space-3)] text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
          등록된 팀 공유 워크스페이스 조합이 없습니다.
        </p>
      ) : (
        <ul className="m-0 mt-[var(--space-3)] grid list-none gap-[var(--space-2)] p-0">
          {items.map((item) => {
            const connected = isPresetConnected(item);
            const repoFullName =
              item.docsRepositoryFullName ?? item.baseRepositoryFullName;
            return (
              <li
                key={item.workspaceId}
                className="flex flex-wrap items-center justify-between gap-[var(--space-3)] rounded-[var(--radius-md)] border border-[var(--color-border)] px-[var(--space-3)] py-[var(--space-2)]"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-[var(--space-2)]">
                    <span className="truncate font-[number:var(--font-weight-control)] text-[var(--color-text-strong)]">
                      {item.name}
                    </span>
                    {connected ? (
                      <StatusBadge tone="success">현재 연결됨</StatusBadge>
                    ) : null}
                  </div>
                  <div className="truncate text-[length:var(--font-meta-size)] text-[var(--color-text-muted)]">
                    {item.projectTitle
                      ? `Project: ${item.projectTitle}${item.projectOwner && item.projectNumber ? ` (${item.projectOwner} #${item.projectNumber})` : ""} · `
                      : "문서 저장소 단독 · "}
                    {`Repo: ${repoFullName} · 공유 @${item.updatedByLogin}`}
                  </div>
                </div>
                <div className="flex items-center gap-[var(--space-1)]">
                  <Button
                    type="button"
                    variant="secondary"
                    loading={applyingId === item.workspaceId}
                    onClick={() => void handleApplyPreset(item)}
                  >
                    <Download aria-hidden="true" strokeWidth={1.75} />
                    {connected ? "다시 적용" : "가져오기"}
                  </Button>
                  <IconButton
                    label="공유 조합 삭제"
                    disabled={deletingId === item.workspaceId}
                    onClick={() => void handleDeletePreset(item.workspaceId)}
                  >
                    <Trash2 aria-hidden="true" strokeWidth={1.75} />
                  </IconButton>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

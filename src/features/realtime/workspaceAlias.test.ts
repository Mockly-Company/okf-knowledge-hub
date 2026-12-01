import { describe, expect, it } from "vitest";
import type { HubWorkspace } from "@/features/docs-repository/DocsRepositoryGateway";
import type { SharedWorkspaceRecord } from "./model";
import {
  findMatchingSharedWorkspace,
  isSameWorkspaceCombination,
  resolveWorkspaceAlias,
  resolveWorkspaceDisplayTitle,
  resolveWorkspaceTitleById,
} from "./workspaceAlias";

function makeRecord(
  overrides: Partial<SharedWorkspaceRecord> = {},
): SharedWorkspaceRecord {
  return {
    workspaceId: "preset-1",
    installationId: 1001,
    baseRepositoryId: "R_hub",
    baseRepositoryFullName: "Mockly-Company/hub-knowledge",
    name: "OkHub 정식",
    docsRepositoryId: "R_hub",
    docsRepositoryFullName: "Mockly-Company/hub-knowledge",
    projectId: "PVT_101",
    projectOwner: "Mockly-Company",
    projectNumber: 5,
    projectTitle: "OkHub Board",
    projectScope: "organization",
    updatedByLogin: "alice",
    updatedAt: "2026-11-30T10:00:00Z",
    ...overrides,
  };
}

const projectWorkspace: HubWorkspace = {
  id: "PVT_101",
  title: "OkHub Board",
  project: {
    id: "PVT_101",
    owner: "Mockly-Company",
    number: 5,
    title: "OkHub Board",
    scope: "organization",
  },
  docsRepository: {
    repositoryId: "R_hub",
    fullName: "Mockly-Company/hub-knowledge",
  },
};

const standaloneWorkspace: HubWorkspace = {
  id: "repo:R_docs",
  title: "Mockly-Company/solo-docs",
  project: null,
  docsRepository: {
    repositoryId: "R_docs",
    fullName: "Mockly-Company/solo-docs",
  },
};

describe("workspaceAlias", () => {
  it("matches Project + docs repository combinations even when workspaceId differs", () => {
    const shared = [makeRecord()];

    expect(isSameWorkspaceCombination(projectWorkspace, shared[0]!)).toBe(true);
    expect(resolveWorkspaceAlias(projectWorkspace, shared)).toBe("OkHub 정식");
    expect(resolveWorkspaceDisplayTitle(projectWorkspace, shared)).toBe(
      "OkHub 정식",
    );
  });

  it("matches repository fullName case-insensitively when repositoryId differs", () => {
    const shared = [
      makeRecord({
        baseRepositoryId: "legacy-id",
        docsRepositoryId: null,
        docsRepositoryFullName: "mockly-company/HUB-KNOWLEDGE",
      }),
    ];

    expect(resolveWorkspaceAlias(projectWorkspace, shared)).toBe("OkHub 정식");
  });

  it("distinguishes different docs repositories under the same GitHub Project", () => {
    const shared = [
      makeRecord({
        workspaceId: "preset-prod",
        name: "OkHub 정식",
        baseRepositoryId: "R_hub",
        docsRepositoryId: "R_hub",
        docsRepositoryFullName: "Mockly-Company/hub-knowledge",
      }),
      makeRecord({
        workspaceId: "preset-test",
        name: "OkHub 테스트",
        baseRepositoryId: "R_test",
        docsRepositoryId: "R_test",
        docsRepositoryFullName: "Mockly-Company/okhub-existing-test",
      }),
    ];

    const testWorkspace: HubWorkspace = {
      ...projectWorkspace,
      docsRepository: {
        repositoryId: "R_test",
        fullName: "Mockly-Company/okhub-existing-test",
      },
    };

    expect(resolveWorkspaceDisplayTitle(projectWorkspace, shared)).toBe(
      "OkHub 정식",
    );
    expect(resolveWorkspaceDisplayTitle(testWorkspace, shared)).toBe(
      "OkHub 테스트",
    );
  });

  it("matches standalone docs workspaces only with standalone shared presets", () => {
    const projectPreset = makeRecord({
      workspaceId: "preset-proj",
      name: "프로젝트 조합",
      baseRepositoryId: "R_docs",
      baseRepositoryFullName: "Mockly-Company/solo-docs",
      docsRepositoryId: "R_docs",
      docsRepositoryFullName: "Mockly-Company/solo-docs",
      projectId: "PVT_999",
      projectTitle: "Other Board",
    });
    const standalonePreset = makeRecord({
      workspaceId: "preset-solo",
      name: "사내 위키",
      baseRepositoryId: "R_docs",
      baseRepositoryFullName: "Mockly-Company/solo-docs",
      docsRepositoryId: "R_docs",
      docsRepositoryFullName: "Mockly-Company/solo-docs",
      projectId: null,
      projectOwner: null,
      projectNumber: null,
      projectTitle: null,
      projectScope: null,
    });

    expect(resolveWorkspaceAlias(standaloneWorkspace, [projectPreset])).toBeNull();
    expect(
      resolveWorkspaceAlias(standaloneWorkspace, [projectPreset, standalonePreset]),
    ).toBe("사내 위키");
  });

  it("prefers exact workspaceId match, then most recently updated record for duplicate combinations", () => {
    const older = makeRecord({
      workspaceId: "preset-old",
      name: "옛 별칭",
      updatedAt: "2026-11-29T10:00:00Z",
    });
    const newer = makeRecord({
      workspaceId: "preset-new",
      name: "최신 별칭",
      updatedAt: "2026-11-30T12:00:00Z",
    });

    expect(resolveWorkspaceAlias(projectWorkspace, [older, newer])).toBe(
      "최신 별칭",
    );

    const exactId = makeRecord({
      workspaceId: "PVT_101",
      name: "직접 연결 별칭",
      updatedAt: "2026-11-28T10:00:00Z",
    });
    expect(findMatchingSharedWorkspace(projectWorkspace, [newer, exactId])?.name).toBe(
      "직접 연결 별칭",
    );
  });

  it("does not apply an alias when workspaceId matches but docs repository or project constraint conflicts", () => {
    const conflictingRepo = makeRecord({
      workspaceId: "PVT_101",
      name: "다른 저장소 별칭",
      baseRepositoryId: "R_other",
      baseRepositoryFullName: "Mockly-Company/other-docs",
      docsRepositoryId: "R_other",
      docsRepositoryFullName: "Mockly-Company/other-docs",
    });

    const conflictingOwnerNumber = makeRecord({
      workspaceId: "PVT_101",
      name: "다른 보드 번호 별칭",
      projectId: null,
      projectOwner: "Mockly-Company",
      projectNumber: 99,
      projectTitle: "Other Board",
    });

    const conflictingTitle = makeRecord({
      workspaceId: "PVT_101",
      name: "다른 보드 제목 별칭",
      projectId: null,
      projectOwner: null,
      projectNumber: null,
      projectTitle: "Different Board",
    });

    const workspaceWithoutDocs: HubWorkspace = {
      ...projectWorkspace,
      docsRepository: null,
    };

    expect(resolveWorkspaceAlias(projectWorkspace, [conflictingRepo])).toBeNull();
    expect(resolveWorkspaceDisplayTitle(projectWorkspace, [conflictingRepo])).toBe(
      "OkHub Board",
    );
    expect(
      resolveWorkspaceAlias(workspaceWithoutDocs, [conflictingOwnerNumber]),
    ).toBeNull();
    expect(
      resolveWorkspaceAlias(workspaceWithoutDocs, [conflictingTitle]),
    ).toBeNull();
  });

  it("matches projectTitle case-insensitively when projectId and owner/number are omitted", () => {
    const titleOnlyRecord = makeRecord({
      workspaceId: "preset-title-only",
      name: "대소문자 무관 별칭",
      projectId: null,
      projectOwner: null,
      projectNumber: null,
      projectTitle: "  okhub board  ",
    });

    expect(resolveWorkspaceAlias(projectWorkspace, [titleOnlyRecord])).toBe(
      "대소문자 무관 별칭",
    );
  });

  it("falls back to workspace.title when no alias matches or shared names are blank", () => {
    const blank = makeRecord({ name: "   " });

    expect(resolveWorkspaceDisplayTitle(projectWorkspace, [blank])).toBe(
      "OkHub Board",
    );
    expect(resolveWorkspaceDisplayTitle(projectWorkspace, [])).toBe(
      "OkHub Board",
    );
    expect(resolveWorkspaceDisplayTitle(null, [])).toBe(
      "연결된 워크스페이스 없음",
    );
  });

  it("resolves workspace titles by workspaceId for dashboard and management lists", () => {
    const shared = [makeRecord({ name: "OkHub 정식" })];

    expect(
      resolveWorkspaceTitleById(
        "PVT_101",
        "OkHub Board",
        [projectWorkspace],
        shared,
      ),
    ).toBe("OkHub 정식");

    expect(
      resolveWorkspaceTitleById(
        "preset-1",
        "Fallback",
        [],
        shared,
      ),
    ).toBe("OkHub 정식");

    expect(
      resolveWorkspaceTitleById(
        "unknown-ws",
        "Fallback Title",
        [projectWorkspace],
        shared,
      ),
    ).toBe("Fallback Title");
  });
});

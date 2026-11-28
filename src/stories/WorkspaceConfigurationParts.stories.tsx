import { useMemo, useReducer } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor } from "storybook/test";
import { RepositoryPicker } from "@/features/workspace-management/RepositoryPicker";
import { RepositoryPurposePanel } from "@/features/workspace-management/RepositoryPurposePanel";
import { createEditState, workspaceEditReducer, type WorkspaceEditSession } from "@/features/workspace-management/workspace-edit";
import type { FolderPage, FolderRequest } from "@/features/workspace-management/model";

interface Args { view: "repositories" | "purposes"; count: number; folderCount: number }
function ConfigurationParts({ view, count, folderCount }: Args) {
  const seed = useMemo(() => {
    const draft = { repositories: Array.from({ length: count }, (_, i) => ({ repository: { id: `R${i}`, full_name: `example-team/${i === 0 ? "knowledge" : `repository-${i}`}` }, uses: [i === 0 ? "document" as const : "code" as const], folderRules: [{ path: ".", action: "include" as const }], codeEntries: [], documentExtra: {} })), projects: [], defaultProjectId: null };
    return { draftId: "EXAMPLE", workspaceId: "EXAMPLE_WORKSPACE", workspaceName: "Example", mode: "existing", source: { repositoryId: "R0", fullName: "example-team/knowledge" }, baseCommit: "a".repeat(40), baseConfigFingerprint: "fixture", expiresAtUnix: 9999999999, revision: 0, initialDraft: structuredClone(draft), draft } satisfies WorkspaceEditSession;
  }, [count]);
  const [state, dispatch] = useReducer(workspaceEditReducer, seed, value => createEditState(value, "fixture"));
  const gateway = useMemo(() => ({
    listRepositories: async () => ({ items: Array.from({ length: count }, (_, i) => ({ id: `R${i}`, owner: "example-team", name: `repository-${i}`, fullName: `example-team/${i === 0 ? "knowledge" : `repository-${i}`}`, defaultBranch: "main", isEmpty: false })), nextCursor: null }),
    listFolders: async (_draft: string, request: FolderRequest): Promise<FolderPage> => ({ repository: { id: request.repositoryId, full_name: "example-team/knowledge" }, commit: "a".repeat(40), parent: request.parent, nodes: request.parent === "." ? [{ path: "docs", name: "docs" }, { path: "src", name: "src" }] : request.parent === "docs" ? Array.from({ length: folderCount }, (_, i) => ({ path: `docs/section-${String(i).padStart(2, "0")}`, name: `section-${String(i).padStart(2, "0")}` })) : [], hasMore: false, continuation: null, truncated: false, recursiveFallback: false }),
  }), [count, folderCount]);
  return <main style={{ maxWidth: 1100, padding: 24, margin: "0 auto" }}><h1 style={{ fontSize: "var(--font-h1-size)", marginBottom: 24 }}>{view === "repositories" ? "저장소 선택" : "저장소 용도"}</h1>{view === "repositories" ? <RepositoryPicker state={state} authorityKey="fixture" dispatch={dispatch} gateway={gateway} onNext={() => {}} /> : <RepositoryPurposePanel state={state} authorityKey="fixture" dispatch={dispatch} gateway={gateway} onBack={() => {}} onNext={() => {}} />}</main>;
}
const meta = { id: "workspace-configuration-parts", title: "페이지/워크스페이스 구성 요소", component: ConfigurationParts, parameters: { layout: "fullscreen" }, args: { view: "purposes", count: 5, folderCount: 3 }, render: args => <ConfigurationParts key={`${args.view}:${args.count}:${args.folderCount}`} {...args} /> } satisfies Meta<typeof ConfigurationParts>;
export default meta;
type Story = StoryObj<typeof meta>;
export const RepositoriesEmpty: Story = { args: { view: "repositories", count: 0 } };
export const RepositoriesFive: Story = { args: { view: "repositories", count: 5 } };
export const RepositoriesMany: Story = { args: { view: "repositories", count: 12 } };
export const Purpose: Story = {};
export const ManyFolders: Story = { args: { folderCount: 30 } };
export const LayoutTest: Story = {
  args: { folderCount: 30 }, tags: ["!dev", "!autodocs"],
  play: async ({ canvas, canvasElement }) => {
    await canvas.findByRole("checkbox", { name: "docs" });
    await userEvent.click(canvas.getByRole("button", { name: "docs 펼치기" }));
    await canvas.findByRole("checkbox", { name: "docs/section-29" });
    const scroll = canvasElement.querySelector<HTMLElement>(".workspace-folder-viewport")!;
    const panel = canvasElement.querySelector<HTMLElement>(".workspace-purpose")!;
    const next = canvas.getByRole("button", { name: "다음" });
    const top = next.getBoundingClientRect().top, height = panel.getBoundingClientRect().height, scrollHeight = scroll.getBoundingClientRect().height;
    await expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
    scroll.scrollTop = scroll.scrollHeight;
    await waitFor(() => expect(next.getBoundingClientRect().top).toBe(top));
    await userEvent.click(canvas.getByRole("checkbox", { name: "문서" }));
    await expect(canvas.getByRole("checkbox", { name: "docs" })).toBeDisabled();
    await expect(panel.getBoundingClientRect().height).toBe(height);
    await expect(scroll.getBoundingClientRect().height).toBe(scrollHeight);
    await expect(next.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
  },
};

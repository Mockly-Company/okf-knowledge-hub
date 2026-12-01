import { useMemo } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { SettingsPage } from "@/pages/SettingsPage";
import { FakeWorkspaceManagementGateway, managementDefinition, managementSource } from "@/test/FakeWorkspaceManagementGateway";
import { withAppProviders } from "./decorators/AppProviders";
import { PageStoryFrame } from "./decorators/PageStoryFrame";

function ProductSettings({ empty = false, missingSettings = false, saveScenario = "saved" }: { empty?: boolean; missingSettings?: boolean; saveScenario?: "saved" | "unknown" | "retryable_once" }) {
  const gateway = useMemo(() => {
    const api = new FakeWorkspaceManagementGateway();
    api.saveScenario = saveScenario;
    if (empty) api.workspaces = { workspaces: [], legacyError: null };
    if (missingSettings) api.preview = {previewId:null,expiresAtUnix:null,requiresForkConfirmation:false,lookup:{status:"missing",provenance:managementDefinition.provenance}};
    const code = { key: "application", label: "Application", github: { id: "R_CODE", full_name: "example-team/application" }, roles: ["frontend" as const, "backend" as const] };
    const projects = [{ id: "P0", owner: "example-team", number: 1, scope: "organization" as const }, { id: "P1", owner: "example-team", number: 2, scope: "organization" as const }];
    if (api.readResult.status === "live") api.readResult = { status: "live", detail: { ...api.readResult.detail, workspace: { ...structuredClone(managementDefinition), registrationRequired: false, codeRepositories: [code], projects, projectTitles: { P0: "제품 개발", P1: "운영 개선" }, defaultProjectId: "P0" } } };
    api.editDraftFixture.draft.repositories.push({ repository: code.github, uses: ["code"], folderRules: [{ path: ".", action: "include" }], codeEntries: [code], documentExtra: {} });
    api.editDraftFixture.draft.projects = projects;
    api.editDraftFixture.draft.defaultProjectId = "P0";
    api.projectPage = { items: [...projects.map((p, i) => ({ ...p, title: i === 0 ? "제품 개발" : "운영 개선" })), { id: "P2", owner: "example-team", number: 3, title: "배포 준비", scope: "organization" }], hasMore: false, continuation: null, truncated: false };
    api.listRepositories = async () => ({ items: [{ id: managementSource.repositoryId, owner: "example-team", name: "knowledge", fullName: managementSource.fullName, defaultBranch: "main", isEmpty: false }, ...Array.from({ length: 11 }, (_, i) => ({ id: i === 0 ? "R_CODE" : `R_NEW${i}`, owner: "example-team", name: i === 0 ? "application" : `repository-${i}`, fullName: `example-team/${i === 0 ? "application" : `repository-${i}`}`, defaultBranch: "main", isEmpty: false }))], nextCursor: null });
    for (const id of [managementSource.repositoryId, "R_CODE", ...Array.from({ length: 10 }, (_, i) => `R_NEW${i + 1}`)]) {
      const ref = { id, full_name: id === managementSource.repositoryId ? managementSource.fullName : id === "R_CODE" ? "example-team/application" : `example-team/repository-${id.slice(5)}` };
      for (const [parent, paths] of [[".", ["docs", "src", "tests"]], ["docs", Array.from({ length: 30 }, (_, i) => `docs/section-${String(i).padStart(2, "0")}`)], ["src", []], ["tests", []]] as Array<[string, string[]]>) api.folderPages.set(`${id}:${parent}:`, { repository: ref, parent, commit: "a".repeat(40), nodes: paths.map(path => ({ path, name: path.split("/").at(-1)! })), hasMore: false, continuation: null, truncated: false, recursiveFallback: false });
    }
    return api;
  }, [empty, missingSettings, saveScenario]);
  return <PageStoryFrame><SettingsPage workspaceManagementGateway={gateway} buildInfoGateway={{ getBuildInfo: async () => ({ mode: "development", branch: "fixture", commit: "fixture", dirty: false, credentialBackend: "isolated fixture" }) }} /></PageStoryFrame>;
}
const meta = { id: "workspace-management-product", title: "화면/워크스페이스 관리", component: ProductSettings, parameters: { layout: "fullscreen" }, decorators: [withAppProviders({ router: { initialEntries: ["/settings?category=workspaces"] } })], args: { empty: false } } satisfies Meta<typeof ProductSettings>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Connected: Story = {};
export const Empty: Story = { args: { empty: true } };
export const NewWorkspace: Story = {args:{empty:true,missingSettings:true}};
async function exerciseCreation(canvasElement: HTMLElement, retry: boolean) {
  const canvas=within(canvasElement),page=within(canvasElement.ownerDocument.body);
  await userEvent.click(await canvas.findByRole("button",{name:"저장소에서 가져오기"}));
  const dialog=await page.findByRole("dialog");
  await userEvent.click(await within(dialog).findByRole("button",{name:managementSource.fullName}));
  await userEvent.type(await within(dialog).findByRole("textbox",{name:"워크스페이스 이름"}),"Product Team");
  await userEvent.click(within(dialog).getByRole("button",{name:"다음"}));
  await userEvent.click(await canvas.findByRole("checkbox",{name:managementSource.fullName}));
  await userEvent.click(canvas.getByRole("button",{name:"다음"}));
  const document=await canvas.findByRole("checkbox",{name:"문서"});await expect(document).not.toBeChecked();
  await userEvent.click(document);await canvas.findByRole("checkbox",{name:"docs"});
  await waitFor(()=>expect(canvas.getByRole("button",{name:"다음"})).toBeEnabled());await userEvent.click(canvas.getByRole("button",{name:"다음"}));
  await canvas.findByRole("heading",{level:2,name:"프로젝트 보드 선택"});await waitFor(()=>expect(canvas.getByRole("button",{name:"다음"})).toBeEnabled());
  await userEvent.click(canvas.getByRole("button",{name:"다음"}));await canvas.findByRole("heading",{level:2,name:"확인"});
  const connect=canvas.getByRole("button",{name:"연결"});await expect(connect.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
  await userEvent.click(connect);
  if (retry) {
    await expect(await canvas.findByText("GitHub에 연결하지 못했어요. 다시 시도해 주세요.")).toHaveAttribute("role", "alert");
    await expect(canvas.getByRole("heading", { level: 2, name: "확인" })).toBeVisible();
    await expect(connect).toBeEnabled();
    await userEvent.click(connect);
  }
  await expect(await canvas.findByRole("heading",{level:2,name:"Product Team"})).toBeVisible();
}
export const CreationTest: Story = {args:{empty:true,missingSettings:true},tags:["!dev","!autodocs"],play:({canvasElement})=>exerciseCreation(canvasElement, false)};
export const RetryableCreationTest: Story = {args:{empty:true,missingSettings:true,saveScenario:"retryable_once"},tags:["!dev","!autodocs"],play:({canvasElement})=>exerciseCreation(canvasElement, true)};
export const DetailEditingTest: Story = {
  tags: ["!dev", "!autodocs"],
  play: async ({ canvas, canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(await canvas.findByRole("button", { name: managementDefinition.name }));
    const edit = canvas.getByRole("button", { name: `${managementSource.fullName} 편집` });
    const editX = edit.getBoundingClientRect().left;
    await userEvent.click(edit);
    let dialog = await page.findByRole("dialog", { name: "저장소 편집" });
    await within(dialog).findByRole("checkbox", { name: "docs" });
    await Promise.all(dialog.getAnimations().map(animation => animation.finished));
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "코드" }));
    const height = dialog.getBoundingClientRect().height;
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "문서" }));
    await expect(dialog.getBoundingClientRect().height).toBe(height);
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "문서" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "적용" }));
    await waitFor(() => expect(page.queryByRole("dialog")).not.toBeInTheDocument());
    await expect(canvas.getByRole("button", { name: `${managementSource.fullName} 편집` }).getBoundingClientRect().left).toBe(editX);
    await userEvent.click(canvas.getByRole("button", { name: "보드 편집" }));
    dialog = await page.findByRole("dialog", { name: "프로젝트 보드 편집" });
    await userEvent.click(await within(dialog).findByRole("checkbox", { name: "배포 준비 · example-team #3" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "배포 준비 기본으로 설정" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "적용" }));
    await waitFor(() => expect(page.queryByRole("dialog")).not.toBeInTheDocument());
    const rows = [...canvasElement.querySelectorAll<HTMLElement>(".workspace-edit-row")];
    const markX = rows[0].querySelector(".workspace-change-mark")!.getBoundingClientRect().left;
    for (const row of rows) {
      await expect(row.querySelector(".workspace-change-mark")!.getBoundingClientRect().left).toBe(markX);
      const heading = row.closest("section")!.querySelector("h2")!;
      await expect(row.querySelector(".workspace-management-identity")!.getBoundingClientRect().left).toBe(heading.getBoundingClientRect().left);
    }
    await userEvent.click(canvas.getByRole("button", { name: "변경 저장" }));
    dialog = await page.findByRole("dialog", { name: "변경 내용 확인" });
    await Promise.all(dialog.getAnimations().map(animation => animation.finished));
    await expect(dialog.getBoundingClientRect().top).toBeGreaterThanOrEqual(23);
    await expect(dialog.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight - 23);
    await expect(within(dialog).getByRole("heading", { name: "기본 보드" })).toBeVisible();
  },
};
async function saveFlow(canvasElement: HTMLElement) {
  const canvas = within(canvasElement), page = within(canvasElement.ownerDocument.body);
  await userEvent.click(await canvas.findByRole("button",{name:managementDefinition.name}));
  await userEvent.click(await canvas.findByRole("button",{name:`${managementSource.fullName} 편집`}));
  let dialog = await page.findByRole("dialog",{name:"저장소 편집"});
  await within(dialog).findByRole("checkbox",{name:"docs"});
  await userEvent.click(within(dialog).getByRole("checkbox",{name:"코드"}));
  await userEvent.click(within(dialog).getByRole("button",{name:"적용"}));
  await waitFor(()=>expect(page.queryByRole("dialog")).not.toBeInTheDocument());
  await userEvent.click(canvas.getByRole("button",{name:"변경 저장"}));
  dialog = await page.findByRole("dialog",{name:"변경 내용 확인"});
  await userEvent.click(within(dialog).getByRole("button",{name:"저장"}));
  return canvas;
}
export const SaveTest: Story = { tags:["!dev","!autodocs"], play:async({canvasElement})=>{
  const canvas = await saveFlow(canvasElement);
  await expect(await canvas.findByText("저장했어요.")).toBeVisible();
  await expect(canvas.getAllByText("코드",{exact:true})).toHaveLength(2);
} };
export const UnknownSaveTest: Story = { args:{saveScenario:"unknown"}, tags:["!dev","!autodocs"], play:async({canvasElement})=>{
  const canvas = await saveFlow(canvasElement);
  const page = within(canvasElement.ownerDocument.body);
  const dialog = within(await page.findByRole("dialog",{name:"변경 내용 확인"}));
  await expect(await dialog.findByText("저장 결과를 확인하지 못했어요.")).toBeVisible();
  await userEvent.click(await dialog.findByRole("button",{name:"결과 확인"}));
  await waitFor(() => expect(page.queryByRole("dialog",{name:"변경 내용 확인"})).not.toBeInTheDocument());
  await expect(await canvas.findByText("저장했어요.")).toBeVisible();
} };
export const RetryableSaveTest: Story = { args:{saveScenario:"retryable_once"}, tags:["!dev","!autodocs"], play:async({canvasElement})=>{
  const canvas = await saveFlow(canvasElement);
  const page = within(canvasElement.ownerDocument.body);
  const dialog = within(await page.findByRole("dialog",{name:"변경 내용 확인"}));
  await expect(await dialog.findByRole("alert")).toHaveTextContent("다시 시도해 주세요.");
  await expect(dialog.getByRole("region",{name:"구성 내용"})).toBeVisible();
  await expect(dialog.queryByRole("button",{name:"결과 확인"})).not.toBeInTheDocument();
  await userEvent.dblClick(dialog.getByRole("button",{name:"저장"}));
  await waitFor(() => expect(page.queryByRole("dialog",{name:"변경 내용 확인"})).not.toBeInTheDocument());
  await expect(await canvas.findByText("저장했어요.")).toBeVisible();
} };

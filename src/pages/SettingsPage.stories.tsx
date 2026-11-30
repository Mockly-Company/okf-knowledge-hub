import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, waitFor } from "storybook/test";
import { SettingsPage } from "./SettingsPage";
import { withAppProviders } from "@/stories/decorators/AppProviders";
import { PageStoryFrame } from "@/stories/decorators/PageStoryFrame";
import { FakeAiGateway } from "@/test/FakeAiGateway";

const buildInfoGateway = { getBuildInfo: async () => ({ mode: "development" as const, branch: "feat/design-system-rollout", commit: "e25ad3f", dirty: true, credentialBackend: "system keychain" }) };
const meta = { id: "pages-settingspage", title: "화면/설정", component: SettingsPage, parameters: { layout: "fullscreen" }, decorators: [withAppProviders({ router: { initialEntries: ["/settings"] } })], render: () => <PageStoryFrame><SettingsPage buildInfoGateway={buildInfoGateway} /></PageStoryFrame> } satisfies Meta<typeof SettingsPage>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Display: Story = {};
export const Connections: Story = { play: async ({ canvas, userEvent }) => { await userEvent.click(await canvas.findByRole("button", { name: "외부 연결" })); await expect(canvas.getByRole("button", { name: "로그아웃" })).toBeVisible(); } };
export const LogoutConfirmation: Story = { play: async ({ canvas, userEvent }) => { await userEvent.click(await canvas.findByRole("button", { name: "외부 연결" })); await userEvent.click(await canvas.findByRole("button", { name: "로그아웃" })); await waitFor(() => expect(screen.getByRole("alertdialog")).toBeVisible()); } };
export const AppInformation: Story = { play: async ({ canvas, userEvent }) => { await userEvent.click(await canvas.findByRole("button", { name: "앱 정보" })); await expect(await canvas.findByText("system keychain")).toBeVisible(); } };

function aiStoryGateway(canEdit: boolean) {
  let content = Array.from({length:32},(_,index)=>`팀 규칙 ${index+1}: 변경 이유를 기록합니다.`).join("\n");
  let head = "first";
  return Object.assign(new FakeAiGateway(), {
    loadTeamRules: async () => ({content, template:"기본 규칙", repository:"example/team-docs", repositoryId:"example", head, canEdit}),
    saveTeamRules: async (_repositoryId:string, expected:string, next:string) => {
      if (!canEdit || expected!==head) throw new Error("저장할 수 없습니다.");
      content = next;
      head += "-saved";
    },
  });
}
function aiStory(canEdit:boolean): Story {
  return {
    render: () => <PageStoryFrame><SettingsPage buildInfoGateway={buildInfoGateway} aiGateway={aiStoryGateway(canEdit)}/></PageStoryFrame>,
    play: async ({canvas,userEvent}) => {
      await userEvent.click(await canvas.findByRole("button",{name:"AI 연동"}));
    },
  };
}
export const AiIntegration = aiStory(true);
export const AiIntegrationReadOnly = aiStory(false);
export const AiIntegrationRulesScrollbar: Story = {
  ...aiStory(true),
  play: async (context) => {
    await AiIntegration.play?.(context);
    const { canvas, userEvent } = context;
    await userEvent.click(await canvas.findByText("워크스페이스 규칙", { selector: "summary", exact: false }));
    const preview = await canvas.findByLabelText("워크스페이스 규칙 미리보기");
    const edit = canvas.getByRole("button", { name: "워크스페이스 규칙 편집" });
    await expect(preview.scrollHeight).toBeGreaterThan(preview.clientHeight);
    const before = edit.getBoundingClientRect();
    const previewBox = preview.getBoundingClientRect();
    const scrollbarWidth = preview.offsetWidth - preview.clientWidth;
    await expect(previewBox.right - scrollbarWidth - before.right).toBeGreaterThanOrEqual(8);
    await expect(Math.abs(before.top - preview.getBoundingClientRect().top)).toBeLessThan(before.height);
    preview.scrollTop = preview.scrollHeight;
    await expect(preview.scrollTop).toBeGreaterThan(0);
    await expect(edit.getBoundingClientRect().top).toBe(before.top);
    await expect(edit.getBoundingClientRect().left).toBe(before.left);
  },
};
export const AiIntegrationKeyboardFocus: Story = {
  ...aiStory(true),
  play: async (context) => {
    await AiIntegration.play?.(context);
    const { canvas, userEvent } = context;
    const heading = await canvas.findByText("워크스페이스 규칙", { selector: "summary", exact: false });
    const restingBackground = getComputedStyle(heading).backgroundColor;
    heading.focus();
    await userEvent.keyboard("[Space]");
    await expect(heading.matches(":focus-visible")).toBe(true);
    await expect(getComputedStyle(heading).boxShadow).toBe("none");
    await expect(getComputedStyle(heading).outlineStyle).toBe("solid");
    await expect(getComputedStyle(heading).outlineWidth).toBe("1px");
    await expect(getComputedStyle(heading).backgroundColor).toBe(restingBackground);
  },
};

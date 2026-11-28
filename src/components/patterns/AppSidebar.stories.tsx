import { createRef, useMemo } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { AppSidebar } from "./AppSidebar";
import { documentFixtures } from "@/stories/fixtures/documents";
import { withAppProviders } from "@/stories/decorators/AppProviders";
import { ActiveProjectProvider, LAST_ACTIVE_PROJECT_KEY } from "@/features/active-project/ActiveProjectProvider";
import { FakeDocsRepositoryGateway } from "@/test/FakeDocsRepositoryGateway";
import { FakeProjectBoardGateway } from "@/test/FakeProjectBoardGateway";

function RegisteredSidebarPreview() {
  const gateways=useMemo(()=>{
    const docs=new FakeDocsRepositoryGateway();
    const id="d5b90530-6041-47e3-a348-2bff3642d5fb";
    docs.workspaces=[{id,title:"Example documentation",project:null,docsRepository:{repositoryId:"R_DOCS",fullName:"example-team/docs"}}];
    docs.listWorkspaces=async()=>({workspaces:docs.workspaces,activeWorkspaceId:docs.activeWorkspaceId,activeDocsConnected:docs.activeWorkspaceId!==null,registeredWorkspaceIds:[id]});
    return {docs,projects:FakeProjectBoardGateway.empty()};
  },[]);
  return <ActiveProjectProvider projectGateway={gateways.projects} docsRepositoryGateway={gateways.docs}><SidebarPreview docsRepositoryGateway={gateways.docs} /></ActiveProjectProvider>;
}

function SidebarPreview({ docsRepositoryGateway }: { docsRepositoryGateway?: FakeDocsRepositoryGateway }) {
  return (
    <div className="min-h-dvh max-w-[280px]">
      <AppSidebar collapseButtonRef={createRef<HTMLButtonElement>()} onCollapse={() => {}} docsRepositoryGateway={docsRepositoryGateway} />
    </div>
  );
}

const meta = {
  id: "patterns-appsidebar", title: "UI 컴포넌트/패턴/AppSidebar",
  component: AppSidebar,
  parameters: {
    layout: "fullscreen",
  },
  args: {
    collapseButtonRef: createRef<HTMLButtonElement>(),
    onCollapse: () => {},
  },
} satisfies Meta<typeof AppSidebar>;

export default meta;

type Story = StoryObj<typeof meta>;

export const RegisteredSelection: Story = {
  decorators:[withAppProviders({router:{initialEntries:["/documents"]}})],
  beforeEach:()=>{
    const previous=localStorage.getItem(LAST_ACTIVE_PROJECT_KEY);
    localStorage.removeItem(LAST_ACTIVE_PROJECT_KEY);
    return ()=>{if(previous===null)localStorage.removeItem(LAST_ACTIVE_PROJECT_KEY);else localStorage.setItem(LAST_ACTIVE_PROJECT_KEY,previous);};
  },
  render:()=> <RegisteredSidebarPreview />,
  play:async({canvasElement})=>{
    const page=within(canvasElement.ownerDocument.body);
    const trigger=await page.findByRole("button",{name:"워크스페이스 선택"});
    await userEvent.click(trigger);
    await userEvent.click(await page.findByRole("menuitemradio",{name:/Example documentation/}));
    const selected=await page.findByRole("button",{name:/워크스페이스 전환, 현재 Example documentation/});
    await expect(selected).toBeVisible();
    await expect(selected.scrollWidth).toBeLessThanOrEqual(selected.clientWidth);
    await expect(selected.getBoundingClientRect().width).toBeLessThanOrEqual(280);
  },
};

export const TreeExpanded: Story = {
  decorators: [
    withAppProviders({
      documents: {
        catalog: documentFixtures.defaultCatalog(),
        selectedPath: "docs/api/map-search.md",
      },
      router: { initialEntries: ["/documents"] },
    }),
  ],
  render: () => <SidebarPreview />,
  play: async ({ canvas }) => {
    const menu = canvas.getByRole("navigation", { name: "주 메뉴" });
    const documents = canvas.getByRole("link", { name: "Documents" });
    const docs = await canvas.findByRole("treeitem", { name: "docs" });
    const api = canvas.getByRole("treeitem", { name: "api" });
    const selected = canvas.getByRole("treeitem", { name: "지도 검색 API 계약" });

    await expect(menu).toContainElement(documents);
    await expect(documents).toHaveAttribute("aria-current", "page");
    await expect(docs).toHaveAttribute("aria-expanded", "true");
    await expect(api).toHaveAttribute("aria-expanded", "true");
    await expect(selected).toHaveAttribute("aria-selected", "true");
    await expect(getComputedStyle(docs).display).toBe("flex");
    await expect(getComputedStyle(documents).fontWeight).toBe("400");
    await expect(getComputedStyle(docs).fontWeight).toBe("400");
  },
};

export const TreeCollapsed: Story = {
  decorators: [
    withAppProviders({
      documents: { catalog: documentFixtures.defaultCatalog() },
      router: { initialEntries: ["/documents"] },
    }),
  ],
  render: () => <SidebarPreview />,
  play: async ({ canvas, userEvent }) => {
    const docs = await canvas.findByRole("treeitem", { name: "docs" });

    await expect(canvas.getByText("GitHub 계정")).toBeVisible();
    await expect(docs).toHaveAttribute("aria-expanded", "false");
    docs.focus();
    await expect(docs).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");
    await expect(docs).toHaveAttribute("aria-expanded", "true");
    await userEvent.keyboard("{ArrowRight}");
    await expect(canvas.getByRole("treeitem", { name: "api" })).toHaveFocus();
  },
};

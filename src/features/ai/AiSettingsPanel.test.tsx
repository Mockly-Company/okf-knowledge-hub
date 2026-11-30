import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useQuery } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActiveProjectProvider,
  useActiveProject,
} from "@/features/active-project/ActiveProjectProvider";
import { FakeAiGateway } from "@/test/FakeAiGateway";
import { FakeDocsRepositoryGateway } from "@/test/FakeDocsRepositoryGateway";
import { FakeProjectBoardGateway } from "@/test/FakeProjectBoardGateway";
import { TestQueryProvider } from "@/test/queryTestUtils";
import { aiKeys } from "./queryKeys";
import type { AiGateway, TeamRules } from "./AiGateway";
import { alignRules } from "./RuleDiff";
import { AiSettingsPanel } from "./AiSettingsPanel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const teamRules:TeamRules={content:"# 원본\n공통 줄",template:"# 기본 규칙",repository:"team/docs",repositoryId:"R_docs",head:"A",canEdit:true};
function renderPanel(gateway:AiGateway) {
  render(<TestQueryProvider><AiSettingsPanel gateway={gateway}/></TestQueryProvider>);
}
function expand(title:string) {
  const summary=screen.getByText(title,{selector:"summary",exact:false});
  summary.parentElement?.setAttribute("open","");
}
describe("AiSettingsPanel", () => {
  it("shows the external connection first and offers separate copy controls", async () => {
    render(<TestQueryProvider><AiSettingsPanel gateway={new FakeAiGateway()} /></TestQueryProvider>);
    const section = screen.getByRole("region", { name: "외부 AI 앱 연결" });
    expect(within(section).getByRole("button", {name: "설치 명령 복사"})).toBeVisible();
    expect(within(section).getByRole("button", {name: "설정 복사"})).toBeVisible();
    expect(within(section).getByRole("button", {name: "Codex"})).toHaveAttribute("aria-pressed", "true");
  });
  it("requires review before saving a new team rule", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const gateway = Object.assign(new FakeAiGateway(), {
      loadTeamRules: async () => ({...teamRules,content:null}), saveTeamRules:save,
    });
    const user=userEvent.setup();
    renderPanel(gateway);
    expand("워크스페이스 규칙");
    await user.click(await screen.findByRole("button",{name:"템플릿으로 만들기"}));
    expect(screen.getByRole("textbox",{name:"규칙 내용"})).toHaveValue("# 기본 규칙");
    expect(save).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button",{name:"변경 내용 확인"}));
    expect(screen.getByLabelText("변경 후 규칙")).toHaveTextContent("# 기본 규칙");
    expect(save).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button",{name:"저장"}));
    await waitFor(()=>expect(save).toHaveBeenCalledWith("R_docs","A","# 기본 규칙"));
  });

  it("keeps a focusable edit icon but prevents editing without write permission", async () => {
    const gateway=Object.assign(new FakeAiGateway(),{
      loadTeamRules:async()=>({...teamRules,canEdit:false}),saveTeamRules:vi.fn(),
    });
    const user=userEvent.setup();
    renderPanel(gateway);
    expand("워크스페이스 규칙");
    const edit=await screen.findByRole("button",{name:"워크스페이스 규칙 편집"});
    expect(edit).toHaveAttribute("aria-disabled","true");
    edit.focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("team/docs")).toBeVisible();
  });

  it("preserves the draft on conflict and compares again against the latest version", async () => {
    let snapshot=teamRules;
    const save=vi.fn().mockRejectedValueOnce({code:"workspace_changed_since_preview",message:"다른 변경이 먼저 반영됐습니다."}).mockResolvedValue(undefined);
    const gateway=Object.assign(new FakeAiGateway(),{loadTeamRules:async()=>snapshot,saveTeamRules:save});
    const user=userEvent.setup();
    renderPanel(gateway);
    expand("워크스페이스 규칙");
    await user.click(await screen.findByRole("button",{name:"워크스페이스 규칙 편집"}));
    const input=screen.getByRole("textbox",{name:"규칙 내용"});
    await user.clear(input);
    await user.type(input,"내 초안");
    await user.click(screen.getByRole("button",{name:"변경 내용 확인"}));
    await user.click(screen.getByRole("button",{name:"저장"}));
    expect(await screen.findByText("다른 변경이 먼저 반영됐습니다.")).toBeVisible();
    snapshot={...teamRules,content:"다른 팀 변경",head:"B"};
    await user.click(screen.getByRole("button",{name:"최신 내용과 비교"}));
    await waitFor(()=>expect(screen.getByLabelText("변경 전 규칙")).toHaveTextContent("다른 팀 변경"));
    expect(screen.getByLabelText("변경 후 규칙")).toHaveTextContent("내 초안");
    expect(save).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button",{name:"저장"}));
    await waitFor(()=>expect(save).toHaveBeenLastCalledWith("R_docs","B","내 초안"));
  });

  it("aligns identical lines after insertions with independent line numbers",()=>{
    expect(alignRules("a\nb","a\nnew\nb")[2]).toEqual({before:{text:"b",number:2},after:{text:"b",number:3},changed:false});
  });

  it("saves the terminal cli command", async () => {
    const gateway = new FakeAiGateway();
    const user = userEvent.setup();
    render(
      <TestQueryProvider>
        <AiSettingsPanel gateway={gateway} />
      </TestQueryProvider>,
    );

    expand("사용자 지정 AI");
    const cliInput = await screen.findByLabelText("실행 명령");
    // 입력은 로딩 완료 후 활성화된다. 시딩이 끝나야 타이핑이 덮어써지지 않는다.
    await waitFor(() => expect(cliInput).toHaveValue("codex"));

    await user.clear(cliInput);
    await user.type(cliInput, "opencode");
    await user.click(screen.getByRole("button", { name: "저장" }));

    expect(await screen.findByText("저장했습니다.")).toBeInTheDocument();
    expect(gateway.sets).toHaveLength(1);
    expect(gateway.sets[0]).toBe("opencode");
    expect((await gateway.getConfig()).cli_command).toBe("opencode");
  });

  it("refreshes config readers after saving", async () => {
    const gateway = new FakeAiGateway();
    const user = userEvent.setup();
    function ConfigProbe() {
      const query = useQuery({
        queryKey: aiKeys.config,
        queryFn: () => gateway.getConfig(),
      });
      return <p>{query.data ? query.data.cli_command : "loading"}</p>;
    }
    render(
      <TestQueryProvider>
        <ConfigProbe />
        <AiSettingsPanel gateway={gateway} />
      </TestQueryProvider>,
    );

    expect(await screen.findByText("codex")).toBeInTheDocument();

    expand("사용자 지정 AI");
    const cliInput = await screen.findByLabelText("실행 명령");
    await waitFor(() => expect(cliInput).toHaveValue("codex"));
    await user.clear(cliInput);
    await user.type(cliInput, "opencode");
    await user.click(screen.getByRole("button", { name: "저장" }));

    expect(await screen.findByText("저장했습니다.")).toBeInTheDocument();
    // 저장 후 같은 키 구독자가 새 값을 다시 읽는다.
    expect(await screen.findByText("opencode")).toBeInTheDocument();
  });

  it("limits CLI setup guidance to custom commands and has no command template", async () => {
    const gateway = new FakeAiGateway();
    render(
      <TestQueryProvider>
        <AiSettingsPanel gateway={gateway} />
      </TestQueryProvider>,
    );

    expand("사용자 지정 AI");
    expect(
      await screen.findByText(/다른 AI CLI를 사용할 때만 입력하세요/),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("명령 템플릿")).toBeNull();
  });

  it("shows the app hub rules with a scrollable preview without exposing local file paths", async () => {
    const gateway = new FakeAiGateway();
    render(
      <TestQueryProvider>
        <AiSettingsPanel gateway={gateway} />
      </TestQueryProvider>,
    );

    expand("앱 공통 규칙");
    const preview = await screen.findByLabelText("앱 공통 규칙 미리보기");
    expect(preview.textContent?.split("\n").length).toBeGreaterThan(10);
    expect(document.body.textContent).not.toContain("/app/AGENTS.md");
  });

  it("shows fallback message when hub shared rules fail to load without leaking paths", async () => {
    const gateway = new FakeAiGateway();
    gateway.resolveAppAgentsMd = async () => {
      throw new Error("/secret/path/AGENTS.md failed");
    };
    render(
      <TestQueryProvider>
        <AiSettingsPanel gateway={gateway} />
      </TestQueryProvider>,
    );

    expect(
      await screen.findByText("앱 공통 규칙을 불러오지 못했습니다."),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("/secret/path/AGENTS.md");
  });

  it("shows repository shared rules error state separately from unset without offering overwrite template", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const gateway = new FakeAiGateway();
    gateway.resolveAgentsMd = async () => {
      throw new Error("/secret/repo/.okf/AGENTS.md permission denied");
    };
    render(
      <TestQueryProvider>
        <AiSettingsPanel gateway={gateway} />
      </TestQueryProvider>,
    );

    expand("워크스페이스 규칙");
    const repoSection = await screen.findByRole("region", {
      name: "워크스페이스 규칙",
    });
    expect(
      await within(repoSection).findByText("워크스페이스 규칙을 불러오지 못했습니다."),
    ).toBeInTheDocument();
    expect(
      within(repoSection).queryByRole("button", { name: "템플릿으로 만들기" }),
    ).toBeNull();
    expect(within(repoSection).queryByText("미설정")).toBeNull();
    expect(document.body.textContent).not.toContain(
      "/secret/repo/.okf/AGENTS.md",
    );
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it("scopes repository shared rules query per active workspace so switching workspaces refreshes the preview", async () => {
    localStorage.clear();
    const user = userEvent.setup();
    const gateway = new FakeAiGateway();
    gateway.agentsMd = {
      workspace_path: "/work/docs-a",
      path: "/work/docs-a/.okf/AGENTS.md",
      content: "# Alpha 규칙\n",
    };

    const docsGateway = new FakeDocsRepositoryGateway();
    await docsGateway.createStandaloneWorkspace("R_a", "Mockly-Company/docs-a");
    await docsGateway.createStandaloneWorkspace("R_b", "Mockly-Company/docs-b");
    await docsGateway.setActiveWorkspace("repo:R_a");

    function SwitchButton() {
      const { activeWorkspaceId, selectWorkspace } = useActiveProject();
      return (
        <div>
          <output data-testid="active-ws">{activeWorkspaceId ?? "none"}</output>
          <button
            type="button"
            onClick={() => {
              gateway.agentsMd = {
                workspace_path: "/work/docs-b",
                path: "/work/docs-b/.okf/AGENTS.md",
                content: "# Beta 규칙\n",
              };
              void selectWorkspace("repo:R_b");
            }}
          >
            Beta로 전환
          </button>
        </div>
      );
    }

    render(
      <TestQueryProvider>
        <ActiveProjectProvider
          projectGateway={FakeProjectBoardGateway.empty()}
          docsRepositoryGateway={docsGateway}
          aiGateway={gateway}
        >
          <SwitchButton />
          <AiSettingsPanel gateway={gateway} />
        </ActiveProjectProvider>
      </TestQueryProvider>,
    );

    expand("워크스페이스 규칙");
    await waitFor(() =>
      expect(screen.getByTestId("active-ws")).toHaveTextContent("repo:R_a"),
    );
    expect(
      await screen.findByLabelText("워크스페이스 규칙 미리보기"),
    ).toHaveTextContent("# Alpha 규칙");
    expect(document.body.textContent).not.toContain("/work/docs-a");

    await user.click(screen.getByRole("button", { name: "Beta로 전환" }));

    await waitFor(() =>
      expect(
        screen.getByLabelText("워크스페이스 규칙 미리보기"),
      ).toHaveTextContent("# Beta 규칙"),
    );
    expect(document.body.textContent).not.toContain("/work/docs-b");
  });

  it("renders the external MCP connection guide and switches client snippets", async () => {
    const user = userEvent.setup();
    const gateway = new FakeAiGateway();
    render(
      <TestQueryProvider>
        <AiSettingsPanel gateway={gateway} />
      </TestQueryProvider>,
    );

    const mcpSection = await screen.findByRole("region", {
      name: "외부 AI 앱 연결",
    });
    expect(within(mcpSection).getByLabelText("okhub-cli 설치 명령")).toHaveTextContent(
      "cargo install --path src-tauri --bin okhub-cli",
    );
    const snippetBox = within(mcpSection).getByLabelText("MCP 클라이언트 설정 예시");
    expect(snippetBox).toHaveTextContent('command = "okhub-cli"');
    const claudeButton = within(mcpSection).getByRole("button", { name: "Claude Code" });
    await user.click(claudeButton);
    expect(claudeButton).toHaveAttribute("aria-pressed", "true");

    const codexButton = within(mcpSection).getByRole("button", { name: "Codex" });
    await user.click(codexButton);
    expect(codexButton).toHaveAttribute("aria-pressed", "true");
    expect(claudeButton).toHaveAttribute("aria-pressed", "false");
    expect(within(mcpSection).getByLabelText("MCP 클라이언트 설정 예시")).toHaveTextContent("[mcp_servers.okhub]");
    expect(within(mcpSection).getByLabelText("MCP 클라이언트 설정 예시")).toHaveTextContent('args = ["mcp"]');

    const agyButton = within(mcpSection).getByRole("button", { name: "Antigravity / Cursor" });
    await user.click(agyButton);
    expect(agyButton).toHaveAttribute("aria-pressed", "true");
    expect(within(mcpSection).getByLabelText("MCP 클라이언트 설정 예시")).toHaveTextContent('"mcpServers"');
  });

  it("does not report copied when clipboard API is unavailable", async () => {
    const user = userEvent.setup();
    const gateway = new FakeAiGateway();
    const originalDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    try {
      render(
        <TestQueryProvider>
          <AiSettingsPanel gateway={gateway} />
        </TestQueryProvider>,
      );

      const mcpSection = await screen.findByRole("region", {
        name: "외부 AI 앱 연결",
      });
      await user.click(within(mcpSection).getByRole("button", { name: "설정 복사" }));

      expect(within(mcpSection).getByRole("button", { name: "설정 복사" })).toBeInTheDocument();
      expect(within(mcpSection).queryByRole("button", { name: "복사됨" })).toBeNull();
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(navigator, "clipboard", originalDescriptor);
      } else {
        delete (navigator as unknown as Record<string, unknown>).clipboard;
      }
    }
  });
});

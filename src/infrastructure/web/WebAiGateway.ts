import type {
  AgentsMdResolution,
  AiConfig,
  AiGateway,
  AiTerminalEvent,
  AiToolAvailability,
  AiToolId,
  AppAgentsMdResolution,
} from "@/features/ai/AiGateway";

const DESKTOP_ONLY_AI_ERROR =
  "로컬 AI CLI 터미널은 데스크톱 OkHub 앱에서만 사용할 수 있습니다.";

export class WebAiGateway implements AiGateway {
  async getConfig(): Promise<AiConfig> {
    return { cli_command: "" };
  }

  async setConfig(): Promise<void> {
    throw new Error(DESKTOP_ONLY_AI_ERROR);
  }

  async detectTools(): Promise<AiToolAvailability> {
    return { claude: false, codex: false, antigravity: false };
  }

  async startTerminal(
    _tool: AiToolId,
    _size: { cols: number; rows: number },
    _onEvent: (event: AiTerminalEvent) => void,
  ): Promise<string> {
    throw new Error(DESKTOP_ONLY_AI_ERROR);
  }

  async writeTerminal(): Promise<void> {
    throw new Error(DESKTOP_ONLY_AI_ERROR);
  }

  async resizeTerminal(): Promise<void> {
    throw new Error(DESKTOP_ONLY_AI_ERROR);
  }

  async stopTerminal(): Promise<void> {
    return;
  }

  async resolveAgentsMd(): Promise<AgentsMdResolution> {
    return {
      workspace_path: "",
      path: null,
      content: null,
      repository_full_name: null,
    };
  }

  async resolveAppAgentsMd(): Promise<AppAgentsMdResolution> {
    return {
      path: "",
      content: null,
    };
  }

  async createAgentsMd(): Promise<{ path: string }> {
    throw new Error(DESKTOP_ONLY_AI_ERROR);
  }
}

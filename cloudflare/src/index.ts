import { handleRequest } from "./router";
import type { Env } from "./types";

export { WorkspaceRealtimeHub } from "./realtime-hub";

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};

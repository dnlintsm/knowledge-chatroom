import {
  CopilotRuntime,
  CopilotKitIntelligence,
  createCopilotEndpoint,
} from "@copilotkit/runtime/v2";
import { createDefaultAgent, createSuggesterAgent, dynamicSuggestions } from "@/agent";
import { handle } from "hono/vercel";
import {
  IDENTITY_HEADER,
  MEMORY_HEADER,
  STORAGE_HEADER,
  authSecret,
  identityHeader,
  sessionFrom,
  sessionFromRequest,
  storageHeader,
} from "@/lib/auth";
import { sessionStands } from "@/lib/login-sessions";
import { remoteAgentUrl } from "@/lib/agent-target";
import { handleChatRoute, stopThreadId } from "@/lib/chat-routes";
import { ChatRunner, runOwner } from "@/lib/chat-runner";
import { AutoChatStore } from "@/lib/chat-store";
import { workspaceFromHeaders } from "@/lib/workspace-request";
import { requestWithHeaders } from "@/lib/request-forwarding";
import { refuseOtherSites } from "@/lib/request-origin";
import type { NextRequest } from "next/server";

// Claude Agent SDK: the agent runs as its own server and speaks AG-UI directly
// over HTTP, so we connect to it with HttpAgent from @ag-ui/client (not
// LangGraphAgent/LangGraphHttpAgent — those target LangGraph-shaped
// endpoints). With AGENT_URL set that server is a remote backend's
// `/agent/report`, else this repo's agent (src/lib/agent-target.ts). Everything
// else — runtime config, v2 endpoint wiring, MCP apps, openGenerativeUI —
// mirrors the canonical demo.
const defaultAgent = createDefaultAgent();

// Each user's chats, kept by the API server in Postgres when it has
// storage, else in memory (src/lib/chat-runner.ts). Not used with
// CopilotKit Intelligence, which keeps threads itself.
const intelligence = Boolean(process.env.CPK_INTELLIGENCE_API_KEY);
const chats = new AutoChatStore();
const chatRunner = new ChatRunner(chats);
const BASE_PATH = "/api/copilotkit";
// An MCP app server for the chat (CopilotKit's MCP apps), only when
// MCP_SERVER_URL names one: unset, no run contacts an outside host. The
// starter this app began from defaulted to https://mcp.excalidraw.com/mcp.
const mcpAppUrl = process.env.MCP_SERVER_URL?.trim() || null;

// "suggester" writes the chat's follow-up chips on this repo's API server,
// whichever agent serves the chat; without it (CHAT_SUGGESTIONS=static) the
// browser keeps the first-round chips (src/components/workspace/use-chat-suggestions.ts).
const runtime = new CopilotRuntime({
  agents: dynamicSuggestions()
    ? { default: defaultAgent, suggester: createSuggesterAgent() }
    : { default: defaultAgent },
  // --- copilotkit:intelligence (remove this block to opt out) ---
  ...(process.env.CPK_INTELLIGENCE_API_KEY
    ? {
        intelligence: new CopilotKitIntelligence({
          apiKey: process.env.CPK_INTELLIGENCE_API_KEY,
          ...(process.env.INTELLIGENCE_API_URL
            ? { apiUrl: process.env.INTELLIGENCE_API_URL }
            : {}),
          ...(process.env.INTELLIGENCE_GATEWAY_WS_URL
            ? { wsUrl: process.env.INTELLIGENCE_GATEWAY_WS_URL }
            : {}),
        }),
        // With login on, each signed-in person has their own thread history
        // (the id is their stable login subject); the id must correspond to a
        // user CopilotKit Intelligence knows. Without login everyone is the
        // demo user and shares one history.
        identifyUser: (req: Request) => {
          if (!authSecret()) return { id: "demo-user", name: "Demo User" };
          const user = sessionFromRequest(req);
          if (!user) throw new Error("Sign in first");
          return { id: user.sub, name: user.name ?? user.email ?? user.sub };
        },
      }
    : { runner: chatRunner }),
  // --- /copilotkit:intelligence ---
  openGenerativeUI: true,
  ...(mcpAppUrl
    ? { mcpApps: { servers: [{ type: "http" as const, url: mcpAppUrl, serverId: "example_mcp_app" }] } }
    : {}),
});

const app = createCopilotEndpoint({
  runtime,
  basePath: BASE_PATH,
});

const handler = handle(app);

// The runtime forwards x-* request headers to the agent, so the API server
// learns who a run is for from the signed X-Knowledge-User header set here
// (never one the browser sent), and src/agent.ts copies that user into the
// run's forwardedProps. With login on, chat needs a signed-in user. A remote
// backend also gets an X-Knowledge-Storage token, to reach the user's files
// through the storage API for the whole run, and src/agent.ts
// adds an X-Knowledge-Memory token for the run's chat. The
// page's X-Knowledge-Workspace header (src/lib/workspace-request.ts) goes on
// to the agent too, which checks the user belongs to it, and both tokens are
// bound to it. Without Intelligence, the history routes come
// from the user's own chats in that workspace (src/lib/chat-routes.ts), and
// only a run's own user may stop it.
async function withUser(req: NextRequest) {
  const refused = refuseOtherSites(req);
  if (refused) return refused;
  const headers = new Headers(req.headers);
  headers.delete(IDENTITY_HEADER);
  headers.delete(STORAGE_HEADER);
  headers.delete(MEMORY_HEADER);
  const ws = workspaceFromHeaders(req.headers);
  if (ws === undefined) return Response.json({ error: "Workspace not found" }, { status: 404 });
  const user = authSecret() ? sessionFrom(req) : null;
  if (authSecret()) {
    if (!user) return Response.json({ error: "Sign in first" }, { status: 401 });
    // The API server checks the requests it gets; a run reaches the model before it does.
    if (req.method === "POST") {
      try {
        if (!(await sessionStands(user))) return Response.json({ error: "Sign in first" }, { status: 401 });
      } catch (err) {
        console.error(`[auth] the sign-in couldn't be checked: ${err instanceof Error ? err.message : err}`);
        return Response.json({ error: "Sign-in is unavailable. Try again later." }, { status: 503 });
      }
    }
    headers.set(IDENTITY_HEADER, identityHeader(user));
    if (remoteAgentUrl()) headers.set(STORAGE_HEADER, storageHeader(user, "remote", ws));
  }
  if (!intelligence) {
    const path = req.nextUrl.pathname.slice(BASE_PATH.length);
    const answered = await handleChatRoute(req, path, user, chats.inWorkspace(ws), (id) =>
      chatRunner.discard(id, user, ws),
    );
    if (answered) return answered;
    const threadId = stopThreadId(path);
    if (threadId !== null) {
      const owner = chatRunner.liveOwner(threadId);
      if (owner && owner !== runOwner(user, ws)) {
        return Response.json({ error: "Thread not found" }, { status: 404 });
      }
    }
  }
  return handler(await requestWithHeaders(req, headers));
}

export const GET = withUser;
export const POST = withUser;
export const PATCH = withUser;
export const DELETE = withUser;

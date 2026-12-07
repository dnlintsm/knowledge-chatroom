import { agentProxy } from "@/lib/agent-proxy";

/** Plugins (skills and MCP servers grouped) and their modes: forwards to the API server's /plugins API. */
const proxy = agentProxy("plugins");

export { proxy as GET, proxy as PUT };

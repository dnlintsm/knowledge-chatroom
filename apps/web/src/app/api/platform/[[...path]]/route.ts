import { agentProxy } from "@/lib/agent-proxy";

/**
 * The platform admins, their announcements, what people reported, the workspace
 * inventory and Owner recovery: forwards to
 * the API server's /platform (docs/specs/workspaces.md, "Platform admins"). The
 * server decides who may.
 */
const proxy = agentProxy("platform");

export { proxy as GET, proxy as POST, proxy as PATCH, proxy as DELETE };

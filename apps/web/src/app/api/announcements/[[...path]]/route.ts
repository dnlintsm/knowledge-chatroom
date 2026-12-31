import { agentProxy } from "@/lib/agent-proxy";

/**
 * What the platform admins are telling everyone, and closing one for yourself:
 * forwards to the API server's /announcements. Publishing goes through /api/platform.
 */
const proxy = agentProxy("announcements");

export { proxy as GET, proxy as POST };

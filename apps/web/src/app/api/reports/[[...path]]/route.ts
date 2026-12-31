import { agentProxy } from "@/lib/agent-proxy";

/**
 * Problems and ideas people report from inside the app: forwards to the API
 * server's /reports (docs/operate/reports.md). What the platform admins see is under
 * /api/platform/reports.
 */
const proxy = agentProxy("reports");

export { proxy as GET, proxy as POST };

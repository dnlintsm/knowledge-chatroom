import { agentProxy } from "@/lib/agent-proxy";

/** What happened that involves the signed-in user, for the bell: forwards to the API server's /notifications. */
const proxy = agentProxy("notifications");

export { proxy as GET, proxy as POST };

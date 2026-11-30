import { agentProxy } from "@/lib/agent-proxy";

/** Comments on experiments: forwards to the API server's /comments API. Pipeline keys don't reach it. */
const proxy = agentProxy("comments");

export { proxy as GET, proxy as POST, proxy as PATCH, proxy as DELETE };

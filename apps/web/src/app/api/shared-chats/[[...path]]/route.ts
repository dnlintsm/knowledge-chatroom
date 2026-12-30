import { agentProxy } from "@/lib/agent-proxy";

/** Chats other people share with the user, read-only: forwards to the API server's /shared-chats. */
const proxy = agentProxy("shared-chats");

export { proxy as GET };

import type { NextRequest } from "next/server";
import { agentProxy } from "@/lib/agent-proxy";

/**
 * Who one of the user's chats is shared with: forwards to the API server's
 * /chats/<id>/share. The rest of /chats stays behind the chat runtime
 * (src/lib/chat-store.ts), which saves runs there; a browser can't.
 */
const chats = agentProxy("chats");

async function proxy(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return chats(req, { params: Promise.resolve({ path: [id, "share"] }) });
}

export { proxy as GET, proxy as PUT, proxy as DELETE };

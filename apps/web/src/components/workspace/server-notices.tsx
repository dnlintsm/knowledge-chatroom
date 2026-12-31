"use client";

import { useTranslations } from "next-intl";
import { KeyRound } from "lucide-react";
import type { Message } from "@ag-ui/client";
import { useSkills } from "./skills";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";

/** Why an MCP server with `tokenExchange` got no access token (docs/integrate/mcp-servers.md). */
export type ServerOutcome = Exclude<components["schemas"]["ExchangedToken"]["outcome"], "ISSUED">;

/** The agent's "server_unavailable" event: a server the turn couldn't use, wholly or from some point on. */
export interface UnavailableServer {
  server: string;
  label: string;
  outcome: ServerOutcome;
}

const REASONS = {
  REAUTH_REQUIRED: "serverSignIn",
  PERMISSION_DENIED: "serverNotAllowed",
  RUN_EXPIRED: "serverRunExpired",
} as const;

/** The message that says why, in the "chat" translations; one it doesn't know may pass. */
export const outcomeMessage = (outcome: string) =>
  outcome in REASONS ? REASONS[outcome as keyof typeof REASONS] : "serverUnavailable";

/** The current turn's answer, which its notices go beneath: its last message with text. */
export function turnAnswer(messages: readonly Message[]): Message | undefined {
  const turn = messages.slice(messages.findLastIndex((message) => message.role === "user") + 1);
  return turn.findLast((message) => message.role === "assistant" && message.content?.trim());
}

/** Beneath the answer (agent-steps-view.tsx) or, in a turn that ended without one, the messages
 *  (chat-pane.tsx): the servers it couldn't use, why, and the way to sign in again. */
export function UnavailableServers() {
  const { unavailable } = useSkills().turn;
  if (!unavailable.length) return null;
  return <ServerNotices servers={unavailable} />;
}

export function ServerNotices({ servers }: { servers: UnavailableServer[] }) {
  const t = useTranslations("chat");
  const signIn = () => {
    const here = window.location.pathname + window.location.search;
    window.location.assign(`/api/auth/login?returnTo=${encodeURIComponent(here)}`);
  };
  return (
    <ul
      role="status"
      data-testid="unavailable-servers"
      className="mt-1.5 space-y-1 rounded-lg bg-surface-raised px-2 py-1.5 text-label text-[var(--muted-foreground)]"
    >
      {servers.map(({ server, label, outcome }) => (
        <li key={`${server} ${outcome}`} data-outcome={outcome} className="flex items-start gap-1.5">
          <KeyRound className="mt-px size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">
            {t(outcomeMessage(outcome), { label })}
            {outcome === "REAUTH_REQUIRED" && (
              <>
                {" "}
                <button type="button" onClick={signIn} className="cursor-pointer text-brand-text underline underline-offset-2">
                  {t("signInAgain")}
                </button>
              </>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

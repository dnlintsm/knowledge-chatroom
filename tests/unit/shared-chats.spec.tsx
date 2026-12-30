import { test, expect } from "@playwright/test";
import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import en from "../../apps/web/src/i18n/en.json";
import { GET } from "../../apps/web/src/app/api/chats/[id]/share/route";
import { SharedMessages } from "../../apps/web/src/components/workspace/shared-chat-view";
import {
  audienceOf,
  canShareChats,
  sameAudience,
  searchWithSharedChat,
  sharedChatFromSearch,
  sharedPrincipals,
  type SharedChatMessage,
} from "../../apps/web/src/components/workspace/shared-chats";

/** Shared chats: the URL that names one, who a share is for, and how someone else's text shows. */

const render = (messages: SharedChatMessage[]) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <SharedMessages messages={messages} preview />
    </NextIntlClientProvider>,
  );
const answer = (text: string, steps: string[] = []): SharedChatMessage => ({ role: "assistant", text, steps });

test("the URL names the shared chat and keeps the rest", () => {
  expect(sharedChatFromSearch("?shared_chat_id=c1")).toBe("c1");
  expect(sharedChatFromSearch("?shared_chat_id=")).toBeNull();
  expect(searchWithSharedChat("?experiment_id=x", "c1")).toBe("?experiment_id=x&shared_chat_id=c1");
  expect(searchWithSharedChat("?shared_chat_id=c1&experiment_id=x", null)).toBe("?experiment_id=x");
  expect(searchWithSharedChat("?shared_chat_id=c1", null)).toBe("");
});

test("chats can be shared only where people sign in and the API server keeps the chats", () => {
  const here = { login: true, storageMode: "server", keepsChats: true } as const;
  expect(canShareChats(here)).toBe(true);
  expect(canShareChats({ ...here, login: false })).toBe(false);
  expect(canShareChats({ ...here, storageMode: "local" })).toBe(false);
  // CPK_INTELLIGENCE_API_KEY: CopilotKit Intelligence keeps them.
  expect(canShareChats({ ...here, keepsChats: false })).toBe(false);
});

test("a share's people and groups go to the picker and back", () => {
  const share = {
    id: "s", revision: 1, version: "v", createdAt: "", updatedAt: "",
    users: [{ id: "u1", name: "Bob" }],
    groups: [{ id: "g1", name: "Fab" }],
  };
  const chosen = sharedPrincipals(share);
  expect(chosen).toEqual(["user:u1", "group:g1"]);
  expect(audienceOf(chosen)).toEqual({ users: ["u1"], groups: ["g1"] });
  expect(sameAudience(chosen, ["group:g1", "user:u1"])).toBe(true);
  expect(sameAudience(chosen, ["user:u1"])).toBe(false);
  expect(sharedPrincipals(null)).toEqual([]);
});

test("a shared answer shows no raw HTML, loads no image and runs no script link", () => {
  const html = render([
    answer('**Up** <b onclick="steal()">x</b> <script>alert(1)</script> ![chart](https://example.com/c.png) ![mine](/api/files/a.png) [bad](javascript:alert(1))'),
  ]);
  expect(html).toContain(">Up</span>");
  expect(html).not.toMatch(/<b[ >]|<script|<img|onclick|javascript:/);
  expect(html).toContain('href="https://example.com/c.png"');
});

test("a question shows as the text it is, with how many files stayed out", () => {
  const html = render([{ role: "user", text: "Is **this** <i>bold</i>?", attachments: 2 }]);
  expect(html).toContain("Is **this** &lt;i&gt;bold&lt;/i&gt;?");
  expect(html).toContain("2 attachments, not shared");
});

test("steps show by name, and a turn without an answer says so", () => {
  const html = render([answer("", ["read_file", "mcp__copilotkit__search_files", "mcp__papers__search_papers"])]);
  expect(html).toContain("Read a file");
  // The owner's files, not the reader's.
  expect(html).toContain("Searched files");
  expect(html).toContain("Searched papers");
  expect(html).toContain("This turn ended without an answer.");
});

test("the share route forwards only a chat's share, whatever the id holds", async () => {
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: URL) => {
    asked.push(url.pathname);
    return Response.json({});
  }) as unknown as typeof fetch;
  try {
    for (const id of ["c1", "c1/runs", "../files"]) {
      await GET(new NextRequest("http://localhost/api/chats/x/share"), { params: Promise.resolve({ id }) });
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(asked).toEqual(["/chats/c1/share", "/chats/c1%2Fruns/share", "/chats/..%2Ffiles/share"]);
});

import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { NextRequest } from "next/server";
import { POST as logout } from "../../apps/web/src/app/api/auth/logout/route";
import { agentProxy } from "../../apps/web/src/lib/agent-proxy";
import { refuseOtherSites } from "../../apps/web/src/lib/request-origin";

const API = join(__dirname, "../../apps/web/src/app/api");
const APP = "https://app.example.com";

const send = (headers: Record<string, string>, method = "POST") =>
  refuseOtherSites(new Request("http://web:3000/api/files/a.md", { method, headers }))?.status ?? "allowed";

test.describe("changes from other sites", () => {
  const appUrl = process.env.APP_URL;

  test.beforeEach(() => {
    process.env.APP_URL = APP;
  });
  test.afterEach(() => {
    if (appUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = appUrl;
  });

  test("the browser's own word decides when it gives one", () => {
    expect(send({ "sec-fetch-site": "same-origin", origin: APP })).toBe("allowed");
    expect(send({ "sec-fetch-site": "none" })).toBe("allowed");
    for (const site of ["cross-site", "same-site"]) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        expect(send({ "sec-fetch-site": site, origin: APP }, method), `${method} ${site}`).toBe(403);
      }
    }
  });

  test("otherwise the origin must be the app's", () => {
    expect(send({ origin: APP })).toBe("allowed");
    for (const origin of ["https://evil.example", "http://app.example.com", "https://app.example.com.evil.example", "null"]) {
      expect(send({ origin }), origin).toBe(403);
    }
  });

  test("without APP_URL the address the request came to counts", () => {
    delete process.env.APP_URL;
    expect(send({ origin: "http://192.168.1.5:3000", host: "192.168.1.5:3000" })).toBe("allowed");
    expect(send({ origin: "https://lab.example", host: "web:3000", "x-forwarded-host": "lab.example" })).toBe("allowed");
    expect(send({ origin: "http://192.168.1.5:8080", host: "192.168.1.5:3000" })).toBe(403);
    expect(send({ origin: "https://evil.example", host: "localhost:3000" })).toBe(403);
  });

  test("scripts and reads go on", () => {
    expect(send({})).toBe("allowed");
    expect(send({ authorization: "Bearer kcp_x" })).toBe("allowed");
    expect(send({ "sec-fetch-site": "cross-site" }, "GET")).toBe("allowed");
  });

  test("a refused change never reaches the API server, and signs nobody out", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("forwarded");
    };
    try {
      const from = { method: "POST", headers: { origin: "https://evil.example" } };
      const res = await agentProxy("files")(new NextRequest(`${APP}/api/files/a.md`, from), {
        params: Promise.resolve({ path: ["a.md"] }),
      });
      expect(res.status).toBe(403);
      const out = await logout(new NextRequest(`${APP}/api/auth/logout`, from));
      expect([out.status, out.headers.get("set-cookie")]).toEqual([403, null]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("every route that changes something is checked", () => {
    const routes = readdirSync(API, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith("route.ts"))
      .map((file) => join(API, file));
    expect(routes.length).toBeGreaterThan(20);
    const unchecked = routes.filter((file) => {
      const code = readFileSync(file, "utf8");
      const changes = /export\s+(?:const|async function|function)\s+(?:POST|PUT|PATCH|DELETE)\b|\bas (?:POST|PUT|PATCH|DELETE)\b/.test(code);
      return changes && !/\bagentProxy\(|\brefuseOtherSites\(req\)/.test(code);
    });
    expect(unchecked.map((file) => relative(API, file))).toEqual([]);
  });
});

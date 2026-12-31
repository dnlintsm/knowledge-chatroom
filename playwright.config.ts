import { defineConfig, devices } from "@playwright/test";

// Mode is explicit: adding credentials must not change required mock coverage.
// Direct `playwright test` defaults to the browser-only mock suite. "python"
// sends the chat to services/agent (AGENT_URL) running a real Claude Code
// engine against a scripted model (e2e/mock-anthropic.mjs); it needs uv.
// "live" runs the browser suite with the chat on agent-py and the real model.
const mode = process.env.E2E_MODE ?? "browser";
if (!["browser", "storage", "login", "live", "python", "python-storage"].includes(mode)) {
  throw new Error(`Unknown E2E_MODE: ${mode}`);
}
const live = mode === "live";
const withStorage = mode === "storage" || mode === "login" || mode === "python-storage" || (live && Boolean(process.env.DATABASE_URL));
const withLogin = mode === "login";
const withPython = mode === "python" || mode === "python-storage";
// The modes whose chat goes to agent-py; the others use the mock agent's.
const pythonChat = withPython || live;
if (live && !process.env.ANTHROPIC_API_KEY) {
  throw new Error("Live smoke tests require ANTHROPIC_API_KEY.");
}
if (withStorage && (!process.env.DATABASE_URL || !process.env.S3_ENDPOINT)) {
  throw new Error(`${mode} E2E requires DATABASE_URL and S3_ENDPOINT for a disposable test workspace.`);
}

function port(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`Invalid ${name}`);
  return value;
}
const UI_PORT = port("E2E_UI_PORT", 3000);
const AGENT_PORT = port("E2E_AGENT_PORT", 8000);
const STORAGE_PORT = port("E2E_STORAGE_PORT", 8001);
const OIDC_PORT = port("E2E_OIDC_PORT", 9400);
const PY_AGENT_PORT = port("E2E_PY_AGENT_PORT", 9300);
const MODEL_PORT = port("E2E_MODEL_PORT", 9500);
const baseURL = `http://localhost:${UI_PORT}`;
// With agent-py and storage, api-py serves everything but the chat; otherwise
// the mock agent server does (in front of api-py in the storage modes).
const directStorage = pythonChat && withStorage;
process.env.LOCAL_AGENT_URL = `http://localhost:${directStorage ? STORAGE_PORT : AGENT_PORT}`;
// The chat goes to the mock agent server, or to services/agent; never a
// remote backend from the environment.
process.env.AGENT_URL = pythonChat ? `http://localhost:${PY_AGENT_PORT}` : "local";
process.env.AGENT_PORT = String(AGENT_PORT);
if (!live) {
  process.env.ANTHROPIC_API_KEY = "";
  process.env.CPK_INTELLIGENCE_API_KEY = "";
  // No MCP app server (the default): the mock suites reach no outside host.
  process.env.MCP_SERVER_URL = "";
}
if (!withStorage) process.env.DATABASE_URL = "";
// CI serves a production build, which needs the login mode spelled out.
process.env.AUTH_MODE = withLogin ? "oidc" : "local";
if (!withLogin) process.env.AUTH_SECRET = "";
if (withLogin) {
  // Always use the test provider and a public test signing key, not real login credentials.
  process.env.AUTH_SECRET = "preview-only-secret-0123456789abcdef0123456789";
  process.env.OIDC_ISSUER = `http://localhost:${OIDC_PORT}`;
  process.env.OIDC_CLIENT_ID = "knowledge-chatroom";
  process.env.OIDC_CLIENT_SECRET = "";
  process.env.APP_URL = baseURL;
}

// The Python chat agent with a real Claude Code engine: against a scripted
// model, or the real one (the environment's key and ANTHROPIC_BASE_URL) when
// live. Skills, follow-up chips and the "+" menu come from LOCAL_AGENT_URL.
const scripted = `ANTHROPIC_API_KEY=mock-key ANTHROPIC_BASE_URL=http://localhost:${MODEL_PORT}`;
const pythonAgent = [
  ...(live ? [] : [scripted, "CLAUDE_MODEL= ANTHROPIC_MODEL= CHAT_MODELS=claude-haiku-4-5"]),
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
  "KNOWLEDGE_PUBLIC_KEY= MCP_SERVERS=",
  `LOCAL_AGENT_URL=${process.env.LOCAL_AGENT_URL}`,
  `AGENT_PY_PORT=${PY_AGENT_PORT}`,
].join(" ");

// The mock agent's "+" menu server, so its chips are saved with the chat (nothing listens on port 9).
const papersServer = JSON.stringify({
  papers: { url: "http://127.0.0.1:9/mcp", ui: { label: "Search papers", chip: "Papers", icon: "book-open" } },
});

const storageServers = withStorage
  ? [{
      // With login, Alice runs the deployment (the workspace inventory).
      command: `cd services/api && ${mode === "python-storage" ? scripted : ""}${mode === "storage" ? ` MCP_SERVERS='${papersServer}'` : ""} API_PY_PORT=${STORAGE_PORT} SIMILARITY_PROVIDER=mock SKILL_SCRIPTS=on MEMORY=on MEMORY_LEARN=off PIPELINES=on${withLogin ? " PLATFORM_ADMINS=alice@example.com" : ""} uv run --locked python -m api.app`,
      url: `http://localhost:${STORAGE_PORT}/health`,
    }]
  : [];

const agentServers = pythonChat
  ? [
      ...storageServers,
      ...(withStorage ? [] : [{ command: "node e2e/mock-agent.mjs", url: `http://localhost:${AGENT_PORT}/health` }]),
      ...(live ? [] : [{ command: `MOCK_MODEL_PORT=${MODEL_PORT} node e2e/mock-anthropic.mjs`, url: `http://localhost:${MODEL_PORT}/health` }]),
      {
        command: `cd services/agent && ${pythonAgent} uv run --locked python -m agent.app`,
        url: `http://localhost:${PY_AGENT_PORT}/health`,
      },
    ]
  : [
      ...storageServers,
      {
        command: withStorage
          ? `STORAGE_URL=http://localhost:${STORAGE_PORT} node e2e/mock-agent.mjs`
          : "node e2e/mock-agent.mjs",
        url: `http://localhost:${AGENT_PORT}/health`,
      },
    ];

export default defineConfig({
  testDir: "./e2e",
  ...(withLogin
    ? { testMatch: "login.spec.ts" }
    : mode === "storage"
      ? { testMatch: ["knowledge.spec.ts", "runs.spec.ts", "sync-storage.spec.ts", "chat-history.spec.ts", "workspaces.spec.ts", "pipelines.spec.ts"] }
      : withPython
        ? { testMatch: mode === "python-storage" ? "python-storage.spec.ts" : ["python-agent.spec.ts", "mock-interrupted-answer.spec.ts", "mock-stop-engine.spec.ts"] }
        : {
            testIgnore: [
              "login.spec.ts",
              "knowledge.spec.ts",
              "runs.spec.ts",
              "sync-storage.spec.ts",
              "chat-history.spec.ts",
              "python-agent.spec.ts",
              "mock-stop-engine.spec.ts",
              "python-storage.spec.ts",
              "mock-interrupted-answer.spec.ts",
              "workspaces.spec.ts",
              "pipelines.spec.ts",
            ],
          }),
  timeout: 120_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL,
    viewport: { width: 1440, height: 900 },
    video: { mode: "on", size: { width: 1440, height: 900 } },
    trace: "retain-on-failure",
    colorScheme: "light",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 900 },
        // Lets a machine with a pre-installed Chromium skip `playwright install`.
        launchOptions: process.env.PLAYWRIGHT_CHROMIUM_PATH
          ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH }
          : {},
      },
    },
  ],
  webServer: [
    ...(withLogin
      ? [{ command: `OIDC_PORT=${OIDC_PORT} node e2e/mock-oidc.mjs`, url: `http://localhost:${OIDC_PORT}/health` }]
      : []),
    ...agentServers.map((server) => ({
      ...server,
      reuseExistingServer: false,
      timeout: 60_000,
    })),
    {
      // CI builds first and serves the production build; locally, dev mode.
      command: process.env.CI ? `pnpm -C apps/web exec next start -p ${UI_PORT}` : `pnpm -C apps/web dev --port ${UI_PORT}`,
      // With login, `/` would look the provider up, and the app keeps what it found:
      // login.spec.ts starts with the provider down.
      url: withLogin ? `${baseURL}/help` : baseURL,
      reuseExistingServer: false,
      timeout: 180_000,
    },
  ],
});

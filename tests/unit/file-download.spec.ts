import { test, expect } from "@playwright/test";
import { resolveFileDownload } from "../../apps/web/src/components/workspace/download";
import type { WorkspaceFile } from "../../apps/web/src/components/workspace/types";

function makeFile(overrides: Partial<WorkspaceFile>): WorkspaceFile {
  return {
    path: "artifacts/report.md",
    kind: "artifact",
    mime: "text/markdown",
    content: "# Report\n",
    author: "agent",
    updatedAt: 0,
    ...overrides,
  };
}

test("loaded text files package current content into a Blob without refetching", async () => {
  let loaded = false;
  let capturedBlob: Blob | null = null;
  const file = makeFile({ path: "artifacts/summary.html", mime: "text/html", content: "<h1>Hi</h1>" });

  const target = await resolveFileDownload(
    file,
    async () => {
      loaded = true;
      return file;
    },
    {
      createObjectURL: (blob) => {
        capturedBlob = blob;
        return "blob:html";
      },
    },
  );

  expect(loaded).toBe(false);
  expect(target).toEqual({ href: "blob:html", filename: "summary.html", revoke: true });
  expect(capturedBlob).not.toBeNull();
  expect(capturedBlob!.type).toBe("text/html");
  expect(await capturedBlob!.text()).toBe("<h1>Hi</h1>");
});

test("unloaded server text files fetch content through loadFile before downloading", async () => {
  const requested: string[] = [];
  let capturedBlob: Blob | null = null;
  const unloaded = makeFile({ path: "notes/plan.md", content: "", unloaded: true });
  const loaded = makeFile({ path: "notes/plan.md", content: "# Loaded plan" });

  const target = await resolveFileDownload(
    unloaded,
    async (path) => {
      requested.push(path);
      return loaded;
    },
    {
      createObjectURL: (blob) => {
        capturedBlob = blob;
        return "blob:plan";
      },
    },
  );

  expect(requested).toEqual(["notes/plan.md"]);
  expect(target).toEqual({ href: "blob:plan", filename: "plan.md", revoke: true });
  expect(await capturedBlob!.text()).toBe("# Loaded plan");
});

test("unloaded text files fail cleanly when loadFile cannot retrieve them", async () => {
  const unloaded = makeFile({ path: "notes/missing.md", content: "", unloaded: true });
  await expect(resolveFileDownload(unloaded, async () => undefined)).rejects.toThrow(
    "Couldn't load notes/missing.md for download",
  );
});

test("local binary data URLs convert to revocable blob URLs", async () => {
  const fetched: string[] = [];
  const file = makeFile({
    path: "uploads/raw-data.zip",
    kind: "upload",
    mime: "application/zip",
    content: "data:application/zip;base64,UEs=",
  });

  const target = await resolveFileDownload(
    file,
    async () => file,
    {
      fetchData: async (url) => {
        fetched.push(url);
        return new Blob(["PK"], { type: "application/zip" });
      },
      createObjectURL: () => "blob:zip",
    },
  );

  expect(fetched).toEqual([file.content]);
  expect(target).toEqual({ href: "blob:zip", filename: "raw-data.zip", revoke: true });
});

test("server binary files download directly from their workspace-scoped API URL", async () => {
  const file = makeFile({
    path: "uploads/chart.png",
    kind: "upload",
    mime: "image/png",
    content: "/api/files/uploads/chart.png?workspace=ws-1&v=abc",
  });

  const target = await resolveFileDownload(file, async () => file);
  expect(target).toEqual({
    href: "/api/files/uploads/chart.png?workspace=ws-1&v=abc",
    filename: "chart.png",
    revoke: false,
  });
});

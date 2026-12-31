import { english, chinese } from "./activity-translator";
import { test, expect } from "@playwright/test";
import {
  conclusionFile,
  conclusionFileName,
  conclusionFooter,
  conclusionLine,
  defaultConclusionPath,
  discussionActivity,
  findThread,
  foldedLine,
  goneText,
  openThreads,
  personName,
  enteredExperiment,
  linkedSearch,
  opensOnDiscussion,
  showThreadNext,
  threadToShow,
  threadFromSearch,
  threadsOnRun,
  type CommentThread,
  type Discussion,
} from "../../apps/web/src/components/workspace/discussion";
import { searchWithExperiment } from "../../apps/web/src/components/workspace/runs";

/** What the Discussion screens say and do (docs/specs/discussion.md, "Screens"), no browser needed. */

const alice = { id: "u1", name: "Alice", member: true };
const bob = { id: "u2", name: "Bob", member: true };

function thread(over: Partial<CommentThread> = {}): CommentThread {
  return {
    id: "c1",
    experimentId: "x1",
    runId: null,
    runNumber: null,
    threadId: null,
    author: alice,
    body: "The etch rate rose with power.",
    createdAt: "2026-11-30T10:00:00Z",
    editedAt: null,
    deleted: false,
    removedBy: null,
    removedAt: null,
    resolvedAt: null,
    resolvedBy: null,
    mine: true,
    canEdit: true,
    canDelete: true,
    canRemove: false,
    replies: [],
    canReply: true,
    canResolve: true,
    canReopen: false,
    canConclude: true,
    conclusions: [],
    ...over,
  };
}

const discussion = (threads: CommentThread[]): Discussion => ({ experimentId: "x1", open: true, canComment: true, threads });

test("who wrote a comment, and what shows once it has no text", () => {
  expect(personName(alice)).toBe("Alice");
  expect(personName({ ...alice, member: false })).toBe("A former member");
  expect(personName(null)).toBe("A former member");
  expect(personName({ id: "u3", name: null, member: true })).toBe("Someone");
  expect(goneText(thread())).toBeNull();
  expect(goneText(thread({ body: null, deleted: true }))).toBe("Comment deleted");
  expect(goneText(thread({ body: null, removedBy: bob, removedAt: "2026-11-30T11:00:00Z" }))).toBe("Removed by Bob");
});

test("the count is of open threads; a Run's threads are those that name it", () => {
  const d = discussion([
    thread({ id: "a", runId: "r3", runNumber: 3 }),
    thread({ id: "b", resolvedAt: "2026-11-30T12:00:00Z", runId: "r3", runNumber: 3 }),
    thread({ id: "c", replies: [{ ...thread({ id: "c-reply", threadId: "c" }) }] }),
  ]);
  expect(openThreads(d)).toBe(2);
  expect(threadsOnRun(d, "r3").map((t) => t.id)).toEqual(["a", "b"]);
  expect(threadsOnRun(d, "r4")).toEqual([]);
  // A link may name a reply: it opens the reply's thread.
  expect(findThread(d, "c-reply")?.id).toBe("c");
  expect(findThread(d, "b")?.id).toBe("b");
  expect(findThread(d, "nope")).toBeUndefined();
});

test("a resolved thread folds to one line", () => {
  expect(foldedLine(thread({ body: "Agreed:\n\n  power   drives it" }))).toBe("Agreed: power drives it");
  // Its words, not its Markdown or HTML tags: the text between tags shows, as it does in the comment.
  expect(foldedLine(thread({ body: "The rate rose to **42.5** at `300 W` <script>alert(1)</script>\n\n- see ![chart](https://example.com/c.png)" }))).toBe(
    "The rate rose to 42.5 at 300 W alert(1) see chart",
  );
  expect(foldedLine(thread({ body: "x".repeat(100) }), 10)).toBe(`${"x".repeat(9)}…`);
  expect(foldedLine(thread({ body: null, deleted: true }))).toBe("Comment deleted");
});

test("a conclusion's path and file are the server's: a new file, or a section with its footer", () => {
  expect(conclusionFileName("Overnight sweep")).toBe("Overnight sweep");
  expect(conclusionFileName(" a/b\\c\td. ")).toBe("a b c d");
  expect(conclusionFileName("..")).toBe("Experiment");
  expect(defaultConclusionPath("Overnight sweep")).toBe("conclusions/Overnight sweep.md");

  const x = { id: "x1", title: "Overnight sweep" };
  const onRun = { id: "c1", runId: "r3", runNumber: 3 };
  expect(conclusionFooter(x, onRun)).toBe(
    "---\n\nFrom the discussion on [Overnight sweep](/?experiment_id=x1) about [Run 3](/?experiment_id=x1&run_id=r3) ([thread](/?experiment_id=x1&comment_id=c1)).",
  );
  expect(conclusionFooter(x, { id: "c1", runId: null, runNumber: null })).toBe(
    "---\n\nFrom the discussion on [Overnight sweep](/?experiment_id=x1) ([thread](/?experiment_id=x1&comment_id=c1)).",
  );
  expect(conclusionFile(x, onRun, "  Power drives it.\n", null)).toBe(
    `# Overnight sweep\n\nPower drives it.\n\n${conclusionFooter(x, onRun)}\n`,
  );
  expect(conclusionFile(x, onRun, "Power drives it.", "# Etch\n\nNotes.\n\n\n")).toBe(
    `# Etch\n\nNotes.\n\n## Conclusion: Overnight sweep\n\nPower drives it.\n\n${conclusionFooter(x, onRun)}\n`,
  );
  expect(conclusionLine({ id: "p1", node: "n1", path: "conclusions/Overnight sweep.md", status: "open" }, "Etch")).toBe(
    "Proposed to Etch · conclusions/Overnight sweep.md · open",
  );
});

test("links name the Run and thread; they go when the experiment changes", () => {
  expect(threadFromSearch("?experiment_id=x1&run_id=r3&comment_id=c1")).toEqual({ runId: "r3", commentId: "c1" });
  expect(threadFromSearch("?experiment_id=x1")).toEqual({ runId: null, commentId: null });
  expect(searchWithExperiment("?experiment_id=x1&comment_id=c1&run_id=r3", "x1")).toBe("?comment_id=c1&run_id=r3&experiment_id=x1");
  expect(searchWithExperiment("?experiment_id=x1&comment_id=c1&run_id=r3&list=all", "x2")).toBe("?list=all&experiment_id=x2");
  expect(searchWithExperiment("?experiment_id=x1&comment_id=c1", null)).toBe("");
});

test("a thread asked for from the review shows in its own experiment, until another one is entered", () => {
  showThreadNext("x1", "c9");
  expect(threadToShow("x2", "")).toBeNull();
  expect(threadToShow("x1", linkedSearch("x1", "?experiment_id=x1&comment_id=c1"))).toBe("c9");
  // The panel opens on it, not the report.
  expect(opensOnDiscussion("x1", "")).toBe(true);
  enteredExperiment("x1");
  expect(threadToShow("x1", "")).toBe("c9");
  enteredExperiment("x2");
  expect(threadToShow("x1", linkedSearch("x1", "?experiment_id=x1&comment_id=c1"))).toBe("c1");
  expect(opensOnDiscussion("x1", "")).toBe(false);
});

test("a link to a Run or thread opens the panel; a link to another experiment's says nothing here", () => {
  expect(linkedSearch("x1", "?experiment_id=x2&comment_id=c1")).toBe("");
  expect(opensOnDiscussion("x1", linkedSearch("x1", "?experiment_id=x2&comment_id=c1"))).toBe(false);
  expect(opensOnDiscussion("x1", linkedSearch("x1", "?experiment_id=x1&run_id=r3"))).toBe(true);
  expect(opensOnDiscussion("x1", linkedSearch("x1", "?experiment_id=x1"))).toBe(false);
});

test("Activity says what happened to a comment, and keeps a removed text from readers who can't see it", () => {
  const titles = (id: unknown) => ({ x1: "Overnight sweep" })[id as string];
  const people = (id: unknown) => ({ u2: "Bob" })[id as string] ?? "a former member";
  const removed = { comment: "c1", experiment: "x1", node: "n1", author: "u2", text: "Wrong   wafer\nlot" };
  expect(discussionActivity(english, "comment.remove", removed, titles, people)).toBe("removed Bob's comment on Overnight sweep: “Wrong wafer lot”");
  expect(discussionActivity(english, "comment.remove", { comment: "c1", experiment: "x9", node: "n1", author: "u2", redacted: true }, titles, people)).toBe(
    "removed Bob's comment on an experiment (its text shows only to people who can see that experiment)",
  );
  expect(discussionActivity(english, "comment.resolve", { comment: "c1", experiment: "x1" }, titles, people)).toBe("resolved a thread on Overnight sweep");
  expect(discussionActivity(english, "comment.reopen", { comment: "c1", experiment: "x9" }, titles, people)).toBe("reopened a thread on an experiment");
  expect(discussionActivity(chinese, "comment.remove", { ...removed, redacted: true }, titles, people)).toBe(
    "移除了 Overnight sweep 中 Bob 的留言（只有能檢視該實驗的人可查看留言內容）",
  );
  expect(discussionActivity(english, "grant.set", {}, titles, people)).toBeNull();
});

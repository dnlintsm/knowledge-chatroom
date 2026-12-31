import type { ActivityTranslator } from "../../i18n/messages";
/**
 * Discussion on an Experiment (docs/specs/discussion.md): threads of comments on it
 * and its Runs, and conclusions proposed from them to its node. The API's
 * /experiments/{id}/comments and /comments routes, the comment changes from
 * the event stream, and what the screens say about them.
 */

import { fromMarkdown } from "mdast-util-from-markdown";
import type { components } from "@knowledge-chatroom/contracts/generated/storage-api";
import type { CommentEvent } from "@knowledge-chatroom/contracts/storage-contract";
import { apiFetch, type Proposal } from "./server-files";

type Schema = components["schemas"];

export type Discussion = Schema["Discussion"];
export type CommentThread = Schema["CommentThread"];
export type ShownComment = Schema["ShownComment"];
export type Comment = Schema["Comment"];
export type CommentPerson = Schema["CommentPerson"];
export type CommentVersion = Schema["CommentVersion"];
export type Conclusion = CommentThread["conclusions"][number];

/** At most this many characters in a comment, as the server counts them. */
export const MAX_COMMENT = 10_000;

/** What a refused comment request said: its message, and the 409's fields. */
export class CommentRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly data: {
      /** The comment, or the file a conclusion goes to, isn't the version named. */
      changed?: boolean;
      /** The file's version now (null: there is none), with `changed` on a conclusion. */
      sha256?: string | null;
      /** The comment was deleted or removed. */
      gone?: boolean;
      /** Your other open proposal for that file. */
      openProposal?: string;
    },
  ) {
    super(message);
  }
}

async function commentRequest<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await apiFetch(url, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new CommentRequestError(data.error ?? `${method} comment: ${res.status}`, res.status, data as CommentRequestError["data"]);
  }
  return data;
}

const id = encodeURIComponent;

/** An Experiment's threads, newest activity first, with what you may do in each. */
export const getDiscussion = (experimentId: string) =>
  commentRequest<Discussion>("GET", `/api/experiments/${id(experimentId)}/comments`);

/** A new thread (on a Run, with `runId`), or a reply to one (`threadId`). */
export const postComment = (experimentId: string, comment: { body: string; runId?: string; threadId?: string }) =>
  commentRequest<Comment>("POST", `/api/experiments/${id(experimentId)}/comments`, comment);

/** Edits your comment; `editedAt` names the text you edited (null: never edited). */
export const editComment = (commentId: string, body: string, editedAt: string | null) =>
  commentRequest<Comment>("PATCH", `/api/comments/${id(commentId)}`, { body, editedAt });

/** Deletes your comment, or removes someone else's as a moderator. */
export const deleteComment = (commentId: string) => commentRequest<Comment>("DELETE", `/api/comments/${id(commentId)}`);

export const commentVersions = (commentId: string) =>
  commentRequest<{ versions: CommentVersion[] }>("GET", `/api/comments/${id(commentId)}/versions`).then((r) => r.versions);

export const setThreadResolved = (commentId: string, resolved: boolean) =>
  commentRequest<Comment>("POST", `/api/comments/${id(commentId)}/${resolved ? "resolve" : "reopen"}`);

/**
 * Proposes a thread's conclusion: a new file (`path` empty for the first free
 * conclusions/<title>.md) or a section of an existing one. `base` is the file
 * as previewed, null for a new file.
 */
export const proposeConclusion = (
  commentId: string,
  conclusion: { text: string; path?: string; mode: "new" | "section"; base: string | null },
) => commentRequest<Proposal>("POST", `/api/comments/${id(commentId)}/conclusion`, conclusion);

/**
 * Comment changes from the workspace's event stream, for the views that show
 * a discussion. The store hands each one on here.
 */
const commentEvents = new EventTarget();

export function announceCommentEvent(event: CommentEvent) {
  commentEvents.dispatchEvent(new CustomEvent<CommentEvent>("comment", { detail: event }));
}

/** Calls `listener` for each comment change; returns the unsubscribe. */
export function onCommentEvent(listener: (event: CommentEvent) => void): () => void {
  const handler = (e: Event) => listener((e as CustomEvent<CommentEvent>).detail);
  commentEvents.addEventListener("comment", handler);
  return () => commentEvents.removeEventListener("comment", handler);
}

/** Who wrote a comment, as the thread says it. */
export function personName(person: CommentPerson | null): string {
  if (!person || !person.member) return "A former member";
  return person.name ?? "Someone";
}

/** What a comment shows in place of its text once it has none. */
export function goneText(comment: Comment): string | null {
  if (comment.removedBy || comment.removedAt) return `Removed by ${personName(comment.removedBy)}`;
  if (comment.deleted) return "Comment deleted";
  return null;
}

/** Threads still open: the Discussion's count. */
export const openThreads = (discussion: Discussion) => discussion.threads.filter((t) => !t.resolvedAt).length;

/** The threads that name a Run. */
export const threadsOnRun = (discussion: Discussion, runId: string) => discussion.threads.filter((t) => t.runId === runId);

/** The thread a comment id names: the thread itself, or the one a reply is in. */
export function findThread(discussion: Discussion, commentId: string): CommentThread | undefined {
  return discussion.threads.find((t) => t.id === commentId || t.replies.some((r) => r.id === commentId));
}

/** "1 reply", "3 replies". */
export const repliesText = (n: number) => (n === 1 ? "1 reply" : `${n} replies`);

/** "2 threads" about a Run. */
export const threadsText = (n: number) => (n === 1 ? "1 thread" : `${n} threads`);

type MarkdownNode = { type: string; value?: string; alt?: string | null; children?: MarkdownNode[] };

/** A comment's words without its Markdown, for one line: no raw HTML, an image by its alt text. */
export function plainText(markdown: string): string {
  const words: string[] = [];
  function visit(node: MarkdownNode) {
    if (node.type === "html") return;
    if (node.type === "image") words.push(node.alt ?? "");
    else if (typeof node.value === "string") words.push(node.value);
    node.children?.forEach(visit);
    // Blocks are apart from each other on the line.
    if (node.type === "paragraph" || node.type === "heading" || node.type === "listItem") words.push(" ");
  }
  visit(fromMarkdown(markdown) as MarkdownNode);
  return words.join("").replace(/\s+/g, " ").trim();
}

/** The thread's line in its folded (resolved) form: the start of what its first comment says. */
export function foldedLine(thread: CommentThread, length = 80): string {
  const text = goneText(thread) ?? plainText(thread.body ?? "");
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

/** "Proposed to Etch · conclusions/Overnight sweep.md · open". */
export const conclusionLine = (conclusion: Conclusion, nodeName: string) =>
  `Proposed to ${nodeName} · ${conclusion.path} · ${conclusion.status}`;

/** The conclusion's text to start from: the thread's first comment. */
export const draftConclusion = (thread: CommentThread) => thread.body ?? "";

/** An Experiment's title as a file name, as the server makes it: no slashes or control characters. */
export function conclusionFileName(title: string): string {
  const name = title
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f/\\]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[ .]+|[ .]+$/g, "");
  return name.slice(0, 120) || "Experiment";
}

/** Where a new conclusion goes unless another file is chosen (or that one is taken). */
export const defaultConclusionPath = (title: string) => `conclusions/${conclusionFileName(title)}.md`;

/** The links under a conclusion back to where it came from, as the server writes them. */
export function conclusionFooter(experiment: { id: string; title: string }, thread: Pick<Comment, "id" | "runId" | "runNumber">): string {
  const place = `/?experiment_id=${experiment.id}`;
  const parts = [`From the discussion on [${experiment.title}](${place})`];
  if (thread.runId) parts.push(`about [Run ${thread.runNumber}](${place}&run_id=${thread.runId})`);
  parts.push(`([thread](${place}&comment_id=${thread.id}))`);
  return `---\n\n${parts.join(" ")}.`;
}

/**
 * The file a conclusion proposes, as the reviewer will see it: a new file
 * (`existing` null), or the existing one with the conclusion added as a section.
 */
export function conclusionFile(
  experiment: { id: string; title: string },
  thread: Pick<Comment, "id" | "runId" | "runNumber">,
  text: string,
  existing: string | null,
): string {
  const footer = conclusionFooter(experiment, thread);
  if (existing === null) return `# ${experiment.title}\n\n${text.trim()}\n\n${footer}\n`;
  return `${existing.replace(/\n+$/, "")}\n\n## Conclusion: ${experiment.title}\n\n${text.trim()}\n\n${footer}\n`;
}

/** The parameters that open a thread: `run_id` (the Run it is about) and `comment_id`. */
export const RUN_PARAM = "run_id";
export const COMMENT_PARAM = "comment_id";

/** The Run and comment a URL query string names, as a conclusion's links do. */
export function threadFromSearch(search: string): { runId: string | null; commentId: string | null } {
  const params = new URLSearchParams(search);
  return { runId: params.get(RUN_PARAM)?.trim() || null, commentId: params.get(COMMENT_PARAM)?.trim() || null };
}

/**
 * A thread to show once its Experiment's panel opens, from somewhere that
 * isn't a link: the proposal review's "Open the discussion". It holds until
 * another Experiment is entered.
 */
let pending: { experiment: string; comment: string } | null = null;

export function showThreadNext(experimentId: string, commentId: string) {
  pending = { experiment: experimentId, comment: commentId };
}

/** In an Experiment now: a thread asked for in another one is forgotten. */
export function enteredExperiment(experimentId: string) {
  if (pending && pending.experiment !== experimentId) pending = null;
}

/** The URL's query string when it names this Experiment (`experiment_id`), else none. */
export function linkedSearch(experimentId: string, search: string): string {
  return new URLSearchParams(search).get("experiment_id") === experimentId ? search : "";
}

/** The thread to show in this Experiment: one asked for, else one its link (`search`) names. */
export function threadToShow(experimentId: string, search: string): string | null {
  return pending?.experiment === experimentId ? pending.comment : threadFromSearch(search).commentId;
}

/**
 * Whether entering this Experiment opens its panel rather than its report:
 * its link (`search`) names a Run or a thread, or the review asked for one.
 */
export function opensOnDiscussion(experimentId: string, search: string): boolean {
  const { runId, commentId } = threadFromSearch(search);
  return Boolean(runId || commentId || pending?.experiment === experimentId);
}

/**
 * What the Activity tab says about a comment entry, or null for another
 * action. `experiment` names the Experiment when you can see it.
 */
export function discussionActivity(
  t: ActivityTranslator,
  action: string,
  target: Record<string, unknown>,
  experiment: (id: unknown) => string | undefined,
  person: (id: unknown) => string,
): string | null {
  const title = experiment(target.experiment) || t("anExperiment");
  switch (action) {
    case "comment.remove": {
      const comment = target.author ? t("authorComment", { name: person(target.author) }) : t("aComment");
      if (target.redacted === true) return t("commentRedacted", { comment, experiment: title });
      const text = typeof target.text === "string" ? target.text.replace(/\s+/g, " ").trim() : "";
      const quoted = text.length > 120 ? `${text.slice(0, 119)}…` : text;
      return quoted ? t("commentQuoted", { comment, experiment: title, text: quoted }) : t("commentRemoved", { comment, experiment: title });
    }
    case "comment.resolve":
      return t("threadResolved", { experiment: title });
    case "comment.reopen":
      return t("threadReopened", { experiment: title });
    default:
      return null;
  }
}

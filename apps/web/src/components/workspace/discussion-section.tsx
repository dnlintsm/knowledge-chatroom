"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { Check, ChevronRight, FileText, MessageSquare, RotateCcw, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { CommentMarkdown } from "./comment-markdown";
import {
  commentVersions,
  CommentRequestError,
  conclusionFile,
  conclusionLine,
  defaultConclusionPath,
  deleteComment,
  draftConclusion,
  editComment,
  findThread,
  foldedLine,
  getDiscussion,
  goneText,
  MAX_COMMENT,
  onCommentEvent,
  openThreads,
  personName,
  postComment,
  proposeConclusion,
  repliesText,
  setThreadResolved,
  linkedSearch,
  threadFromSearch,
  threadToShow,
  threadsOnRun,
  type CommentThread,
  type CommentVersion,
  type Discussion,
  type ShownComment,
} from "./discussion";
import { placeName } from "./experiment-panel";
import { ActionButton, Section } from "./panel-parts";
import { Diff } from "./review-panel";
import { runName, type Run } from "./run-records";
import { RunsSection, type RunTalk } from "./runs-section";
import { listServerFiles, loadServerText, type Experiment } from "./server-files";
import { useWorkspace } from "./store";

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * An Experiment's discussion, kept current: loaded again on a comment change
 * from the event stream, when the Experiment is archived or restored, and
 * when a proposal from it changes (a conclusion's state shows in its thread).
 */
export function useDiscussion(experiment: Experiment) {
  const ws = useWorkspace();
  const [discussion, setDiscussion] = useState<Discussion | null>(null);
  const [error, setError] = useState<string | null>(null);
  // No discussion to show: a server without comments, or an Experiment gone meanwhile.
  const [unavailable, setUnavailable] = useState(false);
  // Only the latest load lands: an earlier answer may come back after it.
  const latest = useRef(0);
  const experimentId = experiment.id;
  const reload = useCallback(async () => {
    const n = ++latest.current;
    try {
      const found = await getDiscussion(experimentId);
      if (n !== latest.current) return;
      setDiscussion(found);
      setError(null);
      setUnavailable(false);
    } catch (err) {
      if (n !== latest.current) return;
      if (err instanceof CommentRequestError && err.status === 404) setUnavailable(true);
      else setError(message(err));
    }
  }, [experimentId]);
  const proposals = ws.proposals
    .filter((p) => p.experiment === experimentId)
    .map((p) => `${p.id}:${p.status}:${p.updatedAt}`)
    .join();
  useEffect(() => {
    void reload();
  }, [reload, experiment.status, proposals]);
  useEffect(
    () =>
      onCommentEvent((event) => {
        if (event.experiment === experimentId) void reload();
      }),
    [experimentId, reload],
  );
  return { discussion: discussion?.experimentId === experimentId ? discussion : null, error, unavailable, reload };
}

export type DiscussionState = ReturnType<typeof useDiscussion>;

/** The URL's query string when it names this Experiment, else none. */
const searchFor = (experimentId: string) => (typeof window === "undefined" ? "" : linkedSearch(experimentId, window.location.search));

/**
 * Runs, and the Discussion below them, which share what the discussion
 * says: a Run's thread count, and Discuss this Run starting a thread on it.
 */
export function RunsAndDiscussion({ experiment, canChange, canRerun }: { experiment: Experiment; canChange: boolean; canRerun: boolean }) {
  const state = useDiscussion(experiment);
  const [composeRun, setComposeRun] = useState<Run | null>(null);
  const [onlyRun, setOnlyRun] = useState<Run | null>(null);
  const section = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  // A link to a Run (a conclusion's "about Run 3") opens it.
  const [initialRun] = useState(() => threadFromSearch(searchFor(experiment.id)).runId);
  const discussion = state.discussion;
  const toDiscussion = (then?: () => void) =>
    requestAnimationFrame(() => {
      section.current?.scrollIntoView({ block: "start", behavior: "smooth" });
      then?.();
    });
  const talk: RunTalk | undefined = discussion
    ? {
        canComment: discussion.canComment,
        threads: (runId) => threadsOnRun(discussion, runId).length,
        discuss: (run) => {
          setComposeRun(run);
          setOnlyRun(null);
          toDiscussion(() => composer.current?.focus({ preventScroll: true }));
        },
        show: (run) => {
          setOnlyRun(run);
          toDiscussion();
        },
      }
    : undefined;
  return (
    <>
      <RunsSection experiment={experiment} canChange={canChange} canRerun={canRerun} talk={talk} initialRun={initialRun} />
      <DiscussionSection
        experiment={experiment}
        state={state}
        composeRun={composeRun}
        onComposeRun={setComposeRun}
        onlyRun={onlyRun}
        onOnlyRun={setOnlyRun}
        sectionRef={section}
        composerRef={composer}
      />
    </>
  );
}

/**
 * Discussion, below Runs (docs/discussion.md, "Screens"): the threads, newest
 * activity first, and a box to start one, on the whole Experiment or on a Run.
 */
export function DiscussionSection({
  experiment,
  state,
  composeRun,
  onComposeRun,
  onlyRun,
  onOnlyRun,
  sectionRef,
  composerRef,
}: {
  experiment: Experiment;
  state: DiscussionState;
  /** The Run a new thread names (Discuss this Run), or null for the whole Experiment. */
  composeRun: Run | null;
  onComposeRun: (run: Run | null) => void;
  /** Show only the threads on this Run. */
  onlyRun: Run | null;
  onOnlyRun: (run: Run | null) => void;
  sectionRef?: Ref<HTMLDivElement>;
  composerRef?: Ref<HTMLTextAreaElement>;
}) {
  const { discussion, error, unavailable, reload } = state;
  // The thread a link or the proposal review asked for: shown unfolded, once loaded.
  const [focus, setFocus] = useState<string | null>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    setFocus(threadToShow(experiment.id, searchFor(experiment.id)));
  }, [experiment.id]);
  const focused = discussion && focus ? findThread(discussion, focus) : undefined;
  useEffect(() => {
    if (!focused) return;
    document.getElementById(threadAnchor(focused.id))?.scrollIntoView({ block: "center" });
  }, [focused]);

  if (unavailable) return null;
  const count = discussion ? openThreads(discussion) : 0;
  const shown = discussion ? (onlyRun ? discussion.threads.filter((t) => t.runId === onlyRun.id) : discussion.threads) : [];

  return (
    <div ref={sectionRef} className="scroll-mt-4">
      <Section title={count ? `Discussion · ${count} open` : "Discussion"}>
        {discussion && !discussion.open && (
          <p role="status" className="px-2 text-xs text-[var(--muted-foreground)]">
            Discussion is closed while this Experiment is archived.
          </p>
        )}
        {discussion?.canComment && (
          <Composer
            label="New thread"
            placeholder={composeRun ? `What about ${runName(composeRun)}?` : "Start a thread about this Experiment or its results"}
            submit="Comment"
            textareaRef={composerRef}
            run={composeRun}
            onClearRun={() => onComposeRun(null)}
            onSend={async (body) => {
              await postComment(experiment.id, { body, runId: composeRun?.id });
              onComposeRun(null);
              await reload();
            }}
          />
        )}
        {error && (
          <p role="alert" className="text-xs text-red-500">
            {error}
          </p>
        )}
        {onlyRun && (
          <p className="flex items-center gap-2 px-2 text-xs text-[var(--muted-foreground)]">
            Threads on {runName(onlyRun)}
            <button type="button" className="cursor-pointer underline underline-offset-2 hover:text-[var(--foreground)]" onClick={() => onOnlyRun(null)}>
              Show all
            </button>
          </p>
        )}
        {discussion === null ? (
          !error && <p className="text-xs text-[var(--muted-foreground)]">Loading the discussion…</p>
        ) : shown.length === 0 ? (
          <p className="px-2 text-xs text-[var(--muted-foreground)]">
            {onlyRun
              ? `No threads on ${runName(onlyRun)} yet.`
              : "No comments yet. Comments are kept beside the Runs they are about; they never change a Run's record."}
          </p>
        ) : (
          <ul aria-label="Threads" className="flex flex-col gap-2">
            {shown.map((thread) => (
              <ThreadView
                key={thread.id}
                thread={thread}
                experiment={experiment}
                highlighted={focused?.id === thread.id}
                onChanged={() => void reload()}
              />
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}

const threadAnchor = (id: string) => `thread-${id}`;

/** A thread: its first comment and replies, folded to one line once resolved. */
function ThreadView({
  thread,
  experiment,
  highlighted,
  onChanged,
}: {
  thread: CommentThread;
  experiment: Experiment;
  highlighted: boolean;
  onChanged: () => void;
}) {
  const ws = useWorkspace();
  const resolved = thread.resolvedAt !== null;
  const [unfolded, setUnfolded] = useState(highlighted);
  useEffect(() => {
    if (highlighted) setUnfolded(true);
  }, [highlighted]);
  const [replying, setReplying] = useState(false);
  const [concluding, setConcluding] = useState(false);
  // Comments of this thread being edited here.
  const [editing, setEditing] = useState<ReadonlySet<string>>(new Set());
  const onEditing = useCallback((id: string, on: boolean) => {
    setEditing((now) => {
      if (now.has(id) === on) return now;
      const next = new Set(now);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  // Something unsent is being written in it: it stays open even when someone
  // resolves it meanwhile, as folding would throw the text away.
  const drafting = replying || concluding || editing.size > 0;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const author = personName(thread.author);
  const nodeName = placeName(ws.nodes, experiment.nodeId);
  const run = thread.runNumber !== null ? `Run ${thread.runNumber}` : null;

  const resolve = async (to: boolean) => {
    setBusy(true);
    try {
      await setThreadResolved(thread.id, to);
      setError(null);
      if (!to) setUnfolded(true);
      onChanged();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  if (resolved && !unfolded && !drafting) {
    return (
      <li id={threadAnchor(thread.id)} data-testid="thread" data-resolved="true" className="rounded-md border border-[var(--border)]">
        <button
          type="button"
          aria-expanded={false}
          aria-label={`Resolved thread by ${author}`}
          onClick={() => setUnfolded(true)}
          className="flex w-full min-w-0 cursor-pointer items-center gap-2 px-2 py-1.5 text-left text-xs text-[var(--muted-foreground)] hover:bg-[var(--secondary)]"
        >
          <ChevronRight className="size-3.5 shrink-0" />
          <Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
          <span className="shrink-0">Resolved</span>
          {run && <span className="shrink-0">· {run}</span>}
          <span className="min-w-0 truncate">
            · <span className="text-[var(--foreground)]">{author}</span>: {foldedLine(thread)}
          </span>
          {thread.replies.length > 0 && <span className="ml-auto shrink-0">{repliesText(thread.replies.length)}</span>}
        </button>
      </li>
    );
  }

  return (
    <li
      id={threadAnchor(thread.id)}
      data-testid="thread"
      data-resolved={resolved}
      aria-label={`Thread by ${author}`}
      className={cn(
        "flex flex-col gap-2 rounded-md border border-[var(--border)] px-3 py-2 text-xs",
        highlighted && "border-[var(--ring)] ring-1 ring-[var(--ring)]",
      )}
    >
      {(run || resolved) && (
        <div className="flex items-center gap-2 text-[var(--muted-foreground)]">
          {resolved && (
            <button
              type="button"
              aria-expanded
              disabled={drafting}
              title={drafting ? "Send or cancel what you're writing first" : "Fold this thread"}
              onClick={() => setUnfolded(false)}
              className="flex cursor-pointer items-center gap-1 hover:text-[var(--foreground)] disabled:cursor-default"
            >
              <ChevronRight className="size-3.5 rotate-90" />
              <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden />
              Resolved{thread.resolvedBy ? ` by ${personName(thread.resolvedBy)}` : ""}
            </button>
          )}
          {run && <span className="rounded-full border border-[var(--border)] px-1.5 text-[10px] uppercase tracking-wide">on {run}</span>}
        </div>
      )}
      <CommentView comment={thread} onChanged={onChanged} onEditing={onEditing} />
      {thread.replies.length > 0 && (
        <ul aria-label="Replies" className="ml-3 flex flex-col gap-2 border-l border-[var(--border)] pl-3">
          {thread.replies.map((reply) => (
            <li key={reply.id}>
              <CommentView comment={reply} onChanged={onChanged} onEditing={onEditing} />
            </li>
          ))}
        </ul>
      )}
      {replying && (
        <div className="ml-3 pl-3">
          <Composer
            label={`Reply to ${author}`}
            placeholder="Reply"
            submit="Reply"
            autoFocus
            onCancel={() => setReplying(false)}
            onSend={async (body) => {
              await postComment(experiment.id, { body, threadId: thread.id });
              setReplying(false);
              onChanged();
            }}
          />
        </div>
      )}
      {thread.conclusions.length > 0 && (
        <ul aria-label="Conclusions" className="flex flex-col gap-0.5">
          {thread.conclusions.map((c) => (
            <li key={c.id} data-testid="conclusion" data-status={c.status} className="flex min-w-0 items-center gap-1.5 text-[var(--muted-foreground)]">
              <FileText className="size-3.5 shrink-0" aria-hidden />
              <span className="min-w-0 truncate">{conclusionLine(c, placeName(ws.nodes, c.node))}</span>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="text-red-500">
          {error}
        </p>
      )}
      {(thread.canReply || thread.canResolve || thread.canReopen || thread.canConclude) && !concluding && (
        <div className="flex flex-wrap gap-2">
          {thread.canReply && !replying && (
            <ActionButton onClick={() => setReplying(true)}>
              <MessageSquare className="size-3.5" /> Reply
            </ActionButton>
          )}
          {thread.canResolve && !resolved && (
            <ActionButton onClick={() => void resolve(true)} disabled={busy} title="The question is answered. Resolving doesn't change Knowledge.">
              <Check className="size-3.5" /> Resolve
            </ActionButton>
          )}
          {thread.canReopen && resolved && (
            <ActionButton onClick={() => void resolve(false)} disabled={busy}>
              <RotateCcw className="size-3.5" /> Reopen
            </ActionButton>
          )}
          {thread.canConclude && (
            <ActionButton onClick={() => setConcluding(true)} title={`Propose what this thread concluded to ${nodeName}'s Knowledge`}>
              <FileText className="size-3.5" /> Propose as conclusion
            </ActionButton>
          )}
        </div>
      )}
      {concluding && (
        <ConclusionForm
          thread={thread}
          experiment={experiment}
          onCancel={() => setConcluding(false)}
          onProposed={() => {
            setConcluding(false);
            onChanged();
          }}
        />
      )}
    </li>
  );
}

/** One comment: who wrote it and when, its text, and what you may do with it. */
function CommentView({
  comment,
  onChanged,
  onEditing,
}: {
  comment: ShownComment;
  onChanged: () => void;
  /** Says when an edit of it is open here, so its thread stays open meanwhile. */
  onEditing: (id: string, on: boolean) => void;
}) {
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    onEditing(comment.id, editing);
    return () => onEditing(comment.id, false);
  }, [comment.id, editing, onEditing]);
  const [confirming, setConfirming] = useState(false);
  const [history, setHistory] = useState<CommentVersion[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gone = goneText(comment);
  const removing = !comment.mine && comment.canRemove;
  // A deleted or removed comment's earlier texts go with it, from the screen too.
  useEffect(() => {
    if (gone) setHistory(null);
  }, [gone]);
  // The text an edit replaces, named by when it was edited (null: never). Set
  // when editing starts, so a save never replaces a version it didn't start from.
  const editBase = useRef<string | null>(null);
  const stale = useRef(false);
  useEffect(() => {
    if (!stale.current) return;
    stale.current = false;
    editBase.current = comment.editedAt;
  }, [comment.editedAt]);
  const startEditing = () => {
    editBase.current = comment.editedAt;
    stale.current = false;
    setEditing(true);
  };

  const takeAway = async () => {
    setBusy(true);
    try {
      await deleteComment(comment.id);
      setConfirming(false);
      setError(null);
      onChanged();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };
  const showHistory = async () => {
    if (history) {
      setHistory(null);
      return;
    }
    try {
      setHistory(await commentVersions(comment.id));
    } catch (err) {
      setError(message(err));
    }
  };

  return (
    <div data-testid="comment" className="flex flex-col gap-0.5">
      <div className="flex flex-wrap items-baseline gap-x-1.5 text-[var(--muted-foreground)]">
        <span className="font-medium text-[var(--foreground)]">{personName(comment.author)}</span>
        <span>{when(comment.createdAt)}</span>
        {comment.editedAt && !gone && (
          <button
            type="button"
            aria-expanded={history !== null}
            title={`Edited ${when(comment.editedAt)}. Show earlier versions`}
            onClick={() => void showHistory()}
            className="cursor-pointer underline-offset-2 hover:text-[var(--foreground)] hover:underline"
          >
            · edited
          </button>
        )}
        {!editing && !confirming && !gone && (
          <span className="ml-auto flex gap-2">
            {comment.canEdit && <TextButton onClick={startEditing}>Edit</TextButton>}
            {comment.canDelete && <TextButton onClick={() => setConfirming(true)}>Delete</TextButton>}
            {removing && <TextButton onClick={() => setConfirming(true)}>Remove</TextButton>}
          </span>
        )}
      </div>
      {gone ? (
        <p className="italic text-[var(--muted-foreground)]">{gone}</p>
      ) : editing ? (
        <Composer
          label="Edit comment"
          initial={comment.body ?? ""}
          submit="Save"
          autoFocus
          onCancel={() => setEditing(false)}
          onSend={async (body) => {
            try {
              await editComment(comment.id, body, editBase.current);
            } catch (err) {
              if (err instanceof CommentRequestError && err.data.changed) {
                // Saving again replaces the newer text knowingly: the one shown once the discussion reloads.
                editBase.current = comment.editedAt;
                stale.current = true;
                onChanged();
              }
              throw err;
            }
            setEditing(false);
            onChanged();
          }}
          explain={(err) =>
            err instanceof CommentRequestError && err.data.changed
              ? "This comment was edited somewhere else since you started. Save again to replace that version with yours, or Cancel to keep it."
              : null
          }
        />
      ) : (
        <CommentMarkdown text={comment.body ?? ""} />
      )}
      {confirming && (
        <div role="group" aria-label={removing ? "Remove comment" : "Delete comment"} className="flex flex-wrap items-center gap-2 text-[var(--muted-foreground)]">
          {removing
            ? `Remove ${personName(comment.author)}'s comment? The thread says who removed it, and the audit log keeps its text.`
            : "Delete your comment? Replies keep their place."}
          <ActionButton onClick={() => void takeAway()} disabled={busy} destructive>
            {removing ? "Remove comment" : "Delete comment"}
          </ActionButton>
          <ActionButton onClick={() => setConfirming(false)}>Cancel</ActionButton>
        </div>
      )}
      {history && !gone && (
        <div aria-label="Earlier versions" role="region" className="flex flex-col gap-1 rounded-md bg-surface-raised px-2 py-1">
          {history.length === 0 ? (
            <p className="text-[var(--muted-foreground)]">No earlier versions.</p>
          ) : (
            history.map((v, i) => (
              <div key={i} className="flex flex-col">
                <span className="text-[var(--muted-foreground)]">{when(v.createdAt)}</span>
                <CommentMarkdown text={v.body} />
              </div>
            ))
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-red-500">
          {error}
        </p>
      )}
    </div>
  );
}

function TextButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="cursor-pointer text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:underline">
      {children}
    </button>
  );
}

/**
 * A box to write a comment in. What is typed stays when the discussion
 * reloads, and when sending fails; it clears once sent.
 */
function Composer({
  label,
  placeholder,
  initial = "",
  submit,
  autoFocus,
  run,
  onClearRun,
  onCancel,
  onSend,
  explain,
  textareaRef,
}: {
  label: string;
  placeholder?: string;
  initial?: string;
  submit: string;
  autoFocus?: boolean;
  /** The Run a new thread names. */
  run?: Run | null;
  onClearRun?: () => void;
  onCancel?: () => void;
  onSend: (body: string) => Promise<void>;
  /** A clearer message for a refusal, or null for the server's own. */
  explain?: (err: unknown) => string | null;
  textareaRef?: Ref<HTMLTextAreaElement>;
}) {
  const [body, setBody] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const empty = !body.trim();
  const tooLong = body.length > MAX_COMMENT;
  const send = async () => {
    if (empty || tooLong || busy) return;
    setBusy(true);
    try {
      await onSend(body);
      setBody("");
      setError(null);
    } catch (err) {
      setError(explain?.(err) ?? message(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      aria-label={label}
      className="flex flex-col gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      {run && (
        <span className="flex w-fit items-center gap-1 rounded-full border border-[var(--border)] px-2 py-0.5 text-[11px] text-[var(--muted-foreground)]">
          On {runName(run)}
          <button type="button" aria-label={`Not about ${runName(run)}`} onClick={onClearRun} className="cursor-pointer hover:text-[var(--foreground)]">
            <X className="size-3" />
          </button>
        </span>
      )}
      <textarea
        ref={textareaRef}
        aria-label={label}
        value={body}
        // What is sent is what the box shows: no typing into it until the send is done.
        readOnly={busy}
        rows={body.includes("\n") ? 4 : 2}
        placeholder={placeholder}
        autoFocus={autoFocus}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void send();
          }
          if (e.key === "Escape" && onCancel) onCancel();
        }}
        className="w-full resize-y rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5 text-[13px] outline-none focus:border-[var(--ring)]"
      />
      {error && (
        <p role="alert" className="text-xs text-red-500">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2 text-xs">
        <button
          type="submit"
          disabled={empty || tooLong || busy}
          className="h-7 cursor-pointer rounded-md bg-brand px-2 text-brand-foreground disabled:cursor-default disabled:opacity-50"
        >
          {submit}
        </button>
        {onCancel && <ActionButton onClick={onCancel}>Cancel</ActionButton>}
        <span className={cn("ml-auto text-[var(--muted-foreground)]", tooLong && "text-red-500")}>
          {body.length > MAX_COMMENT * 0.9 ? `${body.length.toLocaleString()} / ${MAX_COMMENT.toLocaleString()}` : "Markdown"}
        </span>
      </div>
    </form>
  );
}

type Target = { mode: "new"; path: string } | { mode: "section"; path: string };

/**
 * Propose as conclusion (docs/discussion.md, decision 8): the text, drafted
 * from the thread's first comment, the file in the node it goes to, and the
 * file as the reviewer will see it. The proposal names the version previewed,
 * so a file that changed meanwhile is shown again rather than overwritten.
 */
function ConclusionForm({
  thread,
  experiment,
  onCancel,
  onProposed,
}: {
  thread: CommentThread;
  experiment: Experiment;
  onCancel: () => void;
  onProposed: () => void;
}) {
  const ws = useWorkspace();
  const node = experiment.nodeId;
  const nodeName = placeName(ws.nodes, node);
  const [text, setText] = useState(() => draftConclusion(thread));
  const [target, setTarget] = useState<Target>({ mode: "new", path: "" });
  // The node's Markdown files, for a section; loaded when asked for.
  const [files, setFiles] = useState<string[] | null>(null);
  // The file a section adds to, as previewed: its text and version.
  const [existing, setExisting] = useState<{ path: string; content: string; sha256: string | null } | null>(null);
  const [round, setRound] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (target.mode !== "section" || files !== null) return;
    let live = true;
    void listServerFiles(node).then((list) => {
      if (!live) return;
      const md = Array.isArray(list) ? list.filter((f) => /\.md$/i.test(f.path)).map((f) => f.path).sort() : [];
      setFiles(md);
    });
    return () => {
      live = false;
    };
  }, [target.mode, files, node]);

  const sectionPath = target.mode === "section" ? target.path : "";
  useEffect(() => {
    setExisting(null);
    if (!sectionPath) return;
    let live = true;
    loadServerText(sectionPath, node)
      .then((found) => live && setExisting({ path: sectionPath, ...found }))
      .catch((err: unknown) => live && setError(message(err)));
    return () => {
      live = false;
    };
  }, [sectionPath, node, round]);

  const newPath = target.mode === "new" ? target.path.trim() : "";
  const shownPath = target.mode === "new" ? newPath || defaultConclusionPath(experiment.title) : target.path;
  const before = target.mode === "section" ? (existing?.path === target.path ? existing.content : null) : "";
  const after = before === null ? null : conclusionFile(experiment, thread, text, target.mode === "section" ? before : null);
  const ready = text.trim() !== "" && after !== null && (target.mode === "new" || (target.path !== "" && existing?.sha256 != null));

  const send = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await proposeConclusion(thread.id, {
        text,
        mode: target.mode,
        path: target.mode === "new" ? newPath || undefined : target.path,
        base: target.mode === "section" ? (existing?.sha256 ?? null) : null,
      });
      onProposed();
    } catch (err) {
      setBusy(false);
      if (err instanceof CommentRequestError && err.data.changed) {
        const path = shownPath;
        if (err.data.sha256 == null) {
          // The file went: propose it as a new one there, if that is still wanted.
          setTarget({ mode: "new", path });
          setNotice(`${path} isn't there any more. Send again to propose it as a new file.`);
        } else if (target.mode === "new") {
          setTarget({ mode: "section", path });
          setNotice(`${path} exists now, so the conclusion is added to it as a section. Check the preview and send again.`);
        } else {
          setRound((n) => n + 1);
          setNotice(`${path} changed since you looked. The preview shows it as it is now; send again to propose.`);
        }
        setError(null);
        return;
      }
      setError(message(err));
    }
  };

  return (
    <form
      aria-label="Propose as conclusion"
      className="flex flex-col gap-2 rounded-md border border-[var(--border)] bg-surface-raised p-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready && !busy) void send();
      }}
    >
      <p className="text-[var(--muted-foreground)]">
        A proposal to {nodeName}&apos;s Knowledge, with links back to this thread. Someone who can edit {nodeName} accepts or rejects it.
      </p>
      <label className="flex flex-col gap-1">
        <span className="font-medium">Conclusion</span>
        <textarea
          aria-label="Conclusion"
          value={text}
          rows={4}
          onChange={(e) => setText(e.target.value)}
          className="w-full resize-y rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5 text-[13px] outline-none focus:border-[var(--ring)]"
        />
      </label>
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 font-medium">Where it goes in {nodeName}</legend>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name={`conclusion-${thread.id}`}
            checked={target.mode === "new"}
            onChange={() => setTarget({ mode: "new", path: "" })}
          />
          A new file
        </label>
        {target.mode === "new" && (
          <input
            aria-label="New file"
            value={target.path}
            placeholder={`${defaultConclusionPath(experiment.title)} (or the next free name)`}
            onChange={(e) => setTarget({ mode: "new", path: e.target.value })}
            className="ml-6 rounded-md border border-[var(--border)] bg-transparent px-2 py-1 font-[family-name:var(--font-code)] outline-none focus:border-[var(--ring)]"
          />
        )}
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name={`conclusion-${thread.id}`}
            checked={target.mode === "section"}
            onChange={() => setTarget({ mode: "section", path: "" })}
          />
          A section of a Markdown file there
        </label>
        {target.mode === "section" &&
          (files === null ? (
            <p className="ml-6 text-[var(--muted-foreground)]">Loading its files…</p>
          ) : files.length === 0 && !target.path ? (
            <p className="ml-6 text-[var(--muted-foreground)]">{nodeName} has no Markdown files yet.</p>
          ) : (
            <select
              aria-label="File"
              value={target.path}
              onChange={(e) => setTarget({ mode: "section", path: e.target.value })}
              className="ml-6 rounded-md border border-[var(--border)] bg-[var(--background)] px-2 py-1 font-[family-name:var(--font-code)] outline-none focus:border-[var(--ring)]"
            >
              <option value="">Choose a file</option>
              {[...new Set([...(files ?? []), ...(target.path ? [target.path] : [])])].map((path) => (
                <option key={path} value={path}>
                  {path}
                </option>
              ))}
            </select>
          ))}
      </fieldset>
      <div className="flex flex-col gap-1">
        <span className="font-medium">What the reviewer will see</span>
        <div aria-label="Preview" role="region" className="max-h-72 overflow-auto rounded-md border border-[var(--border)] bg-[var(--card)]">
          <p className="border-b border-[var(--border)] px-3 py-1 font-[family-name:var(--font-code)] text-[12px]">
            {shownPath}
            {target.mode === "new" && " · new file"}
          </p>
          {after === null ? (
            <p className="px-3 py-2 text-[var(--muted-foreground)]">{target.path ? "Loading the file…" : "Choose the file to add it to."}</p>
          ) : (
            <Diff before={before ?? ""} after={after} />
          )}
        </div>
      </div>
      {notice && (
        <p role="status" className="text-amber-700 dark:text-amber-400">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-red-500">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={!ready || busy}
          className="h-7 cursor-pointer rounded-md bg-brand px-2 text-brand-foreground disabled:cursor-default disabled:opacity-50"
        >
          Propose to {nodeName}
        </button>
        <ActionButton onClick={onCancel}>Cancel</ActionButton>
      </div>
    </form>
  );
}

/**
 * The thread a conclusion came from, read only, for its reviewer
 * (docs/discussion.md, "Review"). Only shown when the proposal names one,
 * which it does only to a reader who can see the Experiment.
 */
export function ConclusionThread({
  experimentId,
  commentId,
  title,
  onOpen,
}: {
  experimentId: string;
  commentId: string;
  title: string;
  onOpen: () => void;
}) {
  const [thread, setThread] = useState<CommentThread | null | undefined>(undefined);
  // Loaded again when the discussion changes, so the reviewer reads it as it is now.
  const [round, setRound] = useState(0);
  useEffect(
    () =>
      onCommentEvent((event) => {
        if (event.experiment === experimentId) setRound((n) => n + 1);
      }),
    [experimentId],
  );
  useEffect(() => {
    let live = true;
    getDiscussion(experimentId)
      .then((found) => live && setThread(findThread(found, commentId) ?? null))
      .catch(() => live && setThread(null));
    return () => {
      live = false;
    };
  }, [experimentId, commentId, round]);
  if (thread === null) return null;
  return (
    <section
      aria-label={`From a discussion on ${title}`}
      className="flex flex-col gap-2 border-b border-[var(--border)] px-4 py-2 text-xs"
    >
      <div className="flex items-center gap-2">
        <MessageSquare className="size-3.5 text-[var(--muted-foreground)]" aria-hidden />
        <span className="font-medium">From a discussion on {title}</span>
        {thread?.runNumber != null && <span className="text-[var(--muted-foreground)]">· on Run {thread.runNumber}</span>}
        {thread?.resolvedAt && <span className="text-[var(--muted-foreground)]">· resolved</span>}
        <button type="button" onClick={onOpen} className="ml-auto cursor-pointer text-[var(--muted-foreground)] underline-offset-2 hover:text-[var(--foreground)] hover:underline">
          Open the discussion
        </button>
      </div>
      {thread === undefined ? (
        <p className="text-[var(--muted-foreground)]">Loading the thread…</p>
      ) : (
        <ol aria-label="Thread" className="flex max-h-64 flex-col gap-2 overflow-auto">
          {[thread, ...thread.replies].map((c) => (
            <li key={c.id} className="flex flex-col gap-0.5">
              <span className="text-[var(--muted-foreground)]">
                <span className="font-medium text-[var(--foreground)]">{personName(c.author)}</span> {when(c.createdAt)}
                {c.editedAt && !goneText(c) && " · edited"}
              </span>
              {goneText(c) ? <p className="italic text-[var(--muted-foreground)]">{goneText(c)}</p> : <CommentMarkdown text={c.body ?? ""} />}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

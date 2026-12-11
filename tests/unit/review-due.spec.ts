import { test, expect } from "@playwright/test";
import { reviewDue } from "../../scripts/review-due.mjs";

type User = { login: string } | null;
type Review = { id: number; user: User; state: string; commit_id: string; body?: string | null };
type Comment = { pull_request_review_id: number; in_reply_to_id?: number | null };

const OLD = "1111111";
const HEAD = "2222222";

function pull(over: Record<string, unknown> = {}) {
  return { state: "open", draft: false, user: { login: "bob" }, head: { sha: HEAD }, requested_reviewers: [] as User[], ...over };
}

function due(pr: ReturnType<typeof pull>, reviews: Review[] = [], comments: Comment[] = []) {
  return reviewDue({ pr, reviews, comments, reviewer: "alice" }).due;
}

const alice = { login: "alice" };

test("a requested review is due, whatever came before", () => {
  const asked = pull({ requested_reviewers: [alice] });
  expect(due(asked)).toBe(true);
  // Asked again on a commit already reviewed: the author wants another look.
  expect(due(asked, [{ id: 1, user: alice, state: "CHANGES_REQUESTED", commit_id: HEAD, body: "x" }])).toBe(true);
  // Logins compare without regard to case.
  expect(due(pull({ requested_reviewers: [{ login: "Alice" }] }))).toBe(true);
});

test("someone never asked and never involved is left alone", () => {
  expect(due(pull())).toBe(false);
  expect(due(pull(), [{ id: 1, user: { login: "carol" }, state: "APPROVED", commit_id: OLD, body: "" }])).toBe(false);
  // A review whose account was deleted has no user.
  expect(due(pull(), [{ id: 1, user: null, state: "APPROVED", commit_id: OLD, body: "" }])).toBe(false);
});

test("new commits after a review make another one due", () => {
  expect(due(pull(), [{ id: 1, user: alice, state: "CHANGES_REQUESTED", commit_id: OLD, body: "x" }])).toBe(true);
  expect(due(pull(), [{ id: 1, user: alice, state: "COMMENTED", commit_id: OLD, body: "Looks close." }])).toBe(true);
  expect(
    due(pull(), [
      { id: 1, user: alice, state: "CHANGES_REQUESTED", commit_id: OLD, body: "x" },
      { id: 2, user: alice, state: "APPROVED", commit_id: HEAD, body: "" },
    ]),
  ).toBe(false);
});

test("an approval dismissed by a push still counts as having reviewed", () => {
  // With stale approvals dismissed, the push that makes a new review due is also what
  // turns the only review into DISMISSED.
  expect(due(pull(), [{ id: 1, user: alice, state: "DISMISSED", commit_id: OLD, body: "" }])).toBe(true);
  // Dismissed by a person on the commit it reviewed: nothing new to look at.
  expect(due(pull(), [{ id: 1, user: alice, state: "DISMISSED", commit_id: HEAD, body: "" }])).toBe(false);
});

test("a review of inline comments with no summary counts as a review", () => {
  const inlineOnly: Review = { id: 7, user: alice, state: "COMMENTED", commit_id: OLD, body: "" };
  expect(due(pull(), [inlineOnly], [{ pull_request_review_id: 7 }])).toBe(true);
  expect(due(pull(), [inlineOnly], [{ pull_request_review_id: 7, in_reply_to_id: null }])).toBe(true);
  // The same on the head commit is a review of the head.
  expect(due(pull(), [{ ...inlineOnly, commit_id: HEAD }], [{ pull_request_review_id: 7 }])).toBe(false);
});

test("replies in existing threads are not a review of that commit", () => {
  const reply: Comment = { pull_request_review_id: 8, in_reply_to_id: 100 };
  // Only ever replied: never reviewed, so pushes do not start a review.
  expect(due(pull(), [{ id: 8, user: alice, state: "COMMENTED", commit_id: OLD, body: "" }], [reply])).toBe(false);
  // Reviewed an older commit, then replied on the head: the head is still unreviewed.
  expect(
    due(
      pull(),
      [
        { id: 1, user: alice, state: "COMMENTED", commit_id: OLD, body: "x" },
        { id: 8, user: alice, state: "COMMENTED", commit_id: HEAD, body: "" },
      ],
      [reply],
    ),
  ).toBe(true);
  // A review that replies and also starts a thread did look at the commit.
  expect(
    due(pull(), [{ id: 8, user: alice, state: "COMMENTED", commit_id: OLD, body: "" }], [reply, { pull_request_review_id: 8 }]),
  ).toBe(true);
});

test("closed, draft and the reviewer's own pull requests are never due", () => {
  const reviews: Review[] = [{ id: 1, user: alice, state: "COMMENTED", commit_id: OLD, body: "x" }];
  expect(due(pull({ state: "closed", requested_reviewers: [alice] }), reviews)).toBe(false);
  expect(due(pull({ draft: true, requested_reviewers: [alice] }), reviews)).toBe(false);
  expect(due(pull({ user: alice }), reviews)).toBe(false);
});

test("the answer names the head commit the decision was made for", () => {
  expect(reviewDue({ pr: pull(), reviews: [], comments: [], reviewer: "alice" })).toEqual({
    head: HEAD, open: true, own: false, asked: false, reviewed: false, current: false, due: false,
  });
});

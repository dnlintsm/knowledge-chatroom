// Decides whether a maintainer's review of a pull request is due, for
// .github/workflows/review-request.yml.
//
//   REVIEWER=<login> node scripts/review-due.mjs pr.json reviews.json comments.json
//
// The three files are GitHub's answers for the pull request, its reviews and its review
// comments. Prints the decision, and in CI writes `due` and `head` to $GITHUB_OUTPUT.
//
// A review is due when the pull request is open, not a draft and not the reviewer's own,
// and either their review is requested now, or the last review they gave was of an
// earlier commit.
import { appendFileSync, readFileSync } from "node:fs";

const sameLogin = (user, login) => (user?.login ?? "").toLowerCase() === login;

// The reviewer's reviews that say something about the commit they were given on, oldest
// first. A verdict counts, and so does one that a later push or a person dismissed: it
// was still a review of that commit. A comment review counts when it has a summary or
// starts a thread on the diff. One that only replies in existing threads does not: a
// reply to the author is not a review of the commit it happened to be written on.
function reviewsGiven(reviews, comments, reviewer) {
  const startsThread = new Set(
    comments.filter((comment) => comment.in_reply_to_id == null).map((comment) => comment.pull_request_review_id),
  );
  return reviews.filter((review) => {
    if (!sameLogin(review.user, reviewer)) return false;
    if (review.state === "PENDING") return false;
    if (review.state !== "COMMENTED") return true;
    return (review.body ?? "") !== "" || startsThread.has(review.id);
  });
}

export function reviewDue({ pr, reviews, comments, reviewer }) {
  const me = reviewer.toLowerCase();
  const given = reviewsGiven(reviews, comments, me);
  const head = pr.head.sha;
  const open = pr.state === "open" && !pr.draft;
  const own = sameLogin(pr.user, me);
  const asked = (pr.requested_reviewers ?? []).some((user) => sameLogin(user, me));
  const reviewed = given.length > 0;
  const current = reviewed && given[given.length - 1].commit_id === head;
  return { head, open, own, asked, reviewed, current, due: open && !own && (asked || (reviewed && !current)) };
}

function main() {
  const [pr, reviews, comments] = process.argv.slice(2, 5).map((path) => JSON.parse(readFileSync(path, "utf8")));
  const reviewer = process.env.REVIEWER ?? "";
  if (!pr || !reviews || !comments || !reviewer) {
    console.error("usage: REVIEWER=<login> node scripts/review-due.mjs pr.json reviews.json comments.json");
    process.exit(2);
  }
  const decision = reviewDue({ pr, reviews, comments, reviewer });
  console.log(JSON.stringify(decision));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `due=${decision.due}\nhead=${decision.head}\n`);
}

// Not import.meta: the unit tests load this module through a CommonJS transform.
if (process.argv[1]?.endsWith("review-due.mjs")) main();

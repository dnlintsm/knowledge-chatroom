import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { expect, test } from "@playwright/test";

import {
  changeForm,
  formContent,
  formOf,
  formProblem,
  localInput,
  movesMaintenance,
  newForm,
  nextEnd,
  preview,
  roundKey,
  toShow,
  type Announcement,
  type PlatformAnnouncement,
} from "../../apps/web/src/lib/announcements";

/** The banner's choice of what to show, and the admin's form (docs/specs/workspaces.md, "Announcements"). */

const NOW = Date.parse("2027-01-04T10:00:00.000Z");
const HOUR = 3_600_000;
const iso = (hours: number) => new Date(NOW + hours * HOUR).toISOString();

const said = (id: string, more: Partial<Announcement> = {}): Announcement => ({
  id,
  round: 1,
  kind: "info",
  text: id,
  link: null,
  startsAt: null,
  endsAt: null,
  showUntil: iso(1),
  closed: false,
  ...more,
});
const upgrade: PlatformAnnouncement = {
  id: "u",
  round: 1,
  revision: 3,
  kind: "maintenance",
  text: "Down for an upgrade",
  link: null,
  // Seconds, which the form's inputs don't show.
  startsAt: "2027-01-08T10:00:25.500Z",
  endsAt: "2027-01-08T12:00:45.250Z",
  showUntil: "2027-01-08T12:00:45.250Z",
  current: true,
  endedAt: null,
  createdAt: iso(-1),
  createdBy: null,
};

test("shows the open ones in the server's order, until each one's time", () => {
  const list = [said("a"), said("b", { closed: true }), said("c", { showUntil: iso(2) })];
  const ids = (now: number, closed: string[] = []) => toShow(list, now, new Set(closed)).map((a) => a.id);
  expect(ids(NOW)).toEqual(["a", "c"]);
  expect(ids(NOW + HOUR)).toEqual(["c"]);
  expect(ids(NOW + 2 * HOUR)).toEqual([]);
  expect(nextEnd(list, NOW)).toBe(NOW + HOUR);
  expect(nextEnd(list, NOW + HOUR)).toBe(NOW + 2 * HOUR);
  expect(nextEnd(list, NOW + 2 * HOUR)).toBeNull();
});

test("one closed here stays closed until its next round", () => {
  const closed = new Set([roundKey(said("a"))]);
  expect(toShow([said("a")], NOW, closed)).toEqual([]);
  expect(toShow([said("a", { round: 2 })], NOW, closed)).toHaveLength(1);
});

test("Show until starts a week from now, follows the maintenance's end, and stays once set", () => {
  let form = newForm(NOW);
  expect(form.showUntil).toBe(localInput(NOW + 7 * 24 * HOUR));
  form = changeForm(form, { kind: "maintenance" }, NOW);
  expect(form.showUntil).toBe("");
  form = changeForm(form, { endsAt: "2027-01-08T20:00" }, NOW);
  expect(form.showUntil).toBe("2027-01-08T20:00");
  form = changeForm(form, { showUntil: "2027-01-09T08:00" }, NOW);
  form = changeForm(form, { endsAt: "2027-01-08T22:00" }, NOW);
  expect(form.showUntil).toBe("2027-01-09T08:00");
});

test("an edit of the text leaves the times exactly as they were", () => {
  const form = changeForm(formOf(upgrade), { text: "Down for an upgrade." }, NOW);
  expect(formContent(form)).toEqual({
    kind: "maintenance",
    text: "Down for an upgrade.",
    link: null,
    startsAt: upgrade.startsAt,
    endsAt: upgrade.endsAt,
    showUntil: upgrade.showUntil,
  });
  expect(movesMaintenance(form, upgrade)).toBe(false);
});

test("moving the maintenance moves Show until, and suggests showing it again", () => {
  const later = localInput("2027-01-09T12:00:00.000Z");
  const form = changeForm(formOf(upgrade), { endsAt: later }, NOW);
  expect(form.showUntil).toBe(later);
  expect(movesMaintenance(form, upgrade)).toBe(true);
  expect(movesMaintenance(newForm(NOW), null)).toBe(false);
});

test("times nobody touched stay the same moments when the clocks go back", () => {
  // 1:15 comes twice that night: at 05:15Z and at 06:15Z. A process has one time zone, set as it starts.
  const at = (from: string, to: string) => ({
    startsAt: `2030-11-03T${from}:00.000Z`,
    endsAt: `2030-11-03T${to}:00.000Z`,
    showUntil: `2030-11-03T${to}:00.000Z`,
  });
  const night = { ...upgrade, ...at("06:15", "07:15") };
  const script = `
    const { changeForm, formContent, formOf, formProblem, movesMaintenance, preview } = await import(${JSON.stringify(
      pathToFileURL(resolve(__dirname, "../../apps/web/src/lib/announcements.ts")).href,
    )});
    const [night, theirs, firstTime, across] = ${JSON.stringify([
      night,
      { ...upgrade, ...at("08:15", "09:15") },
      { ...upgrade, ...at("05:15", "07:15") },
      { ...upgrade, ...at("05:30", "06:15") },
    ])};
    const form = changeForm(formOf(night), { link: "https://example.com/notes" }, ${NOW});
    console.log(JSON.stringify({
      shows: form.startsAt,
      sends: formContent(form),
      preview: preview(form),
      moves: [night, theirs, firstTime].map((was) => movesMaintenance(form, was)),
      problem: formProblem(formOf(across), ${NOW}),
    }));`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, TZ: "America/New_York" },
    encoding: "utf8",
  });
  expect(JSON.parse(out)).toMatchObject({
    shows: "2030-11-03T01:15",
    sends: { link: "https://example.com/notes", ...at("06:15", "07:15") },
    preview: { startsAt: night.startsAt, endsAt: night.endsAt },
    // Not its own times, but someone else's later ones, and the first 1:15, though that reads the same.
    moves: [false, true, true],
    // From the first 1:30 to the second 1:15 doesn't end before it starts.
    problem: null,
  });
});

test("the form says what is missing or wrong", () => {
  const good = changeForm(newForm(NOW), { text: "Hi" }, NOW);
  expect(formProblem(good, NOW)).toBeNull();
  expect(formProblem({ ...good, text: " \n " }, NOW)).toBe("needsText");
  expect(formProblem({ ...good, text: "x".repeat(301) }, NOW)).toBe("tooLong");
  for (const link of ["http://example.com", "javascript:alert(1)", "https://", "example.com", "https://a@example.com", "https://a b.com"]) {
    expect(formProblem({ ...good, link }, NOW), link).toBe("badLink");
    expect(preview({ ...good, link }).link, link).toBeNull();
  }
  expect(formProblem({ ...good, link: " https://example.com/notes?v=1 " }, NOW)).toBeNull();
  expect(formProblem({ ...good, showUntil: "" }, NOW)).toBe("needsUntil");
  expect(formProblem({ ...good, showUntil: localInput(NOW - HOUR) }, NOW)).toBe("untilPast");
  const down = { ...good, kind: "maintenance" as const, startsAt: localInput(NOW + 2 * HOUR) };
  expect(formProblem(down, NOW)).toBe("needsTimes");
  expect(formProblem({ ...down, endsAt: down.startsAt }, NOW)).toBe("endsFirst");
  expect(preview({ ...down, endsAt: down.startsAt }).startsAt).toBeNull();
});

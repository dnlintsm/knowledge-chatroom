import { expect, test } from "@playwright/test";

import { adminsNote, personName, type PlatformAdmin } from "../../apps/web/src/lib/platform";

/** The platform page's Admins section (docs/specs/workspaces.md, "Platform admins"). */

const someone: PlatformAdmin = {
  id: "1",
  name: "Alice",
  email: "alice@example.com",
  lastSeenAt: null,
  onServer: true,
  entry: null,
  added: null,
};
const added: PlatformAdmin = { ...someone, onServer: false, added: { at: "2026-12-30T00:00:00.000Z", by: null } };

test("the Admins section says why nothing can be changed here", () => {
  expect(adminsNote({ admins: [someone, added], managesAdmins: true }, true)).toBeNull();
  expect(adminsNote({ admins: [someone, added], managesAdmins: false }, true)).toBe("readOnly");
  // The setting was emptied, or names nobody: admins added earlier stay, and can't add more.
  expect(adminsNote({ admins: [added], managesAdmins: false }, true)).toBe("nobodyNamed");
  expect(adminsNote({ admins: [someone], managesAdmins: false }, false)).toBe("noLogin");
});

test("a person is named by their name, else their email", () => {
  expect(personName(someone)).toBe("Alice");
  expect(personName({ name: null, email: "bob@example.com" })).toBe("bob@example.com");
  expect(personName({ name: "", email: null })).toBeNull();
  expect(personName(null)).toBeNull();
});

# Reports from inside the app

Anyone signed in can report a problem or send an idea with the button above Settings on the
icon rail. Reports stay in this deployment: they are stored by the API server, only its
[platform admins](workspaces.md#platform-admins) read them, and the app sends them nowhere
else. It needs server storage; without it the button isn't there.

## What a report holds

- **What the person wrote**, as a problem or an idea.
- **Up to three screenshots** they paste or pick (PNG, JPEG or WebP; 5 MB each, 10 MB in
  all). The browser draws each one anew before sending it, so what a file carries besides the
  picture, such as where a photo was taken, isn't sent.
- **Technical details**, listed in the form and left out if they clear the checkbox: the app
  version (also at the bottom of Settings), which kind of screen was open, whether it was a
  node, an experiment or the workspace's own files, the browser and the language. With them
  goes which workspace it was. Names of files, nodes and experiments are never among them.

The form says who can read it. Nothing from a chat is included. Someone may send 20 an hour.
If sending fails, what was written stays in the form, with a button to copy it.

## Reading them

Platform admins find them on `/platform/reports`, newest first, with the number of new ones
on the section's link. For each they set a status (New, Planned, Fixed, Closed), the version
it was fixed in, and a note of their own that the sender never gets. Someone made a platform
admin later reads the earlier ones too; the dialog that adds one says so.

**Copy as GitHub issue** opens a draft to edit and copy. It leaves out who sent the report,
the workspace, the note and the screenshots, but the person's own words may still name
something private, so read it before posting it anywhere public.

## How long they are kept

A report stays until a platform admin deletes it. Its screenshots are deleted
`REPORT_RETENTION_DAYS` (90 by default) after it was fixed or closed; opening it again before
then keeps them. Deleting a report deletes them too. The API server does this once an hour
(`keep_clean` in `services/api/api/reports.py`), so the bytes go within about an hour. One it
can't delete is logged and tried again the next hour.

In a bucket that keeps versions, it deletes every version of a screenshot. That needs
`s3:ListBucketVersions` and `s3:DeleteObjectVersion` besides `s3:DeleteObject`. Copies the
store makes elsewhere (replication, backups) and versions under an object lock are outside
its reach.

## For developers

- `047_reports.sql` has the tables. A signed-in user's queries reach their own reports only
  (row-level security); what platform admins read goes through the service, after
  `platform.py` has checked the role, and again inside the transaction of each change.
- A change names the `revision` it was made from, and gets 409 when someone else changed the
  report first. So does a deletion, in `If-Match`, with 412.
- A screenshot's bytes are kept under a key of their own (`reports/<id>`), not by hash like
  files, which are shared and never deleted. `report_object_cleanup` lists bytes to delete: a
  row goes in before an upload, so bytes whose report was never saved are removed too.
- Screenshots are read through the API server, which checks on every request that the reader
  is the sender or a platform admin. There are no signed links to them.
- Claude's storage tokens and pipeline keys can neither send nor read reports.
- With a `ROW_SECURITY_ROLE` of your own and no default privileges, that role needs
  `SELECT, INSERT` on `reports` and `report_attachments`.

# Reports from inside the app

Anyone signed in can report a problem or send an idea with the button above Settings on the
icon rail, with the **Report** link on a chat reply that failed, broke off or came back
empty, or on the page that shows when the app itself stops working. Reports stay in this
deployment: they are stored by the API server, only its
[platform admins](../specs/workspaces.md#platform-admins) read them, and the app sends them nowhere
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
  From a chat reply they include the ID of the run that failed, and after a crash the kind of
  error and where in the app's code it happened, without the error's message, which may quote
  something private.
- **The question and answer**, from a chat reply only, and only if the person ticks the box:
  it is off to begin with, and ticking it shows exactly what will be sent. It follows the
  rules for a shared chat: only text after the last step counts as the answer, so a reply that
  failed during a step has none. Working notes, steps and their names, tool results, thinking
  and attachments are never included. A long text is cut at 20,000 characters.

The form says who can read it. Someone may send 20 an hour. If sending fails, what was written
stays in the form, with a button to copy it.

**My reports**, in the same form, lists what the person sent, with its status and the version
it was fixed in.

## Reading them

Platform admins find them on `/platform/reports`, newest first, with the number of new ones
on the section's link. For each they set a status (New, Planned, Fixed, Closed), the version
it was fixed in, and a note of their own that the sender never gets. Someone made a platform
admin later reads the earlier ones too; the dialog that adds one says so.

**Copy as GitHub issue** opens a draft to edit and copy. It leaves out who sent the report,
the workspace, the run ID, the note, the screenshots and any chat text, but the person's own words may still name
something private, so read it before posting it anywhere public.

### Finding a failed reply in the logs

A report about a chat reply names its run. Search the logs for that ID:

- the web server's line for the run, `[chat] run {"run":"<id>",...}`, says how it ended and
  the error's code ([Chat history](../architecture/chat.md#chat-history));
- the chat agent starts each line it logs during a run with `[run <id>]`, up to
  `the run ended with an error`.

The ID gives no way to open the chat. An agent of your own behind `AGENT_URL` gets it as
`runId`, and can log it too.

## How long they are kept

A report stays until a platform admin deletes it. Its screenshots and chat text are deleted
`REPORT_RETENTION_DAYS` (90 by default) after it was fixed or closed; opening it again before
then keeps them. Deleting a report deletes them too. The API server does this once an hour
(`keep_clean` in `services/api/api/reports.py`), so they go within about an hour. A screenshot it
can't delete is logged and tried again the next hour.

In a bucket that keeps versions, it deletes every version of a screenshot. That needs
`s3:ListBucketVersions` and `s3:DeleteObjectVersion` besides `s3:DeleteObject`. Copies the
store makes elsewhere (replication, backups) and versions under an object lock are outside
its reach.

## For developers

- `047_reports.sql` and `048_report_chats.sql` have the tables. A signed-in user's queries reach their own reports only
  (row-level security); what platform admins read goes through the service, after
  `platform.py` has checked the role, and again inside the transaction of each change.
- A change names the `revision` it was made from, and gets 409 when someone else changed the
  report first. So does a deletion, in `If-Match`, with 412.
- A screenshot's bytes are kept under a key of their own (`reports/<id>`), not by hash like
  files, which are shared and never deleted. `report_object_cleanup` lists bytes to delete: a
  row goes in before an upload, so bytes whose report was never saved are removed too.
- The question and answer are taken as the browser sends them (`turnChat` in
  `apps/web/src/lib/reports.ts`), so they are what the person saw. The server never reads the
  chat for a report.
- Screenshots are read through the API server, which checks on every request that the reader
  is the sender or a platform admin. There are no signed links to them.
- Claude's storage tokens and pipeline keys can neither send nor read reports.
- With a `ROW_SECURITY_ROLE` of your own and no default privileges, that role needs
  `SELECT, INSERT` on `reports` and `report_attachments`.

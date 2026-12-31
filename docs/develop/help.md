# The help pages

The user manual is part of the app, at `/help`. It is for people who use a workspace, not for
whoever runs the server. It ships with the web app, so it always describes the version that is
running.

- **Ways in:** the Help button on the icon rail, the page for someone who isn't in a workspace
  yet, and the page that shows when a sign-in can't start or finish.
- **No sign-in.** The pages open for anyone who can reach the app, and ask for nothing from a
  workspace, the API server or the login provider. They must stay that way: someone who can't
  sign in needs them most. So never put anything about a deployment or its people in one.
  They show only the assistant's name (`ASSISTANT_NAME`) and follow the default language.

## Languages

The pages are in English and Traditional Chinese (`HELP_LANGUAGES` in
[`pages.ts`](../../apps/web/src/help/pages.ts)). They open in the interface's language. An
interface language without a manual gets the English one, with a note that says so.

The switch on the page changes the manual only. It puts `?lang=` in the address, which goes
along from page to page, and leaves the interface's language cookie alone. It also keeps the
section being read.

Button names are always in the interface's language, as they are on the reader's screen.

## Write or change a page

The text is Markdown in `apps/web/src/help/<language>/<page>.md`, read when the app is built.
Four things are special:

| Write | For |
| --- | --- |
| `{ui:files.newFile}` | A button's name, by its key in the [message catalog](../../apps/web/src/i18n/en.json). It shows in bold. Never type a button's name yourself: a renamed button would leave the page wrong. |
| `{assistant}` | The assistant's name. |
| `## My heading {#my-section}` | A section's id. Every `##` needs one, the same in every language. Links from outside use it, so keep it when you reword the heading. |
| `[text](troubleshooting.md#report)` | A link to another help page. |

The first paragraph is also the page's summary in the list of pages.

- Write for someone who has never seen the app: what they want to do, then the steps.
- Say "if your server has it turned on" for a feature that a setting can turn off.
- Change every language in the same pull request. `tests/unit/help.spec.tsx` checks that they
  have the same pages, sections, links and button names, and that all of those exist.

To add a page, add its id to `HELP_PAGES`, a file for each language, and both to
[`content.ts`](../../apps/web/src/help/content.ts).

To write the manual in another interface language, add it to `HELP_LANGUAGES` and
`content.ts` with every page translated.

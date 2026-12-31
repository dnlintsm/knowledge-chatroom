# When something goes wrong

Find what you see on your screen, and what to do about it.

## I can't sign in {#cant-sign-in}

You sign in with your organization's own sign-in page. This app doesn't keep your password.

- **"{ui:entry.loginUnavailable}"** The sign-in page can't be reached. Wait a few minutes and try again. If it goes on, tell the people who run this app.
- **"{ui:entry.expired}"** Start again from the app's own address, in the same browser, and finish without a long pause. An old bookmark of the sign-in page doesn't work.
- **"{ui:entry.failed}"** Try again. If it fails every time, tell the people who run this app what the page says and when it happened.
- **The sign-in page doesn't accept your password.** Ask whoever looks after accounts in your organization. Nobody can reset it from inside this app.

## I'm not in a workspace yet {#no-workspace}

Signing in doesn't put you in a workspace. Ask an Owner or Admin of the workspace to add you, and tell them the email address you sign in with. Then reload the page.

If the page offers to create a workspace, you can also start one of your own.

## I was sent back to sign in {#expired-session}

A sign-in lasts a week at most, and it can end sooner. Sign in again, and you return to the page you were on.

Check the last thing you typed in a file. It may not have been saved.

## I can't see a file or a place {#missing-files}

- **You may be in another place.** Click the box above the file list to see the knowledge tree and the experiments.
- **It may not be shared with you.** The app doesn't tell you that something exists when you can't open it. Ask the person who told you about it, or an Owner or Admin of the workspace.
- **It may be hidden.** If the file list says that files are hidden, choose {ui:files.showAll}.
- **You may be in another workspace.** The workspace's name is at the top of the screen. Click it to switch.

## A link says I can't open it {#cant-open-link}

It was deleted, or it isn't shared with you. The page looks the same for both. Ask the person who sent the link to share it with you, then open the link again.

## I can't edit a file {#read-only}

A label above the file starts with "{ui:files.readOnly}" and says why. Point at it to read more.

- **You have view access here.** Ask for edit access, or work on your own copy: start an experiment, change the files there, and propose the changes.
- **It is someone else's experiment.** Rerun it as your own to get a copy you can change.
- **It is archived.** The person who looks after it can restore it.

## My changes aren't saved {#not-saved}

The top of the screen says {ui:files.notSaved} in red. Point at it to see why.

1. Keep the page open and stay where you are. Closing it or going to another place can lose your changes.
2. Copy the text you typed somewhere safe.
3. If you are asked which version to keep, choose one. [About two people editing a file](work-on-files.md#same-file).
4. Otherwise wait a moment and change the file again, which tries to save it again.

If it says {ui:files.thisBrowser}, there is no shared storage. Your files are kept only in this browser and nobody else can see them. That is not always so for chats: see [who can see your chats](work-on-files.md#earlier-chats).

## {assistant} didn't answer {#no-answer}

- **"{ui:chat.replyFailed}"** or **"{ui:chat.replyEmpty}"** Send your message again. If it fails again, start a new chat.
- **"{ui:chat.replyInterrupted}"** Ask {assistant} to go on from where it stopped. Check any file it was changing.
- **It says that something needs you to sign in again.** Choose {ui:chat.signInAgain}, then send your message again.

{ui:reports.reply} beside the message tells the people who run this app about it.

## I deleted an experiment or a run {#deleted-experiment}

**An experiment:** at the end of the experiment list, open {ui:files.recentlyDeleted} and choose {ui:files.restoreAction}. The link is there only when there is something you can restore.

**One run of an experiment:** you need to be able to edit the experiment.

1. Open the experiment and find {ui:experiments.runs}.
2. Below the runs, open {ui:files.recentlyDeleted}. The number beside it is how many runs you can restore.
3. Choose {ui:experiments.restore} beside the run.

A deleted file has no such list, so check the name before you confirm.

## The page stopped working {#page-stopped}

Choose {ui:reports.reload}. Files that were saved are still there. What you typed in the last moments may be lost.

## Report a problem {#report}

1. Choose {ui:reports.title}, above {ui:settings.title} at the left edge.
2. Say what you did, what you expected and what happened.
3. Add a screenshot if it helps. Check that it shows nothing private.
4. Choose {ui:reports.send}.

You can send an idea the same way. {ui:reports.mine}, in the same window, shows what happened to your reports.

If the button isn't there, this server doesn't take reports. Tell the person who gave you the address of this app.

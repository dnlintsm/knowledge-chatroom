# Work on files with {assistant}

Add files, ask about them, let {assistant} change them, and come back to an earlier chat.

## Add a file {#add-a-file}

- **From your computer:** drag it onto the file list, or choose {ui:files.uploadFiles} above the list. It goes into the `uploads` folder. A file can be up to 50 MB, unless your server sets another limit.
- **A new one:** choose {ui:files.newFile} and type a name, such as `notes/today.md`. Folders in the name are created for you.

If these buttons are missing, you can read the files here but not change them. See [I can't edit a file](troubleshooting.md#read-only).

What you type in a file is saved by itself, shortly after you stop typing. {ui:files.saved} at the top of the screen doesn't confirm your latest change: it is also there while that change is still on its way. So don't close the tab right after typing. If a change matters, keep a copy of it until you have reloaded the page and seen it in the file. [If it says that changes aren't saved](troubleshooting.md#not-saved).

## Ask about a file or a few lines {#ask-about-a-file}

1. Open the file.
2. To ask about one part, select that text. The chat shows how many characters are selected.
3. Type your question and send it.

{assistant} can also find and read other files, but only ones that you can open yourself.

To show {assistant} something without adding it to the files here, choose {ui:chat.chatInputToolbarAddButtonLabel} in the "+" menu beside the message box.

## Let {assistant} change a file {#let-it-edit}

Say what you want, for example "Add a summary at the top of this file". What happens next depends on where the file is:

- **In the workspace's own files or in your experiment,** {assistant} changes the file directly.
- **In a node of the knowledge tree,** it proposes the change, and the file stays as it was. Someone who can edit the node reviews it under {ui:files.proposedChanges} and chooses {ui:review.accept} or {ui:review.reject}.
- **In a skill or plugin,** it also proposes the change.

{assistant} can't accept a change, share something or delete a file. Those are for people to do.

## Answer its questions {#answer-questions}

When a choice is yours, {assistant} shows a card with questions. Pick an answer or write your own, then choose {ui:chat.sendAnswers}. Choose {ui:chat.skip} if you would rather not answer.

## Stop a reply {#stop}

Choose {ui:chat.stop}, where the send button was. What {assistant} already wrote stays in the chat. Changes it already made to files stay too, so check them.

## Go back to an earlier chat {#earlier-chats}

- Choose {ui:chat.history} at the top of the chat and click a chat to open it.
- Choose {ui:chat.newChat} to start on something else. A new subject goes better in a new chat.
- In the list you can rename, archive or delete a chat. A deleted chat can't be brought back.

If everyone signs in with their own account, only you can see your chats, unless you share a copy of one.

**If you use the app without signing in, as on a demo, your chats are not private.** Everyone who uses it counts as the same person, so they can all open, change and delete the same chats. Don't write anything there that they shouldn't see. To check, open {ui:settings.title}: {ui:settings.account} says so when login is off.

## When two people edit the same file {#same-file}

If someone else saved the file while you were typing, you are asked which version to keep. Choose {ui:files.compare} to see the difference, then {ui:files.keepMine} or {ui:files.useTheirs}. Your text isn't saved until you choose, so do that before you go anywhere else.

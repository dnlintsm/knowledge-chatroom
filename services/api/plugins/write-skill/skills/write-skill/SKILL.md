---
name: write-skill
description: Turn a workflow from this conversation, or one the user describes, into a reusable workspace skill (skills/<name>/SKILL.md). Use when the user asks to save, capture or automate how something was done.
argument-hint: "[what the skill should do]"
disable-model-invocation: true
---

# Write a skill

A skill is a folder `skills/<name>/` with a `SKILL.md` that teaches you a
repeatable workflow (SOP). Only its front matter is always in your context, so
`description` decides when it is used.

1. Work out the workflow: from `openSkill` if the user already has a skill
   draft open beside the chat, from the user's words after the command, or from
   what worked earlier in this conversation. Ask one short, plain-language
   question only if the goal is unclear.
2. Pick a short kebab-case name (lowercase letters, digits, dashes), or keep
   the `openSkill`'s name when revising an existing draft.
3. Write `skills/<name>/SKILL.md` (at the workspace root, without `node` or
   `experiment`) with the workspace file tools, structured clearly as an SOP:

   ```markdown
   ---
   name: <name>
   description: <plain-language trigger: when to use this SOP and what it produces>
   argument-hint: "[required files, lot id, or parameters]"
   ---

   # <Title>

   ## Steps

   1. <clear, numbered actions>

   ## Criteria & Specs

   - <thresholds, limits, or decision rules>

   ## Output Format

   - <expected report structure, table columns, or units>

   ## Watch-outs

   - <common edge cases or failure modes>
   ```

   Use headings in the user's language when they write in another language.
   Keep it instructions only unless the user explicitly asks for a helper
   script or reference template under `reference/` or `scripts/`.
4. Writing it proposes the skill and opens it in the Skill Studio tab beside
   the chat. Tell the user in one line that they can inspect or edit each SOP
   section there, click **Try draft** to test it in this chat, or have an
   editor approve it for the workspace.

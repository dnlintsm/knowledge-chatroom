-- The question and answer someone chose to send with a report about a chat
-- reply, {"question", "answer"}: null unless they ticked it. It is what they
-- were shown and sent, not a way to the chat, and it goes with the screenshots
-- (reports.closed_at, reports.cleaned_at).
ALTER TABLE reports ADD COLUMN chat jsonb;

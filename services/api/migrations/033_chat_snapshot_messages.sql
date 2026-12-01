-- A message may occur in every later AG-UI snapshot in its chat. Keep each
-- distinct value once, and keep the order and membership of every snapshot.
CREATE TABLE chat_snapshot_messages (
  chat_id text NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  digest  text NOT NULL,
  message jsonb NOT NULL,
  PRIMARY KEY (chat_id, digest)
);

ALTER TABLE chat_snapshot_messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY chat_snapshot_messages_own ON chat_snapshot_messages
  USING (EXISTS (SELECT 1 FROM chats c WHERE c.id = chat_id))
  WITH CHECK (EXISTS (SELECT 1 FROM chats c WHERE c.id = chat_id));

-- Objects keyed by the event's index. Older rows keep complete events here.
ALTER TABLE chat_runs ADD COLUMN snapshot_refs jsonb;

-- Old chats can use their saved messages until their next run saves these IDs.
ALTER TABLE chats ADD COLUMN message_ids text[];

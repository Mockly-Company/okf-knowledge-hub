-- The Worker validates emoji against its catalog before writing a reaction.
CREATE TABLE chat_reactions_new (
  message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  PRIMARY KEY (message_id, emoji, user_id)
);

INSERT INTO chat_reactions_new (message_id, emoji, user_id)
SELECT message_id, emoji, user_id FROM chat_reactions;

DROP TRIGGER clear_chat_reactions_on_message_delete;
DROP TABLE chat_reactions;
ALTER TABLE chat_reactions_new RENAME TO chat_reactions;

CREATE TRIGGER clear_chat_reactions_on_message_delete
AFTER UPDATE OF deleted_at ON chat_messages
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
BEGIN
  DELETE FROM chat_reactions WHERE message_id = NEW.id;
END;

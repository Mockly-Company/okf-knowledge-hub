CREATE TABLE chat_reactions (
  message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL CHECK (emoji IN ('👍', '🙌', '❤️', '😊', '👀', '🎉', '✅')),
  user_id INTEGER NOT NULL,
  PRIMARY KEY (message_id, emoji, user_id)
);

CREATE TRIGGER clear_chat_reactions_on_message_delete
AFTER UPDATE OF deleted_at ON chat_messages
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
BEGIN
  DELETE FROM chat_reactions WHERE message_id = NEW.id;
END;

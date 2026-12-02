CREATE TABLE chat_file_links (
  installation_id INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  attachment_id TEXT NOT NULL,
  message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  PRIMARY KEY (installation_id, workspace_id, attachment_id)
);

CREATE INDEX idx_chat_file_links_message ON chat_file_links (message_id);

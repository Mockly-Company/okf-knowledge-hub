-- OkHub Cloudflare Realtime Hub initial schema

CREATE TABLE IF NOT EXISTS workspace_registry (
  workspace_id TEXT PRIMARY KEY,
  installation_id INTEGER NOT NULL,
  base_repository_id TEXT NOT NULL,
  base_repository_full_name TEXT NOT NULL,
  name TEXT NOT NULL,
  docs_repository_full_name TEXT,
  project_title TEXT,
  updated_by_login TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workspace_registry_installation
  ON workspace_registry (installation_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS pr_notifications (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL UNIQUE,
  installation_id INTEGER NOT NULL,
  repository_id TEXT NOT NULL,
  repository_full_name TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  action TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  author_login TEXT NOT NULL,
  author_avatar_url TEXT NOT NULL,
  is_draft INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pr_notifications_installation_created
  ON pr_notifications (installation_id, created_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  installation_id INTEGER NOT NULL,
  author_id INTEGER NOT NULL,
  author_login TEXT NOT NULL,
  author_avatar_url TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_workspace_created
  ON chat_messages (workspace_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS chat_read_cursors (
  workspace_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  last_read_message_id TEXT NOT NULL,
  last_read_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);

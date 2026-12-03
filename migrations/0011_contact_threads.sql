-- Migration 0011 : Messagerie support bidirectionnelle Admin <-> Utilisateur (fils de discussion + réponses persistées).

CREATE TABLE IF NOT EXISTS contact_threads (
  id TEXT PRIMARY KEY,
  public_token TEXT NOT NULL UNIQUE,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  sender_name TEXT NOT NULL,
  sender_email TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'question',
  subject TEXT NOT NULL,
  page_url TEXT NOT NULL DEFAULT '/',
  status TEXT NOT NULL DEFAULT 'open',
  unread_by_admin INTEGER NOT NULL DEFAULT 1,
  unread_by_user INTEGER NOT NULL DEFAULT 0,
  last_message_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_contact_threads_status_last
  ON contact_threads(status, last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_contact_threads_user_last
  ON contact_threads(user_id, last_message_at DESC);

CREATE TABLE IF NOT EXISTS contact_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES contact_threads(id) ON DELETE CASCADE,
  author_role TEXT NOT NULL,
  author_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  email_provider_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_contact_messages_thread_created
  ON contact_messages(thread_id, created_at ASC);

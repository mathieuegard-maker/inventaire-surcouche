-- Migration 0006 : Durcissement sécurité Vague 1 (v2.12.0)
-- 1. Compteur d'échecs sur password_reset_tokens (invalidation définitive après 5 tentatives)
-- 2. Table security_events pour alertes Push immédiates et digest quotidien par e-mail

ALTER TABLE password_reset_tokens ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS security_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium')),
  client_ip TEXT NOT NULL,
  user_id TEXT NULL,
  route TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  push_sent INTEGER NOT NULL DEFAULT 0,
  digested_at TEXT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_undigested ON security_events (digested_at, created_at);

-- migrations/0015_collective_intelligence.sql
-- Intelligence collective (Couche 1.5) & hiérarchie à 4 couches :
-- Couche 3 (Foyer privé) > Couche 2 (Admin locked_fields_json) > Couche 1.5 (Collectif collective_locked_fields_json) > Couche 1 (Robots).

ALTER TABLE books ADD COLUMN collective_locked_fields_json TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS collective_proposals (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK (target_type IN ('book', 'series')),
  target_id TEXT NOT NULL,
  field_key TEXT NOT NULL,
  proposed_value_json TEXT NOT NULL,
  proposed_value_hash TEXT NOT NULL,
  current_value_json TEXT,
  votes_for INTEGER NOT NULL DEFAULT 0,
  votes_against_explicit INTEGER NOT NULL DEFAULT 0,
  votes_against_implicit INTEGER NOT NULL DEFAULT 0,
  active_libraries_count INTEGER NOT NULL DEFAULT 0,
  ratio REAL NOT NULL DEFAULT 0,
  wilson_lower_bound REAL NOT NULL DEFAULT 0,
  mode TEXT NOT NULL CHECK (mode IN ('auto', 'admin_review')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'auto_applied', 'admin_approved', 'admin_rejected')),
  rejected_votes_for INTEGER,
  digested_at TEXT,
  decided_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  decided_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (target_type, target_id, field_key, proposed_value_hash)
);

CREATE INDEX IF NOT EXISTS idx_collective_proposals_status
  ON collective_proposals(status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_collective_proposals_target
  ON collective_proposals(target_type, target_id);

CREATE TABLE IF NOT EXISTS collective_signals (
  id TEXT PRIMARY KEY,
  library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('book', 'series')),
  target_id TEXT NOT NULL,
  action_type TEXT NOT NULL CHECK (action_type IN ('merge_books', 'merge_series')),
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (library_id, target_type, target_id, action_type)
);

CREATE INDEX IF NOT EXISTS idx_collective_signals_target
  ON collective_signals(target_type, target_id, action_type);

-- migrations/0017_household_activity.sql
-- Journal d'activité du foyer (visible par les membres du foyer dans Mon Profil).
-- Exclut strictement les états de lecture personnels (user_reading_states) et
-- les réservations cadeaux anti-spoiler (wishlist_reservations).

CREATE TABLE IF NOT EXISTS library_activity_events (
  id TEXT PRIMARY KEY,
  library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_username TEXT NOT NULL,
  action_type TEXT NOT NULL,
  category TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  target_label TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_library_activity_lib_created
  ON library_activity_events(library_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_library_activity_lib_actor
  ON library_activity_events(library_id, actor_user_id, created_at DESC);

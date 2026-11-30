-- Migration 0008 : Rattrapage nocturne (60 jours, 0 Google Books) des fiches créées manuellement
-- Permet au CRON nocturne d'enregistrer des correspondances trouvées sur les catalogues gratuits
-- (BnF, SUDOC, Inventaire.io, Open Library) afin que l'utilisateur arbitre et fusionne en modale DRY.

CREATE TABLE IF NOT EXISTS manual_book_matches (
  library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  manual_book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'watching' CHECK (status IN ('watching', 'pending', 'accepted', 'muted')),
  candidate_isbn13 TEXT,
  candidate_snapshot_json TEXT,
  rejected_isbns_json TEXT NOT NULL DEFAULT '[]',
  last_checked_at TEXT,
  check_attempts INTEGER NOT NULL DEFAULT 0,
  found_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (library_id, manual_book_id)
);

CREATE INDEX IF NOT EXISTS idx_manual_book_matches_library_status
  ON manual_book_matches(library_id, status);

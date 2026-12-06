-- migrations/0018_series_private_library.sql
-- Isolation par foyer des séries personnalisées créées manuellement par des utilisateurs non-admin
-- (pendant exact de `books.private_library_id` introduit en 0007).
-- `private_library_id IS NULL` = série du Catalogue Central partagé.

ALTER TABLE series ADD COLUMN private_library_id TEXT REFERENCES libraries(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_series_private_library
  ON series(private_library_id)
  WHERE private_library_id IS NOT NULL;

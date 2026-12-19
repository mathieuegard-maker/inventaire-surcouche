-- migrations/0019_shelves.sql
-- Système d'étagères hiérarchiques Foyer (1 à 3 niveaux configurables, défaut Pièce / Bibliothèque / Étagère).
-- Strictement privé au foyer (jamais exposé aux amis ni aux vitrines /shared/:token).

ALTER TABLE libraries ADD COLUMN shelf_level_labels_json TEXT NOT NULL DEFAULT '["Pièce","Bibliothèque","Étagère"]';

CREATE TABLE shelves (
  id TEXT PRIMARY KEY,
  library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES shelves(id) ON DELETE CASCADE,
  level INTEGER NOT NULL CHECK (level BETWEEN 1 AND 3),
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_shelves_library_parent ON shelves(library_id, parent_id, sort_order);
CREATE UNIQUE INDEX idx_shelves_unique_name ON shelves(library_id, COALESCE(parent_id, ''), lower(name));

ALTER TABLE library_books ADD COLUMN shelf_id TEXT REFERENCES shelves(id) ON DELETE SET NULL;
ALTER TABLE library_books ADD COLUMN shelf_updated_at TEXT;

CREATE INDEX idx_library_books_shelf ON library_books(library_id, shelf_id);

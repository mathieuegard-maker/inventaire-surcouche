-- Migration 0007 : Isolation des livres créés manuellement par foyer (SEC-09)
-- Un livre créé manuellement par un utilisateur non-admin porte `private_library_id` afin de ne jamais
-- polluer le Catalogue Central partagé (recherches locales, séries et pages auteur des autres foyers).
-- `private_library_id IS NULL` = livre du Catalogue Central commun (tous les livres bibliographiques + admin).

ALTER TABLE books ADD COLUMN private_library_id TEXT REFERENCES libraries(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_books_private_library ON books(private_library_id);

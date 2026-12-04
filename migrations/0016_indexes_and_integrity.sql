-- migrations/0016_indexes_and_integrity.sql
-- Indexation des chemins chauds & clés étrangères (audit KISS/SOLID/DRY v1.10.0) :
-- Accélère la déduplication de couvertures (sha256), la purge nocturne des orphelins,
-- les sous-requêtes d'administration et les cascades ON DELETE avec foreign_keys = ON.

CREATE UNIQUE INDEX IF NOT EXISTS idx_covers_sha256
  ON covers(sha256)
  WHERE sha256 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_library_books_book_id
  ON library_books(book_id);

CREATE INDEX IF NOT EXISTS idx_books_cover_key
  ON books(cover_key)
  WHERE cover_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_book_editions_cover_key
  ON book_editions(cover_key)
  WHERE cover_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_user_push_subs_user
  ON user_push_subscriptions(user_id);

CREATE INDEX IF NOT EXISTS idx_loans_book_id
  ON loans(book_id);

CREATE INDEX IF NOT EXISTS idx_reading_states_book_id
  ON user_reading_states(book_id);

CREATE INDEX IF NOT EXISTS idx_wishlist_res_book_id
  ON wishlist_reservations(book_id);

CREATE INDEX IF NOT EXISTS idx_wishlist_res_user_id
  ON wishlist_reservations(reserved_by_user_id);

CREATE INDEX IF NOT EXISTS idx_release_alerts_book_id
  ON series_release_alerts(book_id);

CREATE INDEX IF NOT EXISTS idx_release_alerts_series_id
  ON series_release_alerts(series_id);

CREATE INDEX IF NOT EXISTS idx_manual_matches_manual_book
  ON manual_book_matches(manual_book_id);

CREATE INDEX IF NOT EXISTS idx_friend_conn_target_lib
  ON friend_connections(target_library_id);

CREATE INDEX IF NOT EXISTS idx_bg_jobs_library_id
  ON background_jobs(library_id);

CREATE INDEX IF NOT EXISTS idx_libraries_owner_user
  ON libraries(owner_user_id);

CREATE INDEX IF NOT EXISTS idx_pwd_reset_user
  ON password_reset_tokens(user_id);

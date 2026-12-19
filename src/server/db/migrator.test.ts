// src/server/db/migrator.test.ts
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteDatabaseAdapter } from './sqlite.adapter';
import { applySqlMigrations } from './migrator';

const EXPECTED_TABLES = [
  'covers',
  'franchises',
  'series',
  'books',
  'book_editions',
  'users',
  'sessions',
  'password_reset_tokens',
  'user_reading_states',
  'user_default_genres',
  'app_default_genres',
  'user_notification_prefs',
  'user_push_subscriptions',
  'user_ai_usage',
  'ai_global_monthly_usage',
  'libraries',
  'library_members',
  'library_books',
  'loans',
  'borrower_contacts',
  'series_release_alerts',
  'wishlist_reservations',
  'friend_connections',
  'background_jobs',
  'external_cache',
  'cron_runs',
  'pipeline_logs',
  'security_events',
  'manual_book_matches',
  'contact_threads',
  'contact_messages',
  'collective_proposals',
  'collective_signals',
  'library_activity_events',
  'shelves',
  'schema_migrations'
];

describe('SQLite V2 Migrator & Schema Integrity', () => {
  const migrationsDir = path.resolve(process.cwd(), 'migrations');

  it('applique les migrations de 0001 à N sur SQLite :memory:, crée toutes les tables métier et reste idempotent', () => {
    const db = new SqliteDatabaseAdapter(':memory:');
    try {
      const firstRun = applySqlMigrations(db, migrationsDir);
      expect(firstRun.applied).toContain('0001_v2_initial.sql');
      expect(firstRun.applied).toContain('0002_ui_v2_6.sql');
      expect(firstRun.applied).toContain('0003_v2_6_1_ux.sql');
      expect(firstRun.applied).toContain('0004_v2_7_0_features.sql');
      expect(firstRun.applied).toContain('0005_colorists.sql');
      expect(firstRun.applied).toContain('0006_security_hardening.sql');
      expect(firstRun.applied).toContain('0007_private_manual_books.sql');
      expect(firstRun.applied).toContain('0008_manual_book_matches.sql');
      expect(firstRun.applied).toContain('0009_daily_ai_quota.sql');
      expect(firstRun.applied).toContain('0010_global_ai_budget.sql');
      expect(firstRun.applied).toContain('0011_contact_threads.sql');
      expect(firstRun.applied).toContain('0012_merge_contact_threads.sql');
      expect(firstRun.applied).toContain('0013_dedupe_main_category_subgenres.sql');
      expect(firstRun.applied).toContain('0014_user_tutorial_seen.sql');
      expect(firstRun.applied).toContain('0015_collective_intelligence.sql');
      expect(firstRun.applied).toContain('0016_indexes_and_integrity.sql');
      expect(firstRun.applied).toContain('0017_household_activity.sql');
      expect(firstRun.applied).toContain('0018_series_private_library.sql');
      expect(firstRun.skipped).toBe(0);

      const indexes = db
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'")
        .map((r) => r.name);
      expect(indexes).toContain('idx_covers_sha256');
      expect(indexes).toContain('idx_library_books_book_id');
      expect(indexes).toContain('idx_books_cover_key');
      expect(indexes).toContain('idx_book_editions_cover_key');
      expect(indexes).toContain('idx_library_activity_lib_created');
      expect(indexes).toContain('idx_library_activity_lib_actor');
      expect(indexes).toContain('idx_series_private_library');

      // Vérifie les colonnes ajoutées par les migrations 0002 à 0011
      const contactThreadCols = db.all<{ name: string }>('PRAGMA table_info(contact_threads)').map((c) => c.name);
      expect(contactThreadCols).toContain('public_token');
      expect(contactThreadCols).toContain('unread_by_admin');
      expect(contactThreadCols).toContain('unread_by_user');
      const globalAiCols = db.all<{ name: string }>('PRAGMA table_info(ai_global_monthly_usage)').map((c) => c.name);
      expect(globalAiCols).toContain('ai_calls_used');
      expect(globalAiCols).toContain('search_queries_used');
      const aiUsageCols = db.all<{ name: string }>('PRAGMA table_info(user_ai_usage)').map((c) => c.name);
      expect(aiUsageCols).toContain('day_key');
      expect(aiUsageCols).toContain('day_used');
      const genreCols = db.all<{ name: string }>('PRAGMA table_info(user_default_genres)').map((c) => c.name);
      expect(genreCols).toContain('sort_order');
      const userCols = db.all<{ name: string }>('PRAGMA table_info(users)').map((c) => c.name);
      expect(userCols).toContain('banned_at');
      expect(userCols).toContain('tutorial_seen');
      const jobCols = db.all<{ name: string }>('PRAGMA table_info(background_jobs)').map((c) => c.name);
      expect(jobCols).toContain('archived_at');
      const friendCols = db.all<{ name: string }>('PRAGMA table_info(friend_connections)').map((c) => c.name);
      expect(friendCols).toContain('deleted_at');
      const libraryCols = db.all<{ name: string }>('PRAGMA table_info(libraries)').map((c) => c.name);
      expect(libraryCols).toContain('detach_policy');
      const bookCols = db.all<{ name: string }>('PRAGMA table_info(books)').map((c) => c.name);
      expect(bookCols).toContain('colorists_json');
      expect(bookCols).toContain('private_library_id');
      expect(bookCols).toContain('collective_locked_fields_json');
      const seriesCols = db.all<{ name: string }>('PRAGMA table_info(series)').map((c) => c.name);
      expect(seriesCols).toContain('private_library_id');
      const resetCols = db.all<{ name: string }>('PRAGMA table_info(password_reset_tokens)').map((c) => c.name);
      expect(resetCols).toContain('failed_attempts');
      const seededDefaultGenres = db
        .all<{ genre_label: string }>('SELECT genre_label FROM app_default_genres')
        .map((r) => r.genre_label);
      expect(seededDefaultGenres.length).toBeGreaterThanOrEqual(14);
      expect(seededDefaultGenres).toContain('Jeunesse');
      expect(seededDefaultGenres).not.toContain('BD');
      expect(seededDefaultGenres).not.toContain('Roman');
      expect(seededDefaultGenres).not.toContain('Pratique');

      const secondRun = applySqlMigrations(db, migrationsDir);
      expect(secondRun.applied).toEqual([]);
      expect(secondRun.skipped).toBe(firstRun.applied.length);

      const rows = db.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
      );
      const tableNames = rows.map((r) => r.name);
      for (const expected of EXPECTED_TABLES) {
        expect(tableNames).toContain(expected);
      }
      expect(tableNames.length).toBe(EXPECTED_TABLES.length);
    } finally {
      db.close();
    }
  });

  it('applique les contraintes FK ON DELETE CASCADE et les contraintes UNIQUE', () => {
    const db = new SqliteDatabaseAdapter(':memory:');
    try {
      applySqlMigrations(db, migrationsDir);
      const now = new Date().toISOString();

      db.run(
        `INSERT INTO books (id, work_canonical_id, title, normalized_title, created_at, updated_at)
         VALUES ('bk_1', 'work:1', 'Les Cigares du Pharaon', 'les cigares du pharaon', ?, ?)`,
        [now, now]
      );
      db.run(
        `INSERT INTO book_editions (isbn13, book_id, source, created_at)
         VALUES ('9782203001039', 'bk_1', 'bnf', ?)`,
        [now]
      );

      // Suppression du livre -> cascade sur book_editions
      db.run('DELETE FROM books WHERE id = ?', ['bk_1']);
      const editionAfter = db.get('SELECT isbn13 FROM book_editions WHERE isbn13 = ?', ['9782203001039']);
      expect(editionAfter).toBeNull();

      // Contrainte UNIQUE sur users.email
      db.run(
        `INSERT INTO users (id, username, email, password_hash, gdpr_accepted_at, created_at, updated_at)
         VALUES ('u1', 'mathieu', 'a@b.fr', 'hash', ?, ?, ?)`,
        [now, now, now]
      );
      expect(() =>
        db.run(
          `INSERT INTO users (id, username, email, password_hash, gdpr_accepted_at, created_at, updated_at)
           VALUES ('u2', 'autre', 'a@b.fr', 'hash', ?, ?, ?)`,
          [now, now, now]
        )
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('fusionne les fils contact_threads doublons d’un même utilisateur lors de la migration 0012 en gardant le jeton le plus récent', () => {
    const db = new SqliteDatabaseAdapter(':memory:');
    try {
      applySqlMigrations(db, migrationsDir);
      // Simule un état pré-0012 (supprime la marque de 0012 et insère 2 fils doublons pour le même user)
      db.run("DELETE FROM schema_migrations WHERE filename = '0012_merge_contact_threads.sql'");
      const t1 = '2026-12-03T12:22:00.000Z';
      const t2 = '2026-12-03T12:29:00.000Z';
      db.run(
        `INSERT INTO users (id, username, email, password_hash, gdpr_accepted_at, created_at, updated_at)
         VALUES ('u_dup', 'test', 'test@exemple.fr', 'hash', ?, ?, ?)`,
        [t1, t1, t1]
      );
      db.run(
        `INSERT INTO contact_threads (id, public_token, user_id, sender_name, sender_email, category, subject, page_url, status, unread_by_admin, unread_by_user, last_message_at, created_at, updated_at)
         VALUES ('cth_old', 'tok_old_111111111111111111111111', 'u_dup', 'test', 'test@exemple.fr', 'question', 'Premier', '/profile', 'open', 1, 0, ?, ?, ?)`,
        [t1, t1, t1]
      );
      db.run(
        `INSERT INTO contact_threads (id, public_token, user_id, sender_name, sender_email, category, subject, page_url, status, unread_by_admin, unread_by_user, last_message_at, created_at, updated_at)
         VALUES ('cth_new', 'tok_new_222222222222222222222222', 'u_dup', 'test', 'test@exemple.fr', 'bug', 'Second', '/profile', 'replied', 0, 1, ?, ?, ?)`,
        [t2, t2, t2]
      );
      db.run(
        `INSERT INTO contact_messages (id, thread_id, author_role, author_user_id, author_name, body, created_at)
         VALUES ('m1', 'cth_old', 'user', 'u_dup', 'test', 'Message 1', ?)`,
        [t1]
      );
      db.run(
        `INSERT INTO contact_messages (id, thread_id, author_role, author_user_id, author_name, body, created_at)
         VALUES ('m2', 'cth_new', 'user', 'u_dup', 'test', 'Message 2', ?)`,
        [t2]
      );

      const rerun = applySqlMigrations(db, migrationsDir);
      expect(rerun.applied).toEqual(['0012_merge_contact_threads.sql']);

      const remainingThreads = db.all<{ id: string; public_token: string; created_at: string }>(
        'SELECT id, public_token, created_at FROM contact_threads'
      );
      expect(remainingThreads).toHaveLength(1);
      expect(remainingThreads[0].id).toBe('cth_new');
      expect(remainingThreads[0].public_token).toBe('tok_new_222222222222222222222222');
      expect(remainingThreads[0].created_at).toBe(t1);

      const msgs = db.all<{ id: string; thread_id: string }>(
        'SELECT id, thread_id FROM contact_messages ORDER BY created_at ASC'
      );
      expect(msgs).toEqual([
        { id: 'm1', thread_id: 'cth_new' },
        { id: 'm2', thread_id: 'cth_new' }
      ]);
    } finally {
      db.close();
    }
  });
});

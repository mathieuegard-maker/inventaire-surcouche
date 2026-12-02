// src/server/db/sqlite.adapter.test.ts
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteDatabaseAdapter } from './sqlite.adapter';
import { applySqlMigrations } from './migrator';
import { CatalogRepository } from '../repositories/catalog.repo';

describe('SqliteDatabaseAdapter LRU & CatalogRepository batch helpers (v1.3.2)', () => {
  const migrationsDir = path.resolve(process.cwd(), 'migrations');

  it('plafonne le cache de statements préparés (LRU 300), ignore les IN (...) > 25 et invalide sur exec()', () => {
    const db = new SqliteDatabaseAdapter(':memory:');
    try {
      const cacheSize = db.get<{ cache_size: number }>('PRAGMA cache_size');
      expect(cacheSize?.cache_size).toBe(-16000);

      db.exec('CREATE TABLE t_cache (id INTEGER PRIMARY KEY, val TEXT NOT NULL)');
      db.run('INSERT INTO t_cache (id, val) VALUES (?, ?)', [1, 'alpha']);

      // Accès interne au cache pour vérifier la borne LRU et l'exclusion des gros IN (...)
      const internalCache = (db as unknown as { stmtCache: Map<string, unknown> }).stmtCache;
      expect(internalCache.size).toBeGreaterThanOrEqual(1);

      // 350 requêtes distinctes -> le cache ne dépasse jamais 300 entrées
      for (let i = 0; i < 350; i++) {
        const row = db.get<{ n: number }>(`SELECT ${i} AS n`);
        expect(row?.n).toBe(i);
      }
      expect(internalCache.size).toBeLessThanOrEqual(300);

      // Une requête dynamique avec 30 placeholders '?' n'entre pas dans le cache LRU
      const placeholders = Array.from({ length: 30 }, () => '?').join(', ');
      const sizeBeforeBigIn = internalCache.size;
      const bigRows = db.all<{ id: number }>(
        `SELECT id FROM t_cache WHERE id IN (${placeholders})`,
        Array.from({ length: 30 }, (_, i) => i + 1)
      );
      expect(bigRows.map((r) => r.id)).toEqual([1]);
      expect(internalCache.size).toBe(sizeBeforeBigIn);

      // exec() purge le cache pour éviter tout statement obsolète après DDL
      db.exec('ALTER TABLE t_cache ADD COLUMN extra TEXT');
      expect(internalCache.size).toBe(0);
      const afterAlter = db.get<{ id: number; extra: string | null }>('SELECT id, extra FROM t_cache WHERE id = ?', [1]);
      expect(afterAlter).toEqual({ id: 1, extra: null });
    } finally {
      db.close();
    }
  });

  it('précharge séries, livres accessibles et éditions par paquets (chunking > 400 + cloisonnement privé)', () => {
    const db = new SqliteDatabaseAdapter(':memory:');
    try {
      applySqlMigrations(db, migrationsDir);
      const catalog = new CatalogRepository(db);
      const now = new Date().toISOString();

      db.run(
        `INSERT INTO users (id, username, email, password_hash, gdpr_accepted_at, created_at, updated_at)
         VALUES ('u_a', 'alice', 'a@biblio.test', 'hash', ?, ?, ?),
                ('u_b', 'bob', 'b@biblio.test', 'hash', ?, ?, ?)`,
        [now, now, now, now, now, now]
      );
      db.run(
        `INSERT INTO libraries (id, name, owner_user_id, family_invite_code, friend_share_token, created_at, updated_at)
         VALUES ('lib_a', 'Foyer A', 'u_a', 'FAM-A', 'SHR-A', ?, ?),
                ('lib_b', 'Foyer B', 'u_b', 'FAM-B', 'SHR-B', ?, ?)`,
        [now, now, now, now]
      );

      catalog.createSeries({
        id: 'ser_1',
        franchiseId: null,
        canonicalName: 'Série Alpha',
        normalizedKey: 'serie alpha',
        editionSignature: 'standard',
        aliases: [],
        primaryAuthors: ['Auteur A'],
        wikidataQid: null,
        bnfEnsembleIds: [],
        now
      });

      // Crée 420 livres publics + 1 livre privé lib_a + 1 livre privé lib_b (teste le chunking > 400)
      const bookIds: string[] = [];
      db.transaction(() => {
        for (let i = 1; i <= 420; i++) {
          const id = `bk_${i}`;
          bookIds.push(id);
          db.run(
            `INSERT INTO books (id, work_canonical_id, series_id, volume_number, title, normalized_title, created_at, updated_at)
             VALUES (?, ?, 'ser_1', ?, ?, ?, ?, ?)`,
            [id, `work:${id}`, i, `Tome ${i}`, `tome ${i}`, now, now]
          );
          if (i <= 3) {
            db.run(
              `INSERT INTO book_editions (isbn13, book_id, source, created_at) VALUES (?, ?, 'bnf', ?)`,
              [`978200000000${i}`, id, now]
            );
          }
        }
        db.run(
          `INSERT INTO books (id, work_canonical_id, series_id, volume_number, title, normalized_title, private_library_id, created_at, updated_at)
           VALUES ('bk_priv_a', 'work:priv_a', 'ser_1', 901, 'Privé A', 'prive a', 'lib_a', ?, ?)`,
          [now, now]
        );
        db.run(
          `INSERT INTO books (id, work_canonical_id, series_id, volume_number, title, normalized_title, private_library_id, created_at, updated_at)
           VALUES ('bk_priv_b', 'work:priv_b', 'ser_1', 902, 'Privé B', 'prive b', 'lib_b', ?, ?)`,
          [now, now]
        );
      });
      bookIds.push('bk_priv_a', 'bk_priv_b');

      const seriesMap = catalog.mapSeriesByIds(['ser_1', 'ser_inexistante']);
      expect(seriesMap.size).toBe(1);
      expect(seriesMap.get('ser_1')?.canonical_name).toBe('Série Alpha');

      const booksForA = catalog.mapAccessibleBooksByIds(bookIds, 'lib_a');
      expect(booksForA.size).toBe(421);
      expect(booksForA.has('bk_priv_a')).toBe(true);
      expect(booksForA.has('bk_priv_b')).toBe(false);

      const booksForOther = catalog.mapAccessibleBooksByIds(bookIds, 'lib_c');
      expect(booksForOther.size).toBe(420);

      const booksForAdmin = catalog.mapAccessibleBooksByIds(bookIds, 'lib_c', true);
      expect(booksForAdmin.size).toBe(422);

      const editionsMap = catalog.mapEditionsByBookIds(bookIds);
      expect(editionsMap.size).toBe(3);
      expect(editionsMap.get('bk_1')?.[0]?.isbn13).toBe('9782000000001');

      const bySeriesForA = catalog.mapBooksBySeriesIds(['ser_1'], 'lib_a');
      expect(bySeriesForA.get('ser_1')?.length).toBe(421);
      expect(bySeriesForA.get('ser_1')?.some((b) => b.id === 'bk_priv_b')).toBe(false);
    } finally {
      db.close();
    }
  });
});

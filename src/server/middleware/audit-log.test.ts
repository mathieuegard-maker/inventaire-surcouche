// src/server/middleware/audit-log.test.ts
// Tests unitaires et d'intégration de la journalisation exhaustive `pipeline_logs` (v1.7.2) :
// 1. Sanitisation stricte (mots de passe, tokens, base64, troncature).
// 2. Couverture 100 % des résolutions ISBN (création, fusion, cache_hit, not_found, invalid_isbn, quick_check local).
// 3. Couverture des recherches catalogue (`search/catalog` texte + ISBN invalide) et `books/lookup`.
// 4. Middleware d'audit API (toutes mutations + erreurs 4xx/5xx, exclusion des routes bruyantes 2xx).
// 5. Filtrage `/api/admin/logs` par `channel` et recherche dans `payload_json`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { loadServerConfig } from '../config';
import type { BibliographicConnectors } from '../connectors/types';
import { applySqlMigrations } from '../db/migrator';
import { SqliteDatabaseAdapter } from '../db/sqlite.adapter';
import { sanitizeAuditPayload } from './audit-log.middleware';

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations');

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') || '';
  const m = raw.match(/biblio_session=([^;]+)/);
  if (!m) throw new Error('Cookie manquant');
  return `biblio_session=${m[1]}`;
}

describe('v1.7.2 — Journalisation complète & Middleware d’audit API', () => {
  let db: SqliteDatabaseAdapter;
  let tmpCoversDir: string;

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, MIGRATIONS_DIR);
    tmpCoversDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-audit-'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpCoversDir, { recursive: true, force: true });
  });

  function buildApp() {
    const connectors: BibliographicConnectors = {
      bnf: {
        async lookupByIsbn(isbn13: string) {
          if (isbn13 === '9782203001015') {
            return {
              source: 'bnf',
              isbn13,
              title: 'Tintin au Congo',
              seriesName: 'Les Aventures de Tintin',
              seriesLinkKind: 'marc_ensemble_460',
              volumeNumber: '2',
              authors: ['Hergé'],
              scriptwriters: ['Hergé'],
              illustrators: ['Hergé'],
              publisher: 'Casterman',
              publishYear: '1974',
              pageCount: 62,
              rawSubjects: ['Bandes dessinées']
            };
          }
          return null;
        },
        async searchByEnsembleId() {
          return [];
        },
        async searchBySeriesName() {
          return { works: [], discoveredEnsembleIds: [] };
        },
        async searchSeriesVolume() {
          return [];
        },
        async searchSeriesIntegrals() {
          return [];
        },
        async sampleByCollectionName() {
          return [];
        },
        async searchByTitleAndAuthor() {
          return [];
        }
      },
      sudoc: {
        async lookupByIsbn() {
          return null;
        }
      },
      inventaire: {
        async lookupByIsbn(isbn13: string) {
          if (isbn13 === '9782203001015' || isbn13 === '9782744144301') {
            return {
              source: 'inventaire',
              isbn13,
              title: 'Tintin au Congo',
              seriesName: 'Les Aventures de Tintin',
              seriesLinkKind: 'graph_p179',
              volumeNumber: '2',
              wikidataWorkQid: 'Q636870',
              wikidataSeriesQid: 'Q744536',
              authors: ['Hergé'],
              scriptwriters: ['Hergé'],
              illustrators: ['Hergé'],
              publisher: isbn13 === '9782744144301' ? 'France Loisirs' : 'Casterman',
              publishYear: isbn13 === '9782744144301' ? '1987' : '1974',
              rawSubjects: []
            };
          }
          return null;
        },
        async searchSeriesUri() {
          return null;
        },
        async fetchSeriesWorks() {
          return [];
        },
        async searchByText() {
          return [];
        }
      },
      wikidata: {
        async lookupWorkByQid() {
          return null;
        },
        async fetchSeriesWorksByQid() {
          return [];
        },
        async searchSeriesQid() {
          return null;
        }
      },
      googleBooks: {
        async lookupByIsbn() {
          return null;
        },
        async searchByText() {
          return [];
        }
      },
      openLibrary: {
        async lookupByIsbn() {
          return null;
        },
        async searchByText() {
          return [];
        }
      }
    };

    const config = loadServerConfig({
      NODE_ENV: 'test',
      ADMIN_EMAIL: 'admin@test.local',
      COVERS_DIR: tmpCoversDir
    });
    return createApp({
      db,
      config,
      connectors,
      coverFetchImpl: (async () => new Response(null, { status: 404 })) as typeof fetch
    });
  }

  it('sanitise strictement mots de passe, tokens, base64 et structures géantes', () => {
    const sanitized = sanitizeAuditPayload({
      email: 'user@example.com',
      password: 'SuperSecretPassword123!',
      currentPassword: 'old',
      newPassword: 'new',
      token: 'abc_secret_token',
      imageDataUrl: `data:image/jpeg;base64,${'A'.repeat(200)}`,
      inlineData: `data:image/png;base64,${'B'.repeat(150)}`,
      longText: 'x'.repeat(500),
      manyItems: Array.from({ length: 40 }, (_, i) => i)
    }) as Record<string, unknown>;

    expect(sanitized.email).toBe('user@example.com');
    expect(sanitized.password).toBe('[REDACTED]');
    expect(sanitized.currentPassword).toBe('[REDACTED]');
    expect(sanitized.newPassword).toBe('[REDACTED]');
    expect(sanitized.token).toBe('[REDACTED]');
    expect(String(sanitized.imageDataUrl)).toContain('[OMITTED:');
    expect(String(sanitized.inlineData)).toContain('[OMITTED_DATA_URL:');
    expect(String(sanitized.longText).length).toBeLessThan(340);
    expect(Array.isArray(sanitized.manyItems)).toBe(true);
    expect((sanitized.manyItems as unknown[]).length).toBe(26);
  });

  it('journalise chaque résolution ISBN (création, fusion, cache_hit, not_found, invalid_isbn, quick_check) et les recherches', async () => {
    const { app } = buildApp();

    // 1. Inscription admin (capture audit + vérifie redaction du mot de passe)
    const regRes = await app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admintest',
        email: 'admin@test.local',
        password: 'MyUltraSecretPassword99!',
        gdprAccepted: true
      })
    });
    expect(regRes.status).toBe(201);
    const cookie = extractCookie(regRes);

    // 2. Première résolution ISBN (création + owned)
    const r1 = await app.request('/api/books/resolve-isbn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ isbns: ['9782203001015'], channel: 'barcode_simple', action: 'owned' })
    });
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as { results: Array<{ book: { id: string } }> };
    const bookId = b1.results[0].book.id;

    // 3. Re-résolution du MÊME ISBN (cache_hit -> doit être loggué !)
    const r2 = await app.request('/api/books/resolve-isbn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ isbns: ['9782203001015'], channel: 'quick_check', action: 'preview' })
    });
    expect(r2.status).toBe(200);

    // 4. Résolution d'une AUTRE édition du même livre via Recherche ISBN (fusionnée par wikidata_qid -> doit être logguée !)
    const r3 = await app.request('/api/search/catalog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ isbn: '9782744144301' })
    });
    expect(r3.status).toBe(200);

    // 5. Recherche catalogue avec ISBN invalide -> doit logger `invalid_isbn` !
    const r4 = await app.request('/api/search/catalog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ isbn: '9780000000000' })
    });
    expect(r4.status).toBe(200);

    // 6. Recherche catalogue textuelle (court-circuit local) -> doit logger `catalog_search` !
    const r5 = await app.request('/api/search/catalog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: 'Tintin au Congo' })
    });
    expect(r5.status).toBe(200);

    // 7. QuickCheck hit miroir local -> doit logger `quick_check` !
    const r6 = await app.request('/api/books/quick-check-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        isbn13: '9782203001015',
        bookId,
        title: 'Tintin au Congo',
        ownershipStatus: 'owned',
        coveredByIntegral: false,
        source: 'local_mirror'
      })
    });
    expect(r6.status).toBe(200);

    // 8. POST /api/books/lookup -> doit logger `book_lookup` !
    const r7 = await app.request('/api/books/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: 'Tintin au Congo', author: 'Hergé' })
    });
    expect(r7.status).toBe(200);

    // 9. Mutation Foyer (`batch-status`) + erreur 400 (validation) -> doivent être logguées via `api_action` !
    const r8 = await app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ bookIds: [bookId], status: 'owned' })
    });
    expect(r8.status).toBe(200);

    const r9 = await app.request('/api/books/resolve-isbn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ isbns: [] })
    });
    expect(r9.status).toBe(400);

    // 10. Routes bruyantes exclues en 2xx (`health`, `sync/pull`, `admin/logs`)
    const beforeNoisyCount = (db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM pipeline_logs')?.cnt ?? 0);
    await app.request('/api/health');
    await app.request('/api/sync/pull', { headers: { Cookie: cookie } });
    const adminLogsRes = await app.request('/api/admin/logs?limit=100', { headers: { Cookie: cookie } });
    expect(adminLogsRes.status).toBe(200);
    const afterNoisyCount = (db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM pipeline_logs')?.cnt ?? 0);
    expect(afterNoisyCount).toBe(beforeNoisyCount);

    // Vérification détaillée de chaque trace dans `pipeline_logs`
    const allLogs = db.all<{
      channel: string;
      stage: string;
      step: string;
      status: string;
      summary: string;
      payload_json: string | null;
    }>('SELECT channel, stage, step, status, summary, payload_json FROM pipeline_logs ORDER BY id ASC');

    // Aucun mot de passe en clair dans toute la table !
    expect(allLogs.some((l) => (l.payload_json ?? '').includes('MyUltraSecretPassword99!'))).toBe(false);
    const registerLog = allLogs.find((l) => l.channel === 'api_action' && l.stage === 'api_auth' && l.step === 'POST register');
    expect(registerLog).toBeDefined();
    expect(registerLog!.payload_json).toContain('[REDACTED]');

    // Création initiale ISBN
    const createLog = allLogs.find((l) => l.channel === 'barcode_simple' && l.stage === 'stage3_ingestion');
    expect(createLog).toBeDefined();
    expect(JSON.parse(createLog!.payload_json!)).toMatchObject({
      isbn13: '9782203001015',
      outcome: 'created_new_book',
      ownershipStatus: 'owned'
    });

    // Hit cache ISBN
    const cacheHitLog = allLogs.find((l) => l.channel === 'quick_check' && l.step === 'cache_hit');
    expect(cacheHitLog).toBeDefined();
    expect(JSON.parse(cacheHitLog!.payload_json!)).toMatchObject({
      isbn13: '9782203001015',
      bookId,
      ownershipStatus: 'owned',
      fromCache: true
    });

    // Fusion 2e édition via Recherche ISBN
    const mergeLog = allLogs.find(
      (l) => l.channel === 'text_search' && l.stage === 'stage3_ingestion' && l.summary.includes('9782744144301')
    );
    expect(mergeLog).toBeDefined();
    expect(JSON.parse(mergeLog!.payload_json!)).toMatchObject({
      isbn13: '9782744144301',
      bookId,
      outcome: 'merged_existing_book',
      matchReason: 'wikidata_qid',
      ownershipStatus: 'owned'
    });

    // ISBN invalide en recherche catalogue
    expect(allLogs.some((l) => l.channel === 'text_search' && l.stage === 'catalog_search' && l.step === 'invalid_isbn')).toBe(true);

    // Recherche textuelle
    expect(
      allLogs.some(
        (l) => l.channel === 'text_search' && l.stage === 'catalog_search' && l.step === 'local_shortcut'
      )
    ).toBe(true);

    // QuickCheck miroir local
    expect(allLogs.some((l) => l.channel === 'quick_check' && l.step === 'local_mirror_hit')).toBe(true);

    // Lookup candidats
    expect(allLogs.some((l) => l.stage === 'book_lookup' && l.step === 'candidates')).toBe(true);

    // Mutation foyer + erreur 400
    expect(
      allLogs.some((l) => l.channel === 'api_action' && l.stage === 'api_library' && l.step === 'POST books/batch-status')
    ).toBe(true);
    expect(
      allLogs.some(
        (l) => l.channel === 'api_action' && l.stage === 'api_books' && l.step === 'POST resolve-isbn' && l.status === 'warn'
      )
    ).toBe(true);

    // Filtre Admin `/api/admin/logs` par channel et par ISBN dans `payload_json`
    const byChannelRes = await app.request('/api/admin/logs?channel=quick_check', { headers: { Cookie: cookie } });
    const byChannelBody = (await byChannelRes.json()) as { logs: Array<{ channel: string }> };
    expect(byChannelBody.logs.length).toBeGreaterThanOrEqual(2);
    expect(byChannelBody.logs.every((l) => l.channel === 'quick_check')).toBe(true);

    const byIsbnQueryRes = await app.request('/api/admin/logs?query=9782744144301', { headers: { Cookie: cookie } });
    const byIsbnQueryBody = (await byIsbnQueryRes.json()) as { logs: Array<{ summary: string }> };
    expect(byIsbnQueryBody.logs.length).toBeGreaterThanOrEqual(1);
  });
});

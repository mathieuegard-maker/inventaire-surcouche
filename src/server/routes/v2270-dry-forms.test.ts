// src/server/routes/v2270-dry-forms.test.ts
// Tests d'intégration v2.27.0 (unification DRY des formulaires livre & créateurs Admin Couche 2) :
// 1. Admin Couche 2 (`PATCH /api/admin/catalog/bulk`) persiste et verrouille `scriptwriters`, `illustrators`,
//    `colorists` (plus `authors` et `subgenres`), les retourne sur `GET /api/admin/catalog`, et empêche
//    tout robot (Couche 1 `upsertBookAutomatic`) de les écraser.
// 2. Photo IA (`PATCH /api/jobs/photo/:id/items/:itemId`) persiste et applique en Couche 3 Foyer les
//    champs complets de `BookCoreFields` + `GenresPicker` (`oneShot`, `publishYear`, `pageCount`, `genres`,
//    `scriptwriters`, `illustrators`, `colorists`) lors de la validation du lot.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabaseAdapter } from '../db/sqlite.adapter';
import { applySqlMigrations } from '../db/migrator';
import { loadServerConfig } from '../config';
import { createApp } from '../app';
import { CatalogRepository } from '../repositories/catalog.repo';
import type { BibliographicConnectors } from '../connectors/types';
import type { GeminiConnector } from '../connectors/gemini.connector';

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') || '';
  const m = raw.match(/biblio_session=([^;]+)/);
  if (!m) throw new Error('Cookie manquant');
  return `biblio_session=${m[1]}`;
}

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations');

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('v2.27.0 — Unification DRY formulaires livre (Admin Couche 2 créateurs + Photo IA champs étendus)', () => {
  let db: SqliteDatabaseAdapter;
  let tmpCoversDir: string;

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, MIGRATIONS_DIR);
    tmpCoversDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-v2270-'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpCoversDir, { recursive: true, force: true });
  });

  function buildApp() {
    const connectors: BibliographicConnectors = {
      bnf: {
        async lookupByIsbn(isbn13: string) {
          if (isbn13 !== '9782205000962') return null;
          return {
            source: 'bnf',
            isbn13,
            title: 'Astérix le Gaulois',
            seriesName: 'Astérix',
            volumeNumber: '1',
            authors: ['René Goscinny', 'Albert Uderzo'],
            scriptwriters: ['René Goscinny'],
            illustrators: ['Albert Uderzo'],
            publisher: 'Dargaud',
            publishYear: '1961',
            pageCount: 48,
            rawSubjects: ['Bandes dessinées']
          };
        },
        async searchByEnsembleId() { return []; },
        async sampleByCollectionName() { return []; },
        async searchByTitleAndAuthor() { return []; }
      },
      sudoc: { async lookupByIsbn() { return null; } },
      inventaire: { async lookupByIsbn() { return null; }, async fetchSeriesWorks() { return []; } },
      wikidata: { async lookupWorkByQid() { return null; }, async fetchSeriesWorksByQid() { return []; } },
      googleBooks: { async lookupByIsbn() { return null; } },
      openLibrary: { async lookupByIsbn() { return null; } }
    };

    const geminiConnector: GeminiConnector = {
      isConfigured: () => true,
      async extractBooksFromImage() {
        return [
          {
            title: 'Astérix le Gaulois',
            series: 'Astérix',
            volumeNumber: '1',
            isbn: '9782205000962',
            confidence: 'high'
          }
        ];
      },
      async extractVoiceIntentsFromText() {
        return [];
      }
    };

    const config = loadServerConfig({
      NODE_ENV: 'test',
      ADMIN_EMAIL: 'admin@biblio.test',
      COVERS_DIR: tmpCoversDir,
      CRON_ENABLED: 'false'
    });

    return createApp({
      db,
      config,
      connectors,
      geminiConnector,
      coverFetchImpl: (async () => new Response(null, { status: 404 })) as typeof fetch
    });
  }

  async function registerUser(app: ReturnType<typeof createApp>['app'], email: string, username: string) {
    const res = await app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, username, password: 'MotDePasse123!', gdprAccepted: true })
    });
    expect(res.status).toBe(201);
    const cookie = extractCookie(res);
    const body = (await res.json()) as { profile: { user: { id: string; isAdmin: boolean }; library: { id: string } } };
    return { cookie, userId: body.profile.user.id, libraryId: body.profile.library.id, isAdmin: body.profile.user.isAdmin };
  }

  it('Admin Couche 2 persiste, expose et verrouille scriptwriters/illustrators/colorists contre tout robot Couche 1', async () => {
    const { app } = buildApp();
    const admin = await registerUser(app, 'admin@biblio.test', 'Admin');
    expect(admin.isAdmin).toBe(true);

    // 1. Ingestion initiale en Catalogue Central
    const resolveRes = await app.request('/api/books/resolve-isbn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ isbns: ['9782205000962'], channel: 'manual_isbn', action: 'owned' })
    });
    expect(resolveRes.status).toBe(200);
    const resolveBody = (await resolveRes.json()) as {
      results: Array<{ found: boolean; book: { id: string } | null }>;
    };
    const bookId = resolveBody.results[0]?.book?.id;
    expect(bookId).toBeTruthy();

    // 2. Édition Couche 2 Admin avec créateurs détaillés + sous-genres
    const bulkRes = await app.request('/api/admin/catalog/bulk', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        bookIds: [bookId],
        patch: {
          authors: ['René Goscinny', 'Albert Uderzo', 'Thierry Mébarki'],
          scriptwriters: ['René Goscinny'],
          illustrators: ['Albert Uderzo'],
          colorists: ['Thierry Mébarki'],
          subgenres: ['Humour', 'Historique']
        }
      })
    });
    expect(bulkRes.status).toBe(200);
    const bulkBody = (await bulkRes.json()) as { ok: true; updatedCount: number; lockedFieldsAdded: string[] };
    expect(bulkBody.updatedCount).toBe(1);
    expect(bulkBody.lockedFieldsAdded).toEqual(
      expect.arrayContaining(['authors', 'scriptwriters', 'illustrators', 'colorists', 'subgenres'])
    );

    // 3. Vérification exposition sur GET /api/admin/catalog
    const listRes = await app.request('/api/admin/catalog?search=Ast%C3%A9rix', {
      headers: { Cookie: admin.cookie }
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      items: Array<{
        id: string;
        authors: string[];
        scriptwriters: string[];
        illustrators: string[];
        colorists: string[];
        subgenres: string[];
        lockedFields: string[];
      }>;
    };
    const item = listBody.items.find((it) => it.id === bookId);
    expect(item).toBeDefined();
    expect(item!.authors).toEqual(['René Goscinny', 'Albert Uderzo', 'Thierry Mébarki']);
    expect(item!.scriptwriters).toEqual(['René Goscinny']);
    expect(item!.illustrators).toEqual(['Albert Uderzo']);
    expect(item!.colorists).toEqual(['Thierry Mébarki']);
    expect(item!.subgenres).toEqual(['Humour', 'Historique']);
    expect(item!.lockedFields).toEqual(
      expect.arrayContaining(['authors', 'scriptwriters', 'illustrators', 'colorists', 'subgenres'])
    );

    // 4. Simulation d'un robot Couche 1 tentant d'écraser les créateurs & sous-genres
    const catalogRepo = new CatalogRepository(db);
    const existingRow = catalogRepo.findBookById(bookId!)!;
    catalogRepo.upsertBookAutomatic({
      id: existingRow.id,
      workCanonicalId: existingRow.work_canonical_id,
      seriesId: existingRow.series_id,
      title: 'Titre Robot',
      normalizedTitle: 'titre robot',
      volumeNumber: 1,
      volumeLabel: '1',
      sortOrder: 1,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Robot Auteur 1', 'Robot Auteur 2', 'Robot Auteur 3', 'Robot Auteur 4'],
      scriptwriters: ['Robot Scénariste 1', 'Robot Scénariste 2'],
      illustrators: ['Robot Dessinateur 1', 'Robot Dessinateur 2'],
      colorists: ['Robot Coloriste 1', 'Robot Coloriste 2'],
      publisher: 'Robot Éditeur',
      collectionName: null,
      publishYear: '1999',
      pageCount: 99,
      description: null,
      language: 'fr',
      mainCategory: 'BD',
      subgenres: ['Genre Robot 1', 'Genre Robot 2', 'Genre Robot 3'],
      coverKey: null,
      wikidataQid: null,
      inventaireUri: null,
      sourceOrigin: 'auto',
      now: new Date().toISOString()
    });

    const afterRobot = catalogRepo.findBookById(bookId!)!;
    expect(JSON.parse(afterRobot.authors_json)).toEqual(['René Goscinny', 'Albert Uderzo', 'Thierry Mébarki']);
    expect(JSON.parse(afterRobot.scriptwriters_json)).toEqual(['René Goscinny']);
    expect(JSON.parse(afterRobot.illustrators_json)).toEqual(['Albert Uderzo']);
    expect(JSON.parse(afterRobot.colorists_json ?? '[]')).toEqual(['Thierry Mébarki']);
    expect(JSON.parse(afterRobot.subgenres_json)).toEqual(['Humour', 'Historique']);
  });

  it('Photo IA : editedFields complets (oneShot, publishYear, pageCount, genres, créateurs) appliqués en Couche 3 Foyer au commit', async () => {
    const { app, worker } = buildApp();
    const alice = await registerUser(app, 'alice-photo-v2270@biblio.test', 'Alice');

    // 1. Lance une analyse Photo IA
    const analyzeRes = await app.request('/api/jobs/photo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({
        imageDataUrl: TINY_PNG_DATA_URL,
        mimeType: 'image/png',
        mode: 'cover'
      })
    });
    expect(analyzeRes.status).toBe(201);
    const analyzeBody = (await analyzeRes.json()) as { job: { id: string } };
    const jobId = analyzeBody.job.id;

    await worker.processNextJob(['photo_ocr']);

    const jobsRes = await app.request('/api/jobs', {
      headers: { Cookie: alice.cookie }
    });
    expect(jobsRes.status).toBe(200);
    const jobsData = (await jobsRes.json()) as {
      jobs: Array<{ id: string; result: { items: Array<{ id: string }> } }>;
    };
    const itemId = jobsData.jobs.find((j) => j.id === jobId)?.result.items[0]?.id;
    expect(itemId).toBeTruthy();

    // 2. Enregistre les champs étendus via « Modifier la fiche »
    const patchRes = await app.request(
      `/api/jobs/photo/${encodeURIComponent(jobId)}/items/${encodeURIComponent(itemId!)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          editedFields: {
            title: 'Astérix — Édition collector',
            oneShot: true,
            seriesName: null,
            volumeNumber: null,
            authors: ['René Goscinny', 'Albert Uderzo', 'Thierry Mébarki'],
            scriptwriters: ['René Goscinny'],
            illustrators: ['Albert Uderzo'],
            colorists: ['Thierry Mébarki'],
            publisher: 'Albert René',
            publishYear: '2024',
            pageCount: 64,
            mainCategory: 'BD',
            genres: ['Humour', 'Classique']
          }
        })
      }
    );
    expect(patchRes.status).toBe(200);

    // 3. Commit du lot Photo IA
    const commitRes = await app.request(`/api/jobs/photo/${encodeURIComponent(jobId)}/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ targetStatus: 'owned', archiveAfterCommit: true })
    });
    expect(commitRes.status).toBe(200);
    const commitData = (await commitRes.json()) as { queued?: boolean };
    if (commitData.queued) {
      await worker.processNextJob(['photo_commit']);
    }

    // 4. Vérifie le livre fusionné Couche 3 retourné par /api/sync/pull
    const pullRes = await app.request('/api/sync/pull', {
      headers: { Cookie: alice.cookie }
    });
    expect(pullRes.status).toBe(200);
    const pullBody = (await pullRes.json()) as {
      books: Array<{
        title: string;
        seriesId: string | null;
        seriesName: string | null;
        volumeNumber: number | null;
        authors: string[];
        scriptwriters: string[];
        illustrators: string[];
        colorists: string[];
        publisher: string | null;
        publishYear: string | null;
        pageCount: number | null;
        mainCategory: string;
        genres: string[];
        ownershipStatus: string;
      }>;
    };

    const committed = pullBody.books.find((b) => b.ownershipStatus === 'owned');
    expect(committed).toBeDefined();
    expect(committed!.title).toBe('Astérix — Édition collector');
    expect(committed!.seriesId).toBeNull();
    expect(committed!.seriesName).toBeNull();
    expect(committed!.volumeNumber).toBeNull();
    expect(committed!.authors).toEqual(['René Goscinny', 'Albert Uderzo', 'Thierry Mébarki']);
    expect(committed!.scriptwriters).toEqual(['René Goscinny']);
    expect(committed!.illustrators).toEqual(['Albert Uderzo']);
    expect(committed!.colorists).toEqual(['Thierry Mébarki']);
    expect(committed!.publisher).toBe('Albert René');
    expect(committed!.publishYear).toBe('2024');
    expect(committed!.pageCount).toBe(64);
    expect(committed!.mainCategory).toBe('BD');
    expect(committed!.genres).toEqual(['Humour', 'Classique']);
  });
});

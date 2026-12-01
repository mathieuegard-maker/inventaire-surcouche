// src/server/routes/ux-staging-cancel-v2240.test.ts
// Tests d'intégration v2.24.0 :
// 1. Staging + publication atomique unique sur `collection_import` & `photo_commit` (zéro livre visible en cours de traitement).
// 2. Annulation coopérative avec choix (`discard` vs `keep_processed`) via POST /api/jobs/:jobId/cancel + garde IDOR 403.
// 3. Photo IA : sélection `chosenOption` (mode pick) & rattachement `createdBook` (Option A) sur PATCH /api/jobs/photo/:id/items/:itemId.
// 4. Création manuelle avec ISBN inconnu -> persistance `book_editions` + rattrapage automatique CRON nocturne.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabaseAdapter } from '../db/sqlite.adapter';
import { applySqlMigrations } from '../db/migrator';
import { loadServerConfig } from '../config';
import { createApp } from '../app';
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

describe('v2.24.0 — Staging atomique, annulation choix, Photo IA pick/create & ISBN inconnu CRON', () => {
  let db: SqliteDatabaseAdapter;
  let tmpCoversDir: string;

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, MIGRATIONS_DIR);
    tmpCoversDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-v2240-'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpCoversDir, { recursive: true, force: true });
  });

  function buildApp(opts?: {
    onBnfLookup?: (isbn13: string, callIndex: number) => void;
    bnfMap?: Record<string, { title: string; seriesName?: string; volumeNumber?: string; authors?: string[] }>;
    geminiHints?: Array<{ title: string; series?: string; volumeNumber?: string; isbn?: string; confidence: 'high' | 'medium' | 'low' }>;
  }) {
    let lookupCalls = 0;
    const defaultCatalog: Record<string, { title: string; seriesName?: string; volumeNumber?: string; authors?: string[] }> = {
      '9782871293019': {
        title: 'La Marque du diable',
        seriesName: 'Le Scorpion',
        volumeNumber: '1',
        authors: ['Stephen Desberg', 'Enrico Marini']
      },
      '9782871293521': {
        title: 'Le Secret du Pape',
        seriesName: 'Le Scorpion',
        volumeNumber: '2',
        authors: ['Stephen Desberg', 'Enrico Marini']
      },
      '9782871294566': {
        title: 'La Croix de Pierre',
        seriesName: 'Le Scorpion',
        volumeNumber: '3',
        authors: ['Stephen Desberg', 'Enrico Marini']
      },
      ...(opts?.bnfMap ?? {})
    };

    const connectors: BibliographicConnectors = {
      bnf: {
        async lookupByIsbn(isbn13) {
          lookupCalls++;
          opts?.onBnfLookup?.(isbn13, lookupCalls);
          const hit = defaultCatalog[isbn13];
          if (!hit) return null;
          return {
            source: 'bnf',
            isbn13,
            title: hit.title,
            seriesName: hit.seriesName,
            seriesLinkKind: hit.seriesName ? 'marc_ensemble_460' : undefined,
            volumeNumber: hit.volumeNumber,
            authors: hit.authors ?? ['Auteur Test'],
            scriptwriters: [],
            illustrators: [],
            publisher: 'Dargaud',
            rawSubjects: ['Bandes dessinées']
          };
        },
        async searchByEnsembleId() {
          return [];
        },
        async sampleByCollectionName() {
          return [];
        },
        async searchByTitleAndAuthor(title) {
          const match = Object.entries(defaultCatalog).find(([, v]) =>
            v.title.toLowerCase().includes(title.toLowerCase()) ||
            (v.seriesName && title.toLowerCase().includes(v.seriesName.toLowerCase()))
          );
          if (!match) return [];
          const [isbn13, hit] = match;
          return [
            {
              source: 'bnf',
              isbn13,
              title: hit.title,
              seriesName: hit.seriesName,
              seriesLinkKind: hit.seriesName ? 'marc_ensemble_460' : undefined,
              volumeNumber: hit.volumeNumber,
              authors: hit.authors ?? ['Auteur Test'],
              scriptwriters: [],
              illustrators: [],
              publisher: 'Dargaud',
              rawSubjects: ['Bandes dessinées']
            }
          ];
        }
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
        return (
          opts?.geminiHints ?? [
            { title: 'La Marque du diable', series: 'Le Scorpion', volumeNumber: '1', isbn: '9782871293019', confidence: 'high' },
            { title: 'Le Secret du Pape', series: 'Le Scorpion', volumeNumber: '2', isbn: '9782871293521', confidence: 'high' },
            { title: 'La Croix de Pierre', series: 'Le Scorpion', volumeNumber: '3', isbn: '9782871294566', confidence: 'high' }
          ]
        );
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

  async function registerUser(app: ReturnType<typeof createApp>['app'], email: string): Promise<{ cookie: string; libraryId: string }> {
    const username = email.split('@')[0].replace(/[^a-zA-Z0-9_-]/g, '');
    const res = await app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, email, password: 'Password1234!', gdprAccepted: true })
    });
    expect(res.status).toBe(201);
    const cookie = extractCookie(res);
    const body = (await res.json()) as {
      profile?: { library?: { id: string } };
    };
    const libraryId = body.profile?.library?.id ?? '';
    expect(libraryId).toBeTruthy();
    return { cookie, libraryId };
  }

  function countHouseholdBooks(libraryId: string): number {
    const row = db.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM library_books WHERE library_id = ? AND deleted_at IS NULL AND status IN ('owned', 'wish')`,
      [libraryId]
    );
    return Number(row?.cnt ?? 0);
  }

  it('collection_import ne publie AUCUN livre pendant le traitement puis publie atomiquement à la fin', async () => {
    let midImportHouseholdCount = -1;
    let userLibraryId = '';

    const appCtx = buildApp({
      onBnfLookup: (isbn13) => {
        // À l'arrivée sur la 2e ligne, la 1re ligne est déjà résolue dans le Catalogue Central
        // mais NE DOIT PAS encore être visible dans `library_books` du foyer !
        if (isbn13 === '9782871293521' && userLibraryId) {
          midImportHouseholdCount = countHouseholdBooks(userLibraryId);
        }
      }
    });

    const user = await registerUser(appCtx.app, 'staging@biblio.test');
    userLibraryId = user.libraryId;

    const csv = ['ISBN,Titre', '9782871293019,Tome 1', '9782871293521,Tome 2', '9782871294566,Tome 3'].join('\n');
    const impRes = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: user.cookie },
      body: JSON.stringify({
        filename: 'test.csv',
        contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
        defaultStatus: 'owned'
      })
    });
    expect(impRes.status).toBe(202);

    await appCtx.worker.processNextJob(['collection_import']);

    expect(midImportHouseholdCount).toBe(0);
    expect(countHouseholdBooks(user.libraryId)).toBe(3);
  });

  it('POST /api/jobs/:jobId/cancel avec discard n’ajoute 0 livre ; keep_processed publie uniquement les N déjà traités ; IDOR bloqué en 403', async () => {
    let activeJobId = '';
    let cancelModeToTrigger: 'discard' | 'keep_processed' = 'discard';
    let appCtxRef: ReturnType<typeof createApp> | null = null;

    const appCtx = buildApp({
      onBnfLookup: (isbn13) => {
        // Après la 1re ligne (9782871293019), lorsque la 2e commence, on demande l'arrêt coopératif
        if (isbn13 === '9782871293521' && activeJobId && appCtxRef) {
          appCtxRef.worker.requestCancelJob(activeJobId, cancelModeToTrigger);
        }
      }
    });
    appCtxRef = appCtx;

    const alice = await registerUser(appCtx.app, 'alice-cancel@biblio.test');
    const bob = await registerUser(appCtx.app, 'bob-cancel@biblio.test');
    const csv = ['ISBN,Titre', '9782871293019,Tome 1', '9782871293521,Tome 2', '9782871294566,Tome 3'].join('\n');

    // 1. Test garde IDOR 403 sur un job en attente
    const imp1 = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({
        filename: 'discard.csv',
        contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
        defaultStatus: 'owned'
      })
    });
    const imp1Body = (await imp1.json()) as { job: { id: string } };
    activeJobId = imp1Body.job.id;

    const idorRes = await appCtx.app.request(`/api/jobs/${encodeURIComponent(activeJobId)}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: bob.cookie },
      body: JSON.stringify({ mode: 'discard' })
    });
    expect(idorRes.status).toBe(403);

    // 2. Annulation en mode `discard` en cours d'import -> 0 livre ajouté & statut `cancelled`
    cancelModeToTrigger = 'discard';
    await appCtx.worker.processNextJob(['collection_import']);
    const job1Row = appCtx.repos.jobRepo.findJobById(activeJobId)!;
    expect(job1Row.status).toBe('cancelled');
    expect(countHouseholdBooks(alice.libraryId)).toBe(0);

    // 3. Annulation en mode `keep_processed` après la 1re ligne -> statut `done` (stoppedEarly) & exactement 1 livre ajouté !
    // On efface le cache catalogue entre les deux ou on utilise un 2e foyer sur 2 nouveaux ISBNs
    const imp2 = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: bob.cookie },
      body: JSON.stringify({
        filename: 'keep.csv',
        contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
        defaultStatus: 'owned'
      })
    });
    const imp2Body = (await imp2.json()) as { job: { id: string } };
    activeJobId = imp2Body.job.id;
    cancelModeToTrigger = 'keep_processed';

    // Utiliser un job pending sur des ISBNs frais pour déclencher lookupByIsbn au 2e livre
    db.run('DELETE FROM book_editions');
    db.run('DELETE FROM books');
    await appCtx.worker.processNextJob(['collection_import']);

    const job2Row = appCtx.repos.jobRepo.findJobById(activeJobId)!;
    expect(job2Row.status).toBe('done');
    const job2Res = JSON.parse(job2Row.result_json || '{}') as { stoppedEarly?: boolean; cancelMode?: string; importedCount?: number };
    expect(job2Res.stoppedEarly).toBe(true);
    expect(job2Res.cancelMode).toBe('keep_processed');
    expect(countHouseholdBooks(bob.libraryId)).toBe(1);
  });

  it('Photo IA : chosenOption + createdBook sur PATCH item, et annulation discard de photo_commit restaure le lot sans rien ajouter', async () => {
    const appCtx = buildApp();
    const user = await registerUser(appCtx.app, 'photo-v2240@biblio.test');

    // 1. Créer et traiter le job photo_ocr (3 tranches)
    const createPhoto = await appCtx.app.request('/api/jobs/photo', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: user.cookie },
      body: JSON.stringify({ mode: 'shelf', imageDataUrl: TINY_PNG_DATA_URL, mimeType: 'image/png' })
    });
    expect(createPhoto.status).toBe(201);
    const photoBody = (await createPhoto.json()) as { job: { id: string } };
    const photoJobId = photoBody.job.id;

    await appCtx.worker.processNextJob(['photo_ocr']);
    const afterOcr = appCtx.repos.jobRepo.findJobById(photoJobId)!;
    expect(afterOcr.status).toBe('done');
    const ocrResult = JSON.parse(afterOcr.result_json!) as { items: Array<{ id: string; selectedOptionIsbn13: string | null }> };
    expect(ocrResult.items.length).toBe(3);

    // 2. Remplacer l'item 0 via `chosenOption` (mode pick « Ce n'est pas le bon livre »)
    const pickRes = await appCtx.app.request(
      `/api/jobs/photo/${encodeURIComponent(photoJobId)}/items/${encodeURIComponent(ocrResult.items[0].id)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: user.cookie },
        body: JSON.stringify({
          chosenOption: {
            isbn13: '9782871294566',
            title: 'La Croix de Pierre',
            seriesName: 'Le Scorpion',
            volumeNumber: '3',
            authors: ['Stephen Desberg', 'Enrico Marini'],
            publisher: 'Dargaud',
            source: 'bnf'
          }
        })
      }
    );
    expect(pickRes.status).toBe(200);
    const pickJson = (await pickRes.json()) as { job: { result: { items: Array<{ id: string; selectedOptionIsbn13: string; status: string }> } } };
    const pickedItem = pickJson.job.result.items.find((i) => i.id === ocrResult.items[0].id)!;
    expect(pickedItem.selectedOptionIsbn13).toBe('9782871294566');
    expect(pickedItem.status).toBe('identified');

    // 3. Créer manuellement un livre pour l'item 1 (Option A en modale) et l'associer via `createdBook`
    const manualRes = await appCtx.app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: user.cookie },
      body: JSON.stringify({
        title: 'Album Récent Introuvable',
        isbn13: '9782999991231',
        authors: ['Auteur Inédit'],
        mainCategory: 'BD',
        ownershipStatus: 'owned'
      })
    });
    expect(manualRes.status).toBe(201);
    const manualBook = ((await manualRes.json()) as { book: { id: string; title: string; primaryIsbn13: string | null } }).book;
    expect(manualBook.primaryIsbn13).toBe('9782999991231');

    const linkRes = await appCtx.app.request(
      `/api/jobs/photo/${encodeURIComponent(photoJobId)}/items/${encodeURIComponent(ocrResult.items[1].id)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie: user.cookie },
        body: JSON.stringify({
          createdBook: {
            bookId: manualBook.id,
            title: manualBook.title,
            ownershipStatus: 'owned',
            primaryIsbn13: manualBook.primaryIsbn13
          }
        })
      }
    );
    expect(linkRes.status).toBe(200);
    const linkJson = (await linkRes.json()) as { job: { result: { items: Array<{ id: string; committedBookId: string | null; selected: boolean }> } } };
    const linkedItem = linkJson.job.result.items.find((i) => i.id === ocrResult.items[1].id)!;
    expect(linkedItem.committedBookId).toBe(manualBook.id);
    expect(linkedItem.selected).toBe(false);

    // 4. Lancer un photo_commit asynchrone puis l'annuler en `discard` avant exécution -> 0 livre supplémentaire et lot photo désarchivé !
    const commitRes = await appCtx.app.request(`/api/jobs/photo/${encodeURIComponent(photoJobId)}/commit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: user.cookie },
      body: JSON.stringify({ targetStatus: 'owned', async: true, archiveAfterCommit: true })
    });
    expect(commitRes.status).toBe(200);
    const commitBody = (await commitRes.json()) as { queued: boolean; commitJob: { id: string } };
    expect(commitBody.queued).toBe(true);
    expect(appCtx.repos.jobRepo.findJobById(photoJobId)!.archived_at).not.toBeNull();

    const cancelCommitRes = await appCtx.app.request(`/api/jobs/${encodeURIComponent(commitBody.commitJob.id)}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: user.cookie },
      body: JSON.stringify({ mode: 'discard' })
    });
    expect(cancelCommitRes.status).toBe(200);
    expect(appCtx.repos.jobRepo.findJobById(commitBody.commitJob.id)!.status).toBe('cancelled');
    // Le lot photo parent est restauré (désarchivé) et seul le livre manuel créé plus tôt est présent (1)
    expect(appCtx.repos.jobRepo.findJobById(photoJobId)!.archived_at).toBeNull();
    expect(countHouseholdBooks(user.libraryId)).toBe(1);
  });

  it('Livre créé manuellement avec un ISBN inconnu est retrouvé automatiquement par le CRON nocturne dès parution BnF', async () => {
    let bnfPublished = false;
    const dynamicIsbn = '9782999994324';
    const dynamicConnectors: BibliographicConnectors = {
      bnf: {
        async lookupByIsbn(isbn13) {
          if (bnfPublished && isbn13 === dynamicIsbn) {
            return {
              source: 'bnf',
              isbn13,
              title: 'Sortie Officielle 2026',
              seriesName: 'Nouvelle Série',
              seriesLinkKind: 'marc_ensemble_460',
              volumeNumber: '1',
              authors: ['Scénariste Test'],
              scriptwriters: [],
              illustrators: [],
              publisher: 'Dupuis',
              rawSubjects: ['Bandes dessinées']
            };
          }
          return null;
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

    const db2 = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db2, MIGRATIONS_DIR);
    try {
      const config = loadServerConfig({
        NODE_ENV: 'test',
        ADMIN_EMAIL: 'admin@biblio.test',
        COVERS_DIR: tmpCoversDir,
        CRON_ENABLED: 'false'
      });
      const dynApp = createApp({
        db: db2,
        config,
        connectors: dynamicConnectors,
        coverFetchImpl: (async () => new Response(null, { status: 404 })) as typeof fetch
      });
      const user = await registerUser(dynApp.app, 'unknown-isbn@biblio.test');

      // 1. Création manuelle via UnknownIsbnModal (ISBN inconnu des bases à J0)
      const createRes = await dynApp.app.request('/api/books/manual', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: user.cookie },
        body: JSON.stringify({
          isbn13: dynamicIsbn,
          title: 'Sortie Officielle 2026',
          authors: ['Scénariste Test'],
          mainCategory: 'BD',
          ownershipStatus: 'owned'
        })
      });
      expect(createRes.status).toBe(201);
      const created = ((await createRes.json()) as { book: { id: string; primaryIsbn13: string | null } }).book;
      expect(created.primaryIsbn13).toBe(dynamicIsbn);

      // 2. Plus tard, le livre paraît à la BnF -> la passe CRON nocturne le retrouve immédiatement par son ISBN !
      bnfPublished = true;
      const report = await dynApp.services.manualBookMatchService.runCatchupPass({ limit: 10 });
      expect(report.checkedCount).toBe(1);
      expect(report.foundCount).toBe(1);

      const pendingMatches = await dynApp.app.request('/api/library/manual-matches', {
        headers: { cookie: user.cookie }
      });
      expect(pendingMatches.status).toBe(200);
      const pendingJson = (await pendingMatches.json()) as {
        matches: Array<{ manualBook?: { id: string }; candidate?: { isbn13: string } }>;
      };
      expect(
        pendingJson.matches.some(
          (m) => m.manualBook?.id === created.id && m.candidate?.isbn13 === dynamicIsbn
        )
      ).toBe(true);
    } finally {
      db2.close();
    }
  });

  it('photo_ocr annulé en cours d’analyse avec keep_processed conserve les livres déjà analysés et s’arrête proprement', async () => {
    let photoJobId = '';
    let appCtxRef: ReturnType<typeof createApp> | null = null;

    const appCtx = buildApp({
      onBnfLookup: (isbn13) => {
        // Quand la 2e tranche commence à être résolue, l'utilisateur clique « Arrêter et afficher les 1 déjà analysés »
        if (isbn13 === '9782871293521' && photoJobId && appCtxRef) {
          appCtxRef.worker.requestCancelJob(photoJobId, 'keep_processed');
        }
      }
    });
    appCtxRef = appCtx;

    const user = await registerUser(appCtx.app, 'photo-keep@biblio.test');
    const createPhoto = await appCtx.app.request('/api/jobs/photo', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: user.cookie },
      body: JSON.stringify({ mode: 'shelf', imageDataUrl: TINY_PNG_DATA_URL, mimeType: 'image/png' })
    });
    expect(createPhoto.status).toBe(201);
    photoJobId = ((await createPhoto.json()) as { job: { id: string } }).job.id;

    await appCtx.worker.processNextJob(['photo_ocr']);
    const afterOcr = appCtx.repos.jobRepo.findJobById(photoJobId)!;
    expect(afterOcr.status).toBe('done');
    const res = JSON.parse(afterOcr.result_json || '{}') as {
      stoppedEarly?: boolean;
      cancelMode?: string;
      items?: unknown[];
    };
    expect(res.stoppedEarly).toBe(true);
    expect(res.cancelMode).toBe('keep_processed');
    // Moins que les 3 tranches totales (arrêté coopérativement avant la 3e !) et au moins 1 conservée
    expect((res.items ?? []).length).toBeGreaterThanOrEqual(1);
    expect((res.items ?? []).length).toBeLessThan(3);
  });
});

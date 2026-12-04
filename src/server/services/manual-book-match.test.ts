// src/server/services/manual-book-match.test.ts
// Tests d'intégration SQLite :memory: du rattrapage nocturne 60j des fiches manuelles (0 appel Google Books)
// et de la fusion atomique sans perte (états de lecture multi-membres, prêts, réservations cadeaux, nettoyage orphelin).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { loadServerConfig } from '../config';
import type { BibliographicConnectors, SourceCandidateRecord } from '../connectors/types';
import { applySqlMigrations } from '../db/migrator';
import { SqliteDatabaseAdapter } from '../db/sqlite.adapter';

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') || '';
  const m = raw.match(/biblio_session=([^;]+)/);
  if (!m) throw new Error('Cookie manquant');
  return `biblio_session=${m[1]}`;
}

const ASTERIX_T2_ISBN = '9782012101340';
const ASTERIX_T2_RECORD: SourceCandidateRecord = {
  source: 'bnf',
  isbn13: ASTERIX_T2_ISBN,
  title: "La Serpe d'or",
  seriesName: 'Astérix',
  volumeNumber: '2',
  authors: ['René Goscinny', 'Albert Uderzo'],
  scriptwriters: ['René Goscinny'],
  illustrators: ['Albert Uderzo'],
  publisher: 'Hachette',
  publishYear: '1962',
  pageCount: 48,
  language: 'fr',
  rawSubjects: ['Bandes dessinées']
};

describe('Rattrapage nocturne 60j & fusion atomique des fiches manuelles (v2.20.0)', () => {
  let db: SqliteDatabaseAdapter;
  let tmpCoversDir: string;
  let googleBooksCalls: number;
  let bnfSearchEnabled: boolean;
  let appCtx: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, path.resolve(process.cwd(), 'migrations'));
    tmpCoversDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-manual-match-'));
    googleBooksCalls = 0;
    bnfSearchEnabled = true;

    const mockConnectors: BibliographicConnectors = {
      bnf: {
        async lookupByIsbn(isbn13) {
          return isbn13 === ASTERIX_T2_ISBN ? ASTERIX_T2_RECORD : null;
        },
        async searchByEnsembleId() {
          return [];
        },
        async sampleByCollectionName() {
          return [];
        },
        async searchByTitleAndAuthor(title) {
          if (!bnfSearchEnabled) return [];
          const low = title.toLowerCase();
          if (low.includes('serpe') || low.includes('asterix') || low.includes('astérix')) {
            return [ASTERIX_T2_RECORD];
          }
          return [];
        }
      },
      sudoc: { async lookupByIsbn() { return null; } },
      inventaire: {
        async lookupByIsbn() { return null; },
        async fetchSeriesWorks() { return []; }
      },
      wikidata: {
        async lookupWorkByQid() { return null; },
        async fetchSeriesWorksByQid() { return []; }
      },
      googleBooks: {
        async lookupByIsbn() {
          googleBooksCalls++;
          return null;
        },
        async searchByText() {
          googleBooksCalls++;
          return [];
        },
        async searchByTitleAndAuthor() {
          googleBooksCalls++;
          return [];
        }
      },
      openLibrary: {
        async lookupByIsbn() { return null; },
        async searchByText() { return []; }
      }
    };

    const config = loadServerConfig({
      NODE_ENV: 'test',
      ADMIN_EMAIL: 'admin@example.com',
      COVERS_DIR: tmpCoversDir,
      CRON_ENABLED: 'false'
    });
    appCtx = createApp({
      db,
      config,
      connectors: mockConnectors,
      coverFetchImpl: async () => new Response(null, { status: 404 })
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpCoversDir, { recursive: true, force: true });
  });

  async function registerUser(email: string, username: string) {
    const res = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, username, password: 'Password123!', gdprAccepted: true })
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { profile: { user: { id: string }; library: { id: string } } };
    return { cookie: extractCookie(res), userId: body.profile.user.id, libraryId: body.profile.library.id };
  }

  it('trouve une fiche manuelle sans ISBN via sources gratuites (0 Google Books), respecte 60j & cooldown 7j, et fusionne sans perte', async () => {
    const admin = await registerUser('admin@example.com', 'AdminTest');
    const friend = await registerUser('ami@example.com', 'AmiTest');

    // 1. Créer une fiche manuelle sans ISBN (Astérix T.2 — La Serpe d'or) en wishlist
    const createRes = await appCtx.app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        title: "La Serpe d'or (ma saisie)",
        authors: ['Goscinny', 'Uderzo'],
        seriesName: 'Astérix',
        volumeNumber: 2,
        oneShot: false,
        expandSeries: false,
        isIntegral: false,
        includedVolumes: [],
        genres: ['BD'],
        ownershipStatus: 'wish'
      })
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { book: { id: string } };
    const manualBookId = created.book.id;

    // Ajouter un état de lecture perso + un prêt actif + une réservation cadeau anti-spoiler
    appCtx.repos.readingRepo.upsertReadingState({
      userId: admin.userId,
      bookId: manualBookId,
      status: 'read',
      rating: 5,
      notes: 'Super album souvenir',
      timestamp: new Date().toISOString()
    });
    appCtx.repos.socialRepo.createReservation(admin.libraryId, manualBookId, friend.userId, new Date().toISOString());

    // Créer une 2e fiche manuelle vieille de 65 jours (hors fenêtre 60 jours -> doit être ignorée)
    const oldRes = await appCtx.app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        title: "La Serpe d'or ancienne",
        authors: ['Goscinny'],
        seriesName: 'Astérix',
        volumeNumber: 2,
        oneShot: false,
        expandSeries: false,
        isIntegral: false,
        includedVolumes: [],
        genres: ['BD'],
        ownershipStatus: 'owned'
      })
    });
    const oldCreated = (await oldRes.json()) as { book: { id: string } };
    const sixtyFiveDaysAgo = new Date(Date.now() - 65 * 24 * 60 * 60 * 1000).toISOString();
    db.run('UPDATE books SET created_at = ? WHERE id = ?', [sixtyFiveDaysAgo, oldCreated.book.id]);

    // 2. Déclencher le rattrapage via la route maintenance Admin (0 appel Google Books garanti)
    const sweepRes = await appCtx.app.request('/api/admin/maintenance/manual_book_matches', {
      method: 'POST',
      headers: { Cookie: admin.cookie }
    });
    expect(sweepRes.status).toBe(200);
    const sweepBody = (await sweepRes.json()) as { ok: true; result: { checkedCount: number; foundCount: number } };
    expect(sweepBody.result.checkedCount).toBe(1);
    expect(sweepBody.result.foundCount).toBe(1);
    expect(googleBooksCalls).toBe(0);

    // 3. Vérifier GET /api/library/manual-matches
    const listRes = await appCtx.app.request('/api/library/manual-matches', {
      headers: { Cookie: admin.cookie }
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { matches: Array<{ manualBookId: string; candidate: { isbn13: string; title: string } }> };
    expect(listBody.matches).toHaveLength(1);
    expect(listBody.matches[0].manualBookId).toBe(manualBookId);
    expect(listBody.matches[0].candidate.isbn13).toBe(ASTERIX_T2_ISBN);

    // 4. Fusionner via POST /api/library/manual-matches/:bookId/merge (en choisissant de garder un titre perso Couche 3)
    const mergeRes = await appCtx.app.request(`/api/library/manual-matches/${manualBookId}/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        targetIsbn13: ASTERIX_T2_ISBN,
        overrides: { title: "La Serpe d'or (ma saisie)" }
      })
    });
    expect(mergeRes.status).toBe(200);
    const mergeBody = (await mergeRes.json()) as { oldBookId: string; book: { id: string; title: string; primaryIsbn13: string; ownershipStatus: string } };
    expect(mergeBody.oldBookId).toBe(manualBookId);
    expect(mergeBody.book.id).not.toBe(manualBookId);
    expect(mergeBody.book.primaryIsbn13).toBe(ASTERIX_T2_ISBN);
    expect(mergeBody.book.ownershipStatus).toBe('wish');
    expect(mergeBody.book.title).toBe("La Serpe d'or (ma saisie)");

    // L'ancienne fiche manuelle orpheline a bien été supprimée (zéro doublon)
    expect(appCtx.repos.catalogRepo.findBookById(manualBookId)).toBeNull();

    // L'état de lecture perso et la réservation cadeau anti-spoiler ont été transférés sans perte !
    const transferredReading = appCtx.repos.readingRepo.findByUserAndBook(admin.userId, mergeBody.book.id);
    expect(transferredReading?.status).toBe('read');
    expect(transferredReading?.rating).toBe(5);
    expect(transferredReading?.notes).toBe('Super album souvenir');

    const transferredRes = appCtx.repos.socialRepo.findReservation(admin.libraryId, mergeBody.book.id);
    expect(transferredRes?.reserved_by_user_id).toBe(friend.userId);
    expect(appCtx.repos.socialRepo.findReservation(admin.libraryId, manualBookId)).toBeNull();

    // Plus aucune suggestion en attente
    const afterRes = await appCtx.app.request('/api/library/manual-matches', {
      headers: { Cookie: admin.cookie }
    });
    const afterBody = (await afterRes.json()) as { matches: unknown[] };
    expect(afterBody.matches).toHaveLength(0);
  });

  it('blackliste un ISBN rejeté, respecte mute et ne consomme jamais Google Books même en échec', async () => {
    const user = await registerUser('user@example.com', 'UserTest');

    const createRes = await appCtx.app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
      body: JSON.stringify({
        title: "La Serpe d'or",
        authors: ['Goscinny'],
        seriesName: 'Astérix',
        volumeNumber: 2,
        oneShot: false,
        expandSeries: false,
        isIntegral: false,
        includedVolumes: [],
        genres: ['BD'],
        ownershipStatus: 'owned'
      })
    });
    const { book } = (await createRes.json()) as { book: { id: string } };

    // 1er passage -> trouve Astérix T2
    const pass1 = await appCtx.services.manualBookMatchService.runCatchupPass({ force: true });
    expect(pass1.foundCount).toBe(1);
    expect(googleBooksCalls).toBe(0);

    // Utilisateur clique "Ce n'est pas le bon livre" -> ISBN blacklisté
    const rejRes = await appCtx.app.request(`/api/library/manual-matches/${book.id}/reject`, {
      method: 'POST',
      headers: { Cookie: user.cookie }
    });
    expect(rejRes.status).toBe(200);

    // Sans force (cooldown 7j) -> 0 livre vérifié
    const passCooldown = await appCtx.services.manualBookMatchService.runCatchupPass({ force: false });
    expect(passCooldown.checkedCount).toBe(0);

    // Avec force -> vérifie mais ne repropose JAMAIS l'ISBN rejeté et n'appelle JAMAIS Google Books
    const pass2 = await appCtx.services.manualBookMatchService.runCatchupPass({ force: true });
    expect(pass2.checkedCount).toBe(1);
    expect(pass2.foundCount).toBe(0);
    expect(googleBooksCalls).toBe(0);

    // Utilisateur clique "Ne plus rechercher" -> mute permanent
    const muteRes = await appCtx.app.request(`/api/library/manual-matches/${book.id}/mute`, {
      method: 'POST',
      headers: { Cookie: user.cookie }
    });
    expect(muteRes.status).toBe(200);

    // Même si BnF répond et même avec force, la fiche mutée n'est plus jamais interrogée
    const pass3 = await appCtx.services.manualBookMatchService.runCatchupPass({ force: true });
    expect(pass3.checkedCount).toBe(0);
    expect(googleBooksCalls).toBe(0);

    // Vérification aussi quand BnF ne trouve rien sur une nouvelle fiche : toujours 0 appel Google Books
    bnfSearchEnabled = false;
    await appCtx.app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
      body: JSON.stringify({
        title: 'Livre introuvable 2026',
        authors: ['Auteur Inconnu'],
        oneShot: true,
        expandSeries: false,
        isIntegral: false,
        includedVolumes: [],
        genres: ['Roman'],
        ownershipStatus: 'owned'
      })
    });
    const pass4 = await appCtx.services.manualBookMatchService.runCatchupPass({ force: true });
    expect(pass4.checkedCount).toBe(1);
    expect(pass4.foundCount).toBe(0);
    expect(googleBooksCalls).toBe(0);
  });
});

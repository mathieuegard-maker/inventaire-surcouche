// src/server/routes/household-activity.test.ts
// Tests d'intégration serveur pour le journal d'activité du foyer (`GET /api/me/activity`,
// traçabilité multi-membres, consolidation des lots, isolation foyers, garanties anti-spoiler / vie privée, purge 90j).

import { afterEach, describe, expect, it } from 'vitest';
import type { HouseholdActivityResponse } from '../../shared/types/domain.types';
import { createTestAppContext, registerTestUser } from '../test-helpers';

describe('Household Activity Log (/api/me/activity)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function seedCatalogBook(
    ctx: ReturnType<typeof createTestAppContext>,
    id: string,
    title: string,
    isbn13: string
  ): void {
    const now = new Date().toISOString();
    ctx.appCtx.repos.catalogRepo.upsertBookAutomatic({
      id,
      workCanonicalId: `work:${id}`,
      seriesId: null,
      title,
      normalizedTitle: title.toLowerCase(),
      volumeNumber: null,
      volumeLabel: null,
      sortOrder: null,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Hergé'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'Casterman',
      collectionName: null,
      publishYear: '1950',
      pageCount: 62,
      description: null,
      language: 'fr',
      mainCategory: 'BD',
      subgenres: [],
      coverKey: null,
      wikidataQid: null,
      inventaireUri: null,
      sourceOrigin: 'auto',
      now
    });
    ctx.appCtx.repos.catalogRepo.upsertBookEdition({
      isbn13,
      bookId: id,
      publisher: 'Casterman',
      collectionName: null,
      publishYear: '1950',
      pageCount: 62,
      coverKey: null,
      source: 'bnf',
      now
    });
  }

  it('enregistre et expose qui a effectué chaque action sur le foyer, avec filtres membre/catégorie et pagination', async () => {
    const ctx = createTestAppContext();
    cleanups.push(ctx.cleanup);
    const { app } = ctx.appCtx;

    // 1. Alice crée le foyer, Bob le rejoint via le code FAM-...
    const alice = await registerTestUser(app, { username: 'Alice', email: 'alice@example.com' });
    const bob = await registerTestUser(app, { username: 'Bob', email: 'bob@example.com' });
    const outsider = await registerTestUser(app, { username: 'Charles', email: 'charles@example.com' });

    const aliceLib = ctx.appCtx.repos.libraryRepo.findLibraryById(alice.libraryId)!;
    const joinRes = await app.request('/api/social/family/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bob.cookie },
      body: JSON.stringify({ inviteCode: aliceLib.family_invite_code })
    });
    expect(joinRes.status).toBe(200);

    // 2. Seed de 3 livres dans le catalogue
    seedCatalogBook(ctx, 'bk_t1', 'Tintin au Tibet', '9782203001190');
    seedCatalogBook(ctx, 'bk_t2', 'Les Bijoux de la Castafiore', '9782203001206');
    seedCatalogBook(ctx, 'bk_t3', 'Vol 714 pour Sydney', '9782203001213');

    // 3. Alice marque 1 livre en possédé
    const resAdd1 = await app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ bookIds: ['bk_t1'], status: 'owned' })
    });
    expect(resAdd1.status).toBe(200);

    // 4. Bob ajoute 2 livres en lot (doit créer 1 seul événement batch consolidé, pas 2)
    const resBatch = await app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bob.cookie },
      body: JSON.stringify({ bookIds: ['bk_t2', 'bk_t3'], status: 'wish' })
    });
    expect(resBatch.status).toBe(200);

    // 5. Bob prête Tintin au Tibet à Lucas, puis Alice marque le prêt rendu
    const resLend = await app.request('/api/loans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bob.cookie },
      body: JSON.stringify({ bookIds: ['bk_t1'], borrowerName: 'Lucas' })
    });
    expect(resLend.status).toBe(201);

    const resReturn = await app.request('/api/loans/return', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ bookIds: ['bk_t1'] })
    });
    expect(resReturn.status).toBe(200);

    // 6. Alice modifie la fiche d'un livre
    const resEdit = await app.request('/api/library/books/bk_t1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ publisher: 'Casterman Historique' })
    });
    expect(resEdit.status).toBe(200);

    // 7. Lecture globale côté Alice : doit voir les 6 événements dans l'ordre anti-chronologique
    const feedRes = await app.request('/api/me/activity?limit=10', {
      headers: { Cookie: alice.cookie }
    });
    expect(feedRes.status).toBe(200);
    expect(feedRes.headers.get('cache-control')).toBe('no-store');
    const feed = (await feedRes.json()) as HouseholdActivityResponse;
    expect(feed.ok).toBe(true);
    expect(feed.total).toBe(6);
    expect(feed.hasMore).toBe(false);
    expect(feed.members.map((m) => m.username)).toEqual(['Alice', 'Bob']);

    expect(feed.events.map((e) => [e.actionType, e.actorUsername])).toEqual([
      ['book_edited', 'Alice'],
      ['loan_returned', 'Alice'],
      ['loan_created', 'Bob'],
      ['books_batch_status', 'Bob'],
      ['book_added_owned', 'Alice'],
      ['member_joined', 'Bob']
    ]);

    // Vérifie la consolidation du lot (count = 2) avec le détail des livres ajoutés (details.items) et la cible cliquable pour le livre unique
    const batchEvent = feed.events.find((e) => e.actionType === 'books_batch_status')!;
    expect(batchEvent.targetType).toBe('batch');
    expect(batchEvent.details.count).toBe(2);
    expect(batchEvent.details.status).toBe('wish');
    expect(batchEvent.details.items).toEqual([
      { id: 'bk_t2', title: 'Les Bijoux de la Castafiore', kind: 'book' },
      { id: 'bk_t3', title: 'Vol 714 pour Sydney', kind: 'book' }
    ]);

    const editEvent = feed.events.find((e) => e.actionType === 'book_edited')!;
    expect(editEvent.details.fields).toEqual(['publisher']);

    const singleAdd = feed.events.find((e) => e.actionType === 'book_added_owned')!;
    expect(singleAdd.targetType).toBe('book');
    expect(singleAdd.targetId).toBe('bk_t1');
    expect(singleAdd.targetLabel).toBe('Tintin au Tibet');

    // 8. Filtre par membre (Bob uniquement)
    const bobOnlyRes = await app.request(`/api/me/activity?actorUserId=${encodeURIComponent(bob.userId)}`, {
      headers: { Cookie: alice.cookie }
    });
    const bobOnly = (await bobOnlyRes.json()) as HouseholdActivityResponse;
    expect(bobOnly.total).toBe(3);
    expect(bobOnly.events.every((e) => e.actorUserId === bob.userId)).toBe(true);

    // 9. Filtre par catégorie ('loans')
    const loansOnlyRes = await app.request('/api/me/activity?category=loans', {
      headers: { Cookie: bob.cookie }
    });
    const loansOnly = (await loansOnlyRes.json()) as HouseholdActivityResponse;
    expect(loansOnly.total).toBe(2);
    expect(loansOnly.events.map((e) => e.actionType)).toEqual(['loan_returned', 'loan_created']);

    // 10. Pagination (limit=2, offset=2)
    const page2Res = await app.request('/api/me/activity?limit=2&offset=2', {
      headers: { Cookie: alice.cookie }
    });
    const page2 = (await page2Res.json()) as HouseholdActivityResponse;
    expect(page2.events).toHaveLength(2);
    expect(page2.total).toBe(6);
    expect(page2.hasMore).toBe(true);

    // 11. Isolation stricte entre foyers : Charles (outsider) ne voit rien du foyer d'Alice & Bob
    const outsiderRes = await app.request('/api/me/activity', {
      headers: { Cookie: outsider.cookie }
    });
    const outsiderFeed = (await outsiderRes.json()) as HouseholdActivityResponse;
    expect(outsiderFeed.total).toBe(0);
    expect(outsiderFeed.events).toEqual([]);
  });

  it('garantit la confidentialité : JAMAIS d’événement pour les réservations cadeaux anti-spoiler ni les états de lecture personnels', async () => {
    const ctx = createTestAppContext();
    cleanups.push(ctx.cleanup);
    const { app } = ctx.appCtx;

    const owner = await registerTestUser(app, { username: 'Mathieu', email: 'mathieu@example.com' });
    const friend = await registerTestUser(app, { username: 'Sophie', email: 'sophie@example.com' });

    seedCatalogBook(ctx, 'bk_gift', 'Blacksad T1', '9782205049657');

    // Mathieu ajoute Blacksad à sa liste d'envies (1 événement légitime)
    await app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ bookIds: ['bk_gift'], status: 'wish' })
    });

    // Mathieu note son statut de lecture personnel & commentaire privé
    const readingRes = await app.request('/api/reading/bk_gift', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ status: 'read', rating: 5, notes: 'Note strictement privée' })
    });
    expect(readingRes.status).toBe(200);

    // Sophie réserve secrètement le cadeau sur la wishlist partagée de Mathieu
    const ownerLib = ctx.appCtx.repos.libraryRepo.findLibraryById(owner.libraryId)!;
    const reserveRes = await app.request(`/api/social/share/${ownerLib.friend_share_token}/reserve/bk_gift`, {
      method: 'POST',
      headers: { Cookie: friend.cookie }
    });
    expect(reserveRes.status).toBe(201);

    // Vérification : le journal de Mathieu ne contient QUE l'ajout en envie (0 fuite lecture, 0 fuite cadeau)
    const feedRes = await app.request('/api/me/activity', {
      headers: { Cookie: owner.cookie }
    });
    const feed = (await feedRes.json()) as HouseholdActivityResponse;
    expect(feed.total).toBe(1);
    expect(feed.events[0].actionType).toBe('book_added_wish');
    expect(JSON.stringify(feed)).not.toContain('Sophie');
    expect(JSON.stringify(feed)).not.toContain('strictement privée');
  });

  it('applique la purge de rétention (90 jours + plafond par foyer)', async () => {
    const ctx = createTestAppContext();
    cleanups.push(ctx.cleanup);
    const { app } = ctx.appCtx;
    const activityService = ctx.appCtx.services.householdActivityService;

    const user = await registerTestUser(app, { username: 'Claire', email: 'claire@example.com' });
    const now = new Date('2026-12-06T12:00:00.000Z');
    const oldDate = new Date(now.getTime() - 95 * 24 * 60 * 60 * 1000).toISOString();
    const recentDate = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000).toISOString();

    // 1 événement expiré (> 90j) + 5 événements récents
    activityService.record({
      libraryId: user.libraryId,
      actorUserId: user.userId,
      actionType: 'book_added_owned',
      category: 'books',
      targetType: 'book',
      targetId: 'old_1',
      targetLabel: 'Ancien livre',
      now: oldDate
    });

    for (let i = 1; i <= 5; i++) {
      activityService.record({
        libraryId: user.libraryId,
        actorUserId: user.userId,
        actionType: 'book_added_owned',
        category: 'books',
        targetType: 'book',
        targetId: `rec_${i}`,
        targetLabel: `Livre récent ${i}`,
        now: recentDate
      });
    }

    // Purge à 90j avec plafond test de 3 par foyer -> 1 expiré + 2 en excédent supprimés, 3 restants
    const report = activityService.runRetentionCleanup(now, 90, 3);
    expect(report.purgedByAge).toBe(1);
    expect(report.trimmedExcess).toBe(2);
    expect(report.totalDeleted).toBe(3);

    const remaining = activityService.listActivity(user.libraryId, { limit: 20 });
    expect(remaining.total).toBe(3);
    expect(remaining.events.every((e) => e.targetId !== 'old_1')).toBe(true);
  });

  it('enrichit les événements en lot (prêts/retours multi-livres, genres en lot) avec details.items cliquables', async () => {
    const ctx = createTestAppContext();
    cleanups.push(ctx.cleanup);
    const { app } = ctx.appCtx;

    const owner = await registerTestUser(app, { username: 'Nadia', email: 'nadia@example.com' });
    seedCatalogBook(ctx, 'bk_m1', 'Astérix le Gaulois', '9782012101333');
    seedCatalogBook(ctx, 'bk_m2', 'La Serpe d’or', '9782012101340');

    // Ajout en lot (2 livres) en collection
    const addRes = await app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ bookIds: ['bk_m1', 'bk_m2'], status: 'owned' })
    });
    expect(addRes.status).toBe(200);

    // Mise à jour des genres en lot sur les 2 ouvrages
    const genresRes = await app.request('/api/library/books/batch-genres', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({
        bookIds: ['bk_m1', 'bk_m2'],
        mainCategory: 'BD',
        genres: ['Humour', 'Aventure'],
        genresMode: 'replace'
      })
    });
    expect(genresRes.status).toBe(200);

    // Prêt multi-livres puis retour multi-livres
    const lendRes = await app.request('/api/loans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ bookIds: ['bk_m1', 'bk_m2'], borrowerName: 'Marc' })
    });
    expect(lendRes.status).toBe(201);

    const returnRes = await app.request('/api/loans/return', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ bookIds: ['bk_m1', 'bk_m2'] })
    });
    expect(returnRes.status).toBe(200);

    const feedRes = await app.request('/api/me/activity?limit=10', {
      headers: { Cookie: owner.cookie }
    });
    expect(feedRes.status).toBe(200);
    const feed = (await feedRes.json()) as HouseholdActivityResponse;

    const expectedItems = [
      { id: 'bk_m1', title: 'Astérix le Gaulois', kind: 'book' },
      { id: 'bk_m2', title: 'La Serpe d’or', kind: 'book' }
    ];

    const ownedBatch = feed.events.find((e) => e.actionType === 'books_batch_status')!;
    expect(ownedBatch.details.status).toBe('owned');
    expect(ownedBatch.details.count).toBe(2);
    expect(ownedBatch.details.items).toEqual(expectedItems);

    const genresEvent = feed.events.find((e) => e.actionType === 'books_batch_genres')!;
    expect(genresEvent.details.mainCategory).toBe('BD');
    expect(genresEvent.details.genres).toEqual(['Humour', 'Aventure']);
    expect(genresEvent.details.items).toEqual(expectedItems);

    const lendEvent = feed.events.find((e) => e.actionType === 'loan_created')!;
    expect(lendEvent.details.count).toBe(2);
    expect(lendEvent.details.borrowerName).toBe('Marc');
    expect(lendEvent.details.items).toEqual(expectedItems);

    const returnEvent = feed.events.find((e) => e.actionType === 'loan_returned')!;
    expect(returnEvent.details.count).toBe(2);
    expect(returnEvent.details.items).toEqual(expectedItems);
  });
});

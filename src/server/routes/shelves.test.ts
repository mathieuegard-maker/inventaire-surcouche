// src/server/routes/shelves.test.ts
// Tests d'intégration serveur pour le système d'étagères hiérarchiques du foyer (`migrations/0019_shelves.sql`).

import { afterEach, describe, expect, it } from 'vitest';
import type { LibraryShelvesPayload, ShelfItem } from '../../shared/types/domain.types';
import { createTestAppContext, registerTestUser } from '../test-helpers';

describe('Household Shelves API (/api/library/shelves)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function seedBook(
    ctx: ReturnType<typeof createTestAppContext>,
    params: { id: string; title: string; isbn13: string; seriesId?: string | null; volumeNumber?: number | null }
  ): void {
    const now = new Date().toISOString();
    ctx.appCtx.repos.catalogRepo.upsertBookAutomatic({
      id: params.id,
      workCanonicalId: `work:${params.id}`,
      seriesId: params.seriesId ?? null,
      title: params.title,
      normalizedTitle: params.title.toLowerCase(),
      volumeNumber: params.volumeNumber ?? null,
      volumeLabel: params.volumeNumber ? String(params.volumeNumber) : null,
      sortOrder: params.volumeNumber ?? null,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Hergé'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'Casterman',
      collectionName: null,
      publishYear: '1960',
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
      isbn13: params.isbn13,
      bookId: params.id,
      publisher: 'Casterman',
      collectionName: null,
      publishYear: '1960',
      pageCount: 62,
      coverKey: null,
      source: 'bnf',
      now
    });
  }

  function seedSeries(ctx: ReturnType<typeof createTestAppContext>, id: string, name: string): void {
    const now = new Date().toISOString();
    ctx.appCtx.repos.catalogRepo.createSeries({
      id,
      franchiseId: null,
      canonicalName: name,
      normalizedKey: name.toLowerCase(),
      editionSignature: '',
      aliases: [],
      primaryAuthors: ['Hergé'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });
  }

  it('gère la config 1→3 niveaux, l’arbre CRUD, les cycles, la suppression sécurisée et la réduction de profondeur', async () => {
    const ctx = createTestAppContext();
    cleanups.push(ctx.cleanup);
    const { app } = ctx.appCtx;

    const alice = await registerTestUser(app, { username: 'Alice', email: 'alice@example.com' });
    seedBook(ctx, { id: 'bk1', title: 'Tintin 1', isbn13: '9782203001015' });
    await app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ bookIds: ['bk1'], status: 'owned' })
    });

    // 1. Config par défaut : Pièce / Bibliothèque / Étagère
    const getInit = await app.request('/api/library/shelves', { headers: { Cookie: alice.cookie } });
    expect(getInit.status).toBe(200);
    const initBody = (await getInit.json()) as { ok: true } & LibraryShelvesPayload;
    expect(initBody.levelLabels).toEqual(['Pièce', 'Bibliothèque', 'Étagère']);
    expect(initBody.shelves).toEqual([]);
    expect(initBody.unassignedBooksCount).toBe(1);

    // 2. Personnalisation des 3 niveaux
    const cfgRes = await app.request('/api/library/shelves/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ levelLabels: ['Zone', 'Meuble', 'Rayon'] })
    });
    expect(cfgRes.status).toBe(200);
    const cfgBody = (await cfgRes.json()) as { ok: true } & LibraryShelvesPayload;
    expect(cfgBody.levelLabels).toEqual(['Zone', 'Meuble', 'Rayon']);

    // 3. Création 3 niveaux (Salon > Billy > Haut)
    const createNode = async (name: string, parentId?: string | null) => {
      const res = await app.request('/api/library/shelves', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({ name, parentId: parentId ?? null })
      });
      return res;
    };

    const salonRes = await createNode('Salon');
    expect(salonRes.status).toBe(201);
    const salon = ((await salonRes.json()) as { shelf: ShelfItem }).shelf;
    expect(salon.level).toBe(1);

    // Doublon refusé (insensible à la casse)
    const dupRes = await createNode('salon');
    expect(dupRes.status).toBe(409);

    const billyRes = await createNode('Billy', salon.id);
    const billy = ((await billyRes.json()) as { shelf: ShelfItem }).shelf;
    expect(billy.level).toBe(2);

    const hautRes = await createNode('Haut', billy.id);
    const haut = ((await hautRes.json()) as { shelf: ShelfItem }).shelf;
    expect(haut.level).toBe(3);

    // Profondeur > 3 refusée
    const tooDeepRes = await createNode('Sous-rayon', haut.id);
    expect(tooDeepRes.status).toBe(400);

    // Cycle refusé (déplacer Salon dans Billy)
    const cycleRes = await app.request(`/api/library/shelves/${salon.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ parentId: billy.id })
    });
    expect(cycleRes.status).toBe(400);

    // 4. Assignation au livre bk1 sur niveau 3
    const assignRes = await app.request('/api/library/shelves/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ bookIds: ['bk1'], shelfId: haut.id })
    });
    expect(assignRes.status).toBe(200);

    // 5. Réinitialisation des surcharges Couche 3 NE DOIT PAS effacer shelf_id
    const resetRes = await app.request('/api/library/books/bk1/overrides', {
      method: 'DELETE',
      headers: { Cookie: alice.cookie }
    });
    expect(resetRes.status).toBe(200);
    const pullAfterReset = (await (
      await app.request('/api/sync/pull', { headers: { Cookie: alice.cookie } })
    ).json()) as { books: Array<{ id: string; shelfId: string | null }> };
    expect(pullAfterReset.books.find((b) => b.id === 'bk1')?.shelfId).toBe(haut.id);

    // 6. Réduction 3 -> 2 niveaux refusée si mode='reject'
    const shrinkReject = await app.request('/api/library/shelves/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ levelLabels: ['Zone', 'Meuble'], overflowMode: 'reject' })
    });
    expect(shrinkReject.status).toBe(409);

    // Réduction 3 -> 2 avec mode='promote' : remonte bk1 sur Billy et supprime Haut
    const shrinkPromote = await app.request('/api/library/shelves/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ levelLabels: ['Zone', 'Meuble'], overflowMode: 'promote' })
    });
    expect(shrinkPromote.status).toBe(200);
    const promoteBody = (await shrinkPromote.json()) as { ok: true } & LibraryShelvesPayload;
    expect(promoteBody.shelves.find((s) => s.id === haut.id)).toBeUndefined();
    expect(promoteBody.shelves.find((s) => s.id === billy.id)?.directBooksCount).toBe(1);

    // 7. Suppression de Billy avec move vers Bureau
    const bureauRes = await createNode('Bureau');
    const bureau = ((await bureauRes.json()) as { shelf: ShelfItem }).shelf;
    const delMoveRes = await app.request(`/api/library/shelves/${billy.id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ mode: 'move', targetShelfId: bureau.id })
    });
    expect(delMoveRes.status).toBe(200);
    const delBody = (await delMoveRes.json()) as { ok: true } & LibraryShelvesPayload;
    expect(delBody.shelves.find((s) => s.id === bureau.id)?.directBooksCount).toBe(1);
  });

  it('partage les étagères dans le foyer, range toute une série (possédés uniquement), isole entre foyers, masque en partage social, sync LWW & export', async () => {
    const ctx = createTestAppContext();
    cleanups.push(ctx.cleanup);
    const { app } = ctx.appCtx;

    const alice = await registerTestUser(app, { username: 'Alice', email: 'alice2@example.com' });
    const bob = await registerTestUser(app, { username: 'Bob', email: 'bob2@example.com' });
    const outsider = await registerTestUser(app, { username: 'Eve', email: 'eve2@example.com' });

    const aliceLib = ctx.appCtx.repos.libraryRepo.findLibraryById(alice.libraryId)!;
    await app.request('/api/social/family/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bob.cookie },
      body: JSON.stringify({ inviteCode: aliceLib.family_invite_code })
    });

    seedSeries(ctx, 'ser_tintin', 'Tintin');
    seedBook(ctx, { id: 't1', title: 'Tintin T1', isbn13: '9782203001022', seriesId: 'ser_tintin', volumeNumber: 1 });
    seedBook(ctx, { id: 't2', title: 'Tintin T2', isbn13: '9782203001039', seriesId: 'ser_tintin', volumeNumber: 2 });
    seedBook(ctx, { id: 't3', title: 'Tintin T3', isbn13: '9782203001046', seriesId: 'ser_tintin', volumeNumber: 3 });

    await app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ bookIds: ['t1', 't2'], status: 'owned' })
    });
    await app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ bookIds: ['t3'], status: 'wish' })
    });

    // Bob (même foyer) crée l'étagère Salon > BD
    const salonRes = await app.request('/api/library/shelves', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bob.cookie },
      body: JSON.stringify({ name: 'Salon' })
    });
    const salon = ((await salonRes.json()) as { shelf: ShelfItem }).shelf;

    const bdRes = await app.request('/api/library/shelves', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bob.cookie },
      body: JSON.stringify({ name: 'BD', parentId: salon.id })
    });
    const bd = ((await bdRes.json()) as { shelf: ShelfItem }).shelf;

    // Rangement de toute la série d'un coup : seuls t1 et t2 (possédés) doivent être rangés, t3 (wishlist) ignoré
    const batchSeriesRes = await app.request('/api/library/shelves/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ seriesIds: ['ser_tintin'], shelfId: bd.id })
    });
    expect(batchSeriesRes.status).toBe(200);
    const batchBody = (await batchSeriesRes.json()) as { updatedCount: number; updatedBookIds: string[] };
    expect(batchBody.updatedCount).toBe(2);

    const pullBob = (await (
      await app.request('/api/sync/pull', { headers: { Cookie: bob.cookie } })
    ).json()) as { books: Array<{ id: string; shelfId: string | null }>; shelves: ShelfItem[] };
    expect(pullBob.books.find((b) => b.id === 't1')?.shelfId).toBe(bd.id);
    expect(pullBob.books.find((b) => b.id === 't2')?.shelfId).toBe(bd.id);
    expect(pullBob.books.find((b) => b.id === 't3')?.shelfId).toBeNull();
    expect(pullBob.shelves.length).toBe(2);

    // Isolation inter-foyers (IDOR) : Eve ne peut ni lire, ni modifier, ni supprimer l'étagère d'Alice/Bob
    const evePatch = await app.request(`/api/library/shelves/${bd.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: outsider.cookie },
      body: JSON.stringify({ name: 'Piraté' })
    });
    expect(evePatch.status).toBe(404);

    // Non-fuite sur vitrine publique /api/social/share/:token
    const shareRes = await app.request(`/api/social/share/${aliceLib.friend_share_token}`);
    expect(shareRes.status).toBe(200);
    const shareRaw = await shareRes.text();
    expect(shareRaw).not.toContain(bd.id);
    expect(shareRaw).not.toContain('shelfId');
    expect(shareRaw).not.toContain('Salon');

    // Sync offline SET_SHELF LWW : un timestamp plus ancien est ignoré
    const stalePush = await app.request('/api/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bob.cookie },
      body: JSON.stringify({
        operations: [
          {
            id: 'op_stale',
            op: 'SET_SHELF',
            bookId: 't1',
            shelfId: null,
            timestamp: '2020-01-01T00:00:00.000Z'
          }
        ]
      })
    });
    expect(stalePush.status).toBe(200);
    const staleBody = (await stalePush.json()) as { results: Array<{ applied: boolean; reason?: string }> };
    expect(staleBody.results[0].applied).toBe(false);
    expect(staleBody.results[0].reason).toBe('stale_timestamp');

    // Un timestamp plus récent est appliqué
    const freshPush = await app.request('/api/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bob.cookie },
      body: JSON.stringify({
        operations: [
          {
            id: 'op_fresh',
            op: 'SET_SHELF',
            bookId: 't1',
            shelfId: salon.id,
            timestamp: '2099-01-01T00:00:00.000Z'
          }
        ]
      })
    });
    expect(freshPush.status).toBe(200);
    const freshBody = (await freshPush.json()) as { results: Array<{ applied: boolean }> };
    expect(freshBody.results[0].applied).toBe(true);

    // Export CSV & JSON inclut l'emplacement
    const jsonExp = await app.request('/api/me/export?format=json', { headers: { Cookie: alice.cookie } });
    expect(jsonExp.status).toBe(200);
    const jsonData = (await jsonExp.json()) as {
      shelfLevelLabels: string[];
      books: Array<{ id: string; emplacement: string }>;
    };
    expect(jsonData.shelfLevelLabels).toEqual(['Pièce', 'Bibliothèque', 'Étagère']);
    expect(jsonData.books.find((b) => b.id === 't2')?.emplacement).toBe('Salon › BD');

    const csvExp = await app.request('/api/me/export?format=csv', { headers: { Cookie: alice.cookie } });
    expect(csvExp.status).toBe(200);
    const csvText = await csvExp.text();
    expect(csvText).toContain('Emplacement');
    expect(csvText).toContain('Salon › BD');
  });

  it('inclut aussi les livres privés manuels rattachés à une série lors d’un rangement de série entière', async () => {
    const ctx = createTestAppContext();
    cleanups.push(ctx.cleanup);
    const { app } = ctx.appCtx;

    const alice = await registerTestUser(app, { username: 'Alice', email: 'alice3@example.com' });
    const now = new Date().toISOString();
    ctx.appCtx.repos.catalogRepo.createSeries({
      id: 'ser_priv',
      franchiseId: null,
      canonicalName: 'Série Privée',
      normalizedKey: 'serie privee',
      editionSignature: '',
      aliases: [],
      primaryAuthors: ['Auteur X'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      privateLibraryId: alice.libraryId,
      now
    });
    ctx.appCtx.repos.catalogRepo.upsertBookAutomatic({
      id: 'bk_priv_1',
      workCanonicalId: 'work:bk_priv_1',
      seriesId: 'ser_priv',
      title: 'Tome Privé 1',
      normalizedTitle: 'tome prive 1',
      volumeNumber: 1,
      volumeLabel: '1',
      sortOrder: 1,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Auteur X'],
      scriptwriters: [],
      illustrators: [],
      publisher: null,
      collectionName: null,
      publishYear: '2025',
      pageCount: 48,
      description: null,
      language: 'fr',
      mainCategory: 'BD',
      subgenres: [],
      coverKey: null,
      wikidataQid: null,
      inventaireUri: null,
      sourceOrigin: 'manual',
      privateLibraryId: alice.libraryId,
      now
    });
    await app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ bookIds: ['bk_priv_1'], status: 'owned' })
    });

    const shelfRes = await app.request('/api/library/shelves', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ name: 'Bureau' })
    });
    const bureau = ((await shelfRes.json()) as { shelf: ShelfItem }).shelf;

    const batchRes = await app.request('/api/library/shelves/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ seriesIds: ['ser_priv'], shelfId: bureau.id })
    });
    expect(batchRes.status).toBe(200);
    const body = (await batchRes.json()) as { updatedCount: number; updatedBookIds: string[] };
    expect(body.updatedCount).toBe(1);
    expect(body.updatedBookIds).toEqual(['bk_priv_1']);
  });
});

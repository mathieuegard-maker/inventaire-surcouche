// src/server/routes/social-check-isbn.test.ts
// Tests d'intégration serveur pour GET /api/social/share/:token/check-isbn/:isbn
// (verdict cadeau, zéro fuite étagère/emprunteur/lecture, anti-spoiler propriétaire, lecture seule stricte).

import { afterEach, describe, expect, it } from 'vitest';
import type { SharedIsbnCheckPayload } from '../services/social.service';
import { createTestAppContext, registerTestUser } from '../test-helpers';

describe('GET /api/social/share/:token/check-isbn/:isbn', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function seedBook(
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
      isbn13,
      bookId: id,
      publisher: 'Casterman',
      collectionName: null,
      publishYear: '1960',
      pageCount: 62,
      coverKey: null,
      source: 'bnf',
      now
    });
  }

  it('vérifie possédé/prêté, wishlist/réservation anti-spoiler, non-possédé en lecture seule, sans aucune fuite privée', async () => {
    const ctx = createTestAppContext();
    cleanups.push(ctx.cleanup);
    const { app } = ctx.appCtx;

    const alice = await registerTestUser(app, { username: 'Alice', email: 'alice@example.com' });
    const bob = await registerTestUser(app, { username: 'Bob', email: 'bob@example.com' });
    const carol = await registerTestUser(app, { username: 'Carol', email: 'carol@example.com' });

    const aliceLib = ctx.appCtx.repos.libraryRepo.findLibraryById(alice.libraryId)!;
    const token = aliceLib.friend_share_token;

    seedBook(ctx, 'bk_owned', 'Tintin au Tibet', '9782203001190');
    seedBook(ctx, 'bk_wish', 'Objectif Lune', '9782203001152');
    seedBook(ctx, 'bk_other', 'On a marché sur la Lune', '9782203001169');

    // Alice possède bk_owned (rangé dans une étagère secrète + prêté à "JeanSecret" + note perso)
    await app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ bookIds: ['bk_owned'], status: 'owned' })
    });
    const shelfRes = await app.request('/api/library/shelves', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ name: 'PlacardSecret' })
    });
    const shelfId = ((await shelfRes.json()) as { shelf: { id: string } }).shelf.id;
    await app.request('/api/library/shelves/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ bookIds: ['bk_owned'], shelfId })
    });
    await app.request('/api/loans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ bookIds: ['bk_owned'], borrowerName: 'JeanSecret' })
    });
    await app.request('/api/reading/bk_owned', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ status: 'read', rating: 5, notes: 'NoteSuperPrivee' })
    });

    // Alice a bk_wish en wishlist
    await app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ bookIds: ['bk_wish'], status: 'wish' })
    });

    // 1. Bob scanne bk_owned : possédé + isLent=true, zéro fuite de données privées
    const ownedRes = await app.request(`/api/social/share/${token}/check-isbn/9782203001190`, {
      headers: { Cookie: bob.cookie }
    });
    expect(ownedRes.status).toBe(200);
    const ownedRaw = await ownedRes.text();
    expect(ownedRaw).not.toContain('PlacardSecret');
    expect(ownedRaw).not.toContain(shelfId);
    expect(ownedRaw).not.toContain('JeanSecret');
    expect(ownedRaw).not.toContain('NoteSuperPrivee');
    expect(ownedRaw).not.toContain('shelfId');
    const ownedBody = (JSON.parse(ownedRaw) as { result: SharedIsbnCheckPayload }).result;
    expect(ownedBody.found).toBe(true);
    expect(ownedBody.book?.ownershipStatus).toBe('owned');
    expect(ownedBody.book?.isLent).toBe(true);

    // 2. Bob scanne bk_wish -> available, réserve -> reserved_by_me, Carol voit reserved_by_other, Alice voit null (anti-spoiler)
    const wishBefore = (
      (await (
        await app.request(`/api/social/share/${token}/check-isbn/9782203001152`, {
          headers: { Cookie: bob.cookie }
        })
      ).json()) as { result: SharedIsbnCheckPayload }
    ).result;
    expect(wishBefore.book?.ownershipStatus).toBe('wish');
    expect(wishBefore.book?.giftReservation).toBe('available');

    const resGift = await app.request(`/api/social/share/${token}/reserve/bk_wish`, {
      method: 'POST',
      headers: { Cookie: bob.cookie }
    });
    expect(resGift.status).toBe(201);

    const wishBob = (
      (await (
        await app.request(`/api/social/share/${token}/check-isbn/9782203001152`, {
          headers: { Cookie: bob.cookie }
        })
      ).json()) as { result: SharedIsbnCheckPayload }
    ).result;
    expect(wishBob.book?.giftReservation).toBe('reserved_by_me');

    const wishCarol = (
      (await (
        await app.request(`/api/social/share/${token}/check-isbn/9782203001152`, {
          headers: { Cookie: carol.cookie }
        })
      ).json()) as { result: SharedIsbnCheckPayload }
    ).result;
    expect(wishCarol.book?.giftReservation).toBe('reserved_by_other');

    const wishAlice = (
      (await (
        await app.request(`/api/social/share/${token}/check-isbn/9782203001152`, {
          headers: { Cookie: alice.cookie }
        })
      ).json()) as { result: SharedIsbnCheckPayload }
    ).result;
    expect(wishAlice.isOwnLibrary).toBe(true);
    expect(wishAlice.book?.giftReservation).toBeNull();

    // 3. Bob scanne bk_other : none, et rien n'est ajouté dans la bibliothèque d'Alice
    const otherRes = (
      (await (
        await app.request(`/api/social/share/${token}/check-isbn/9782203001169`, {
          headers: { Cookie: bob.cookie }
        })
      ).json()) as { result: SharedIsbnCheckPayload }
    ).result;
    expect(otherRes.found).toBe(true);
    expect(otherRes.book?.ownershipStatus).toBe('none');
    expect(ctx.appCtx.repos.libraryRepo.findLibraryBook(alice.libraryId, 'bk_other')).toBeNull();

    // 4. ISBN invalide -> 400, token révoqué/inconnu -> 404
    const badIsbn = await app.request(`/api/social/share/${token}/check-isbn/123`);
    expect(badIsbn.status).toBe(400);
    const badToken = await app.request('/api/social/share/PUB-000000000000000000000000/check-isbn/9782203001190');
    expect(badToken.status).toBe(404);
  });
});

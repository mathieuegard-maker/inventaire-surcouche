// src/server/routes/social-stats-admin.test.ts
// Tests d'intégration Jalon 7 sur SQLite :memory: :
// 1. Social Amis + Réservation Cadeau anti-spoiler (aucune fuite vers le foyer propriétaire, purge auto au passage 'owned')
// 2. Partage Foyer (join + révocation immédiate sur régénération de code)
// 3. Statistiques & Exports CSV (BOM UTF-8) / JSON
// 4. Console Admin (403 non-admin, Catalogue Maître Couche 2 locked_fields résistant aux robots, RAZ quota IA, maintenance)

import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabaseAdapter } from '../db/sqlite.adapter';
import { applySqlMigrations } from '../db/migrator';
import { loadServerConfig } from '../config';
import { createApp } from '../app';

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

describe('Jalon 7 — Social anti-spoiler, Statistiques/Export & Administration Couche 2', () => {
  let db: SqliteDatabaseAdapter;
  let ctx: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, path.resolve(process.cwd(), 'migrations'));
    const config = loadServerConfig({
      NODE_ENV: 'test',
      ADMIN_EMAIL: 'admin@biblio.test',
      JWT_SECRET: 'test-secret-jalon7',
      CRON_ENABLED: 'false'
    });
    ctx = createApp({ db, config });
  });

  afterEach(() => {
    db.close();
  });

  async function registerUser(username: string, email: string, password = 'Password123!') {
    const res = await ctx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, email, password, gdprAccepted: true })
    });
    expect(res.status).toBe(201);
    const cookie = extractCookie(res);
    const body = (await res.json()) as {
      ok: true;
      profile: {
        user: { id: string; username: string; isAdmin: boolean };
        library: { id: string; familyInviteCode: string; friendShareToken: string };
      };
    };
    return { cookie, profile: body.profile };
  }

  async function createManualBook(
    cookie: string,
    input: {
      title: string;
      authors?: string[];
      scriptwriters?: string[];
      mainCategory?: string;
      ownershipStatus: 'owned' | 'wish';
      pageCount?: number;
      seriesName?: string;
      volumeNumber?: number;
    }
  ) {
    const res = await ctx.app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        title: input.title,
        authors: input.authors ?? ['Auteur Test'],
        scriptwriters: input.scriptwriters ?? [],
        seriesName: input.seriesName ?? null,
        volumeNumber: input.volumeNumber ?? null,
        oneShot: !input.seriesName,
        expandSeries: false,
        publisher: 'Éditeur Test',
        pageCount: input.pageCount ?? 120,
        mainCategory: input.mainCategory ?? 'BD',
        genres: ['Aventure'],
        ownershipStatus: input.ownershipStatus
      })
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { ok: true; book: { id: string; title: string } };
    return body.book;
  }

  it('garantit la réservation cadeau anti-spoiler (zéro fuite foyer, 409 doublon, purge au passage Possédé)', async () => {
    const owner = await registerUser('alice', 'alice@biblio.test');
    const friend1 = await registerUser('bob', 'bob@biblio.test');
    const friend2 = await registerUser('chloe', 'chloe@biblio.test');

    const wishBook = await createManualBook(owner.cookie, {
      title: 'Astérix le Gaulois',
      ownershipStatus: 'wish'
    });
    const ownedBook = await createManualBook(owner.cookie, {
      title: 'Tintin au Tibet',
      ownershipStatus: 'owned'
    });

    // Prêt sur ownedBook pour vérifier que le nom d'emprunteur n'est JAMAIS exposé dans la vitrine publique
    const lendRes = await ctx.app.request('/api/loans', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({ bookIds: [ownedBook.id], borrowerName: 'SecretEmprunteur42' })
    });
    expect(lendRes.status).toBe(201);

    const shareToken = owner.profile.library.friendShareToken;

    // 1. Visiteur non connecté : lecture seule, pas de nom d'emprunteur, canReserveGifts = false
    const anonRes = await ctx.app.request(`/api/social/share/${shareToken}`);
    expect(anonRes.status).toBe(200);
    const anonText = await anonRes.text();
    expect(anonText).not.toContain('SecretEmprunteur42');
    const anonData = JSON.parse(anonText) as {
      shared: {
        canReserveGifts: boolean;
        books: Array<{ id: string; isLent: boolean; giftReservation: string | null }>;
      };
    };
    expect(anonData.shared.canReserveGifts).toBe(false);
    expect(anonData.shared.books.find((b) => b.id === ownedBook.id)?.isLent).toBe(true);
    expect(anonData.shared.books.find((b) => b.id === wishBook.id)?.giftReservation).toBeNull();

    // 2. Ami 1 (Bob) s'abonne et réserve le cadeau
    const followRes = await ctx.app.request('/api/social/friends', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: friend1.cookie },
      body: JSON.stringify({ shareToken })
    });
    expect(followRes.status).toBe(201);

    const reserveRes = await ctx.app.request(`/api/social/share/${shareToken}/reserve/${wishBook.id}`, {
      method: 'POST',
      headers: { cookie: friend1.cookie }
    });
    expect(reserveRes.status).toBe(201);
    const reserveJson = (await reserveRes.json()) as { status: string };
    expect(reserveJson.status).toBe('reserved_by_me');

    // 3. Ami 2 (Chloé) voit 'reserved_by_other' et obtient 409 si elle essaie de réserver
    const f2ViewRes = await ctx.app.request(`/api/social/share/${shareToken}`, {
      headers: { cookie: friend2.cookie }
    });
    const f2View = (await f2ViewRes.json()) as {
      shared: { books: Array<{ id: string; giftReservation: string | null }> };
    };
    expect(f2View.shared.books.find((b) => b.id === wishBook.id)?.giftReservation).toBe('reserved_by_other');

    const f2Conflict = await ctx.app.request(`/api/social/share/${shareToken}/reserve/${wishBook.id}`, {
      method: 'POST',
      headers: { cookie: friend2.cookie }
    });
    expect(f2Conflict.status).toBe(409);

    // 4. ANTI-SPOILER STRICT : Alice (propriétaire) ne voit JAMAIS aucune trace de réservation sur aucune route !
    const ownerSelfReserve = await ctx.app.request(`/api/social/share/${shareToken}/reserve/${wishBook.id}`, {
      method: 'POST',
      headers: { cookie: owner.cookie }
    });
    expect(ownerSelfReserve.status).toBe(403);

    for (const url of [
      '/api/me',
      '/api/sync/pull',
      `/api/books/${wishBook.id}`,
      `/api/social/share/${shareToken}`
    ]) {
      const r = await ctx.app.request(url, { headers: { cookie: owner.cookie } });
      expect(r.status).toBe(200);
      const bodyText = await r.text();
      expect(bodyText).not.toContain('reserved_by_me');
      expect(bodyText).not.toContain('reserved_by_other');
      expect(bodyText).not.toContain(friend1.profile.user.id);
    }

    // 5. Quand Alice marque le livre Possédé, la réservation cadeau est automatiquement purgée
    const ownRes = await ctx.app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({ bookIds: [wishBook.id], status: 'owned' })
    });
    expect(ownRes.status).toBe(200);
    expect(ctx.repos.socialRepo.findReservation(owner.profile.library.id, wishBook.id)).toBeNull();

    // 6. v2.6.1 : Suppression douce (soft delete) d'un ami puis restauration via POST /api/social/friends/:id/restore
    const delFriendRes = await ctx.app.request(`/api/social/friends/${owner.profile.library.id}`, {
      method: 'DELETE',
      headers: { cookie: friend1.cookie }
    });
    expect(delFriendRes.status).toBe(200);
    const afterDel = (await delFriendRes.json()) as {
      friends: Array<{ libraryId: string }>;
      removedFriends: Array<{ libraryId: string }>;
    };
    expect(afterDel.friends).toHaveLength(0);
    expect(afterDel.removedFriends.map((f) => f.libraryId)).toContain(owner.profile.library.id);

    const restoreRes = await ctx.app.request(`/api/social/friends/${owner.profile.library.id}/restore`, {
      method: 'POST',
      headers: { cookie: friend1.cookie }
    });
    expect(restoreRes.status).toBe(200);
    const afterRestore = (await restoreRes.json()) as {
      friends: Array<{ libraryId: string }>;
      removedFriends: Array<{ libraryId: string }>;
    };
    expect(afterRestore.friends.map((f) => f.libraryId)).toContain(owner.profile.library.id);
    expect(afterRestore.removedFriends).toHaveLength(0);
  });

  it('gère la jonction de foyer (FAM-...) et la révocation immédiate par régénération de code (PUB-...)', async () => {
    const alice = await registerUser('alice2', 'alice2@biblio.test');
    const bob = await registerUser('bob2', 'bob2@biblio.test');

    const oldShareToken = alice.profile.library.friendShareToken;

    // Régénération PUB-... -> l'ancien lien répond 404, le nouveau 200
    const regenRes = await ctx.app.request('/api/social/tokens/regenerate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: alice.cookie },
      body: JSON.stringify({ tokenType: 'friend' })
    });
    expect(regenRes.status).toBe(200);
    const regenJson = (await regenRes.json()) as { newCode: string };
    expect(regenJson.newCode).not.toBe(oldShareToken);

    const oldRes = await ctx.app.request(`/api/social/share/${oldShareToken}`);
    expect(oldRes.status).toBe(404);
    const newRes = await ctx.app.request(`/api/social/share/${regenJson.newCode}`);
    expect(newRes.status).toBe(200);

    // Jonction foyer FAM-...
    const joinRes = await ctx.app.request('/api/social/family/join', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: bob.cookie },
      body: JSON.stringify({ inviteCode: alice.profile.library.familyInviteCode })
    });
    expect(joinRes.status).toBe(200);
    const joinJson = (await joinRes.json()) as { targetLibraryId: string; profile: { library: { id: string } } };
    expect(joinJson.targetLibraryId).toBe(alice.profile.library.id);
    expect(joinJson.profile.library.id).toBe(alice.profile.library.id);
  });

  it('calcule les statistiques et génère des exports CSV (BOM UTF-8) et JSON valides', async () => {
    const user = await registerUser('statsuser', 'stats@biblio.test');
    const b1 = await createManualBook(user.cookie, {
      title: 'Dune',
      authors: ['Frank Herbert'],
      ownershipStatus: 'owned',
      pageCount: 540
    });
    await createManualBook(user.cookie, {
      title: 'Le Messie de Dune',
      authors: ['Frank Herbert'],
      ownershipStatus: 'wish',
      pageCount: 310
    });

    // État de lecture personnel
    const readRes = await ctx.app.request(`/api/reading/${b1.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: user.cookie },
      body: JSON.stringify({ status: 'read', rating: 5, notes: 'Chef-d’œuvre' })
    });
    expect(readRes.status).toBe(200);

    const statsRes = await ctx.app.request('/api/stats?periodDays=30', {
      headers: { cookie: user.cookie }
    });
    expect(statsRes.status).toBe(200);
    const { stats } = (await statsRes.json()) as {
      stats: {
        kpis: { ownedCount: number; wishedCount: number; totalPages: number };
        reading: { readCount: number; averageRating: number | null };
        tops: {
          mainCategories: Array<{ label: string; count: number }>;
          genres: Array<{ label: string; count: number }>;
          authors: Array<{ label: string; count: number }>;
        };
      };
    };
    expect(stats.kpis.ownedCount).toBe(1);
    expect(stats.kpis.wishedCount).toBe(1);
    expect(stats.kpis.totalPages).toBe(540);
    expect(stats.reading.readCount).toBe(1);
    expect(stats.reading.averageRating).toBe(5);
    expect(stats.tops.mainCategories.length).toBe(1);
    expect(stats.tops.mainCategories[0]?.count).toBe(1);
    expect(stats.tops.authors[0]).toEqual({ label: 'Frank Herbert', count: 1 });

    // Export CSV (octets bruts commencent bien par le BOM UTF-8 EF BB BF pour Excel)
    const csvRes = await ctx.app.request('/api/me/export?format=csv', {
      headers: { cookie: user.cookie }
    });
    expect(csvRes.status).toBe(200);
    const csvBuf = new Uint8Array(await csvRes.arrayBuffer());
    expect(Array.from(csvBuf.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const csvText = new TextDecoder('utf-8').decode(csvBuf);
    expect(csvText).toContain('Dune');
    expect(csvText).toContain('Chef-d’œuvre');

    // Export JSON
    const jsonRes = await ctx.app.request('/api/me/export?format=json', {
      headers: { cookie: user.cookie }
    });
    expect(jsonRes.status).toBe(200);
    const exported = (await jsonRes.json()) as { count: number; books: Array<{ titre: string }> };
    expect(exported.count).toBe(2);
    expect(exported.books.some((b) => b.titre === 'Dune')).toBe(true);
  });

  it('protège /api/admin/* (403 non-admin) et verrouille Couche 2 locked_fields contre les robots', async () => {
    const admin = await registerUser('superadmin', 'admin@biblio.test');
    const regular = await registerUser('normaluser', 'normal@biblio.test');
    expect(admin.profile.user.isAdmin).toBe(true);
    expect(regular.profile.user.isAdmin).toBe(false);

    // Non-admin bloqué (403)
    const forbiddenOverview = await ctx.app.request('/api/admin/overview', {
      headers: { cookie: regular.cookie }
    });
    expect(forbiddenOverview.status).toBe(403);

    const book = await createManualBook(admin.cookie, {
      title: 'Titre Brut Robot',
      authors: ['Auteur Initial'],
      ownershipStatus: 'owned'
    });

    // Mise à jour Couche 2 Admin via /api/admin/catalog/bulk
    const bulkRes = await ctx.app.request('/api/admin/catalog/bulk', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: admin.cookie },
      body: JSON.stringify({
        bookIds: [book.id],
        patch: {
          title: 'Titre Corrigé Admin',
          publisher: 'Éditeur Officiel',
          mainCategory: 'Roman'
        }
      })
    });
    expect(bulkRes.status).toBe(200);
    const bulkJson = (await bulkRes.json()) as { updatedCount: number; lockedFieldsAdded: string[] };
    expect(bulkJson.updatedCount).toBe(1);
    expect(bulkJson.lockedFieldsAdded).toEqual(expect.arrayContaining(['title', 'publisher', 'mainCategory']));

    // Tentative d'écrasement par un robot (Couche 1 upsertBookAutomatic) -> les champs verrouillés résistent !
    const existingRow = ctx.repos.catalogRepo.findBookById(book.id)!;
    const afterRobot = ctx.repos.catalogRepo.upsertBookAutomatic({
      id: existingRow.id,
      workCanonicalId: existingRow.work_canonical_id,
      seriesId: null,
      title: 'Titre Écrasé Par Robot',
      normalizedTitle: 'titre ecrase par robot',
      volumeNumber: null,
      volumeLabel: null,
      sortOrder: null,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Auteur Robot'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'Éditeur Robot',
      collectionName: null,
      publishYear: '2025',
      pageCount: 200,
      description: 'Description robot',
      language: 'fr',
      mainCategory: 'Autre',
      subgenres: [],
      coverKey: null,
      wikidataQid: null,
      inventaireUri: null,
      sourceOrigin: 'auto',
      now: new Date().toISOString()
    });

    expect(afterRobot.title).toBe('Titre Corrigé Admin');
    expect(afterRobot.publisher).toBe('Éditeur Officiel');
    expect(afterRobot.main_category).toBe('Roman');
    // Un champ NON verrouillé (publish_year) reste enrichissable automatiquement :
    expect(afterRobot.publish_year).toBe('2025');

    // RAZ quota IA + Maintenance logs
    const resetRes = await ctx.app.request(`/api/admin/users/${regular.profile.user.id}/reset-ai-quota`, {
      method: 'POST',
      headers: { cookie: admin.cookie }
    });
    expect(resetRes.status).toBe(200);

    const maintRes = await ctx.app.request('/api/admin/maintenance/purge_logs', {
      method: 'POST',
      headers: { cookie: admin.cookie }
    });
    expect(maintRes.status).toBe(200);

    // Pagination Catalogue Maître jusqu'à 100 entrées/page
    const catRes = await ctx.app.request('/api/admin/catalog?page=1&pageSize=100', {
      headers: { cookie: admin.cookie }
    });
    expect(catRes.status).toBe(200);
    const catBody = (await catRes.json()) as { pageSize: number; items: Array<{ id: string }> };
    expect(catBody.pageSize).toBe(100);
    expect(catBody.items.some((b) => b.id === book.id)).toBe(true);

    // Bannissement réversible (soft delete) d'un utilisateur : interdit l'auto-ban, révoque la session et bloque la reconnexion
    const selfBanRes = await ctx.app.request(`/api/admin/users/${admin.profile.user.id}/ban`, {
      method: 'POST',
      headers: { cookie: admin.cookie }
    });
    expect(selfBanRes.status).toBe(400);

    const banRes = await ctx.app.request(`/api/admin/users/${regular.profile.user.id}/ban`, {
      method: 'POST',
      headers: { cookie: admin.cookie }
    });
    expect(banRes.status).toBe(200);

    const regularMeAfterBan = await ctx.app.request('/api/me', { headers: { cookie: regular.cookie } });
    expect(regularMeAfterBan.status).toBe(401);

    const regularLoginBanned = await ctx.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'normal@biblio.test', password: 'Password123!' })
    });
    expect(regularLoginBanned.status).toBe(403);

    // Réactivation du compte -> connexion de nouveau autorisée
    const unbanRes = await ctx.app.request(`/api/admin/users/${regular.profile.user.id}/unban`, {
      method: 'POST',
      headers: { cookie: admin.cookie }
    });
    expect(unbanRes.status).toBe(200);

    const regularLoginRestored = await ctx.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'normal@biblio.test', password: 'Password123!' })
    });
    expect(regularLoginRestored.status).toBe(200);
  });

  it('gère les genres Admin en 2 volets (Catalogue Maître Couche 2 subgenres + genres par défaut globaux)', async () => {
    const admin = await registerUser('genreAdmin', 'admin@biblio.test');
    const book = await createManualBook(admin.cookie, {
      title: 'Blacksad T.1',
      authors: ['Juan Díaz Canales'],
      ownershipStatus: 'owned'
    });

    // Volet A : édition Couche 2 des subgenres + verrouillage automatique dans locked_fields
    const patchGenresRes = await ctx.app.request('/api/admin/catalog/bulk', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: admin.cookie },
      body: JSON.stringify({
        bookIds: [book.id],
        patch: {
          subgenres: ['Policier', 'Noir', 'Animalier']
        }
      })
    });
    expect(patchGenresRes.status).toBe(200);
    const patchGenresJson = (await patchGenresRes.json()) as { lockedFieldsAdded: string[] };
    expect(patchGenresJson.lockedFieldsAdded).toContain('subgenres');
    const storedBook = ctx.repos.catalogRepo.findBookById(book.id)!;
    expect(JSON.parse(storedBook.subgenres_json)).toEqual(['Policier', 'Noir', 'Animalier']);

    // Volet B : genres par défaut globaux de l'application (GET / PUT / héritage register / POST reset)
    const getDefaultsRes = await ctx.app.request('/api/admin/default-genres', {
      headers: { cookie: admin.cookie }
    });
    expect(getDefaultsRes.status).toBe(200);
    const getDefaultsJson = (await getDefaultsRes.json()) as { defaultGenres: string[] };
    expect(getDefaultsJson.defaultGenres.length).toBeGreaterThanOrEqual(14);
    expect(getDefaultsJson.defaultGenres).toContain('Jeunesse');
    expect(getDefaultsJson.defaultGenres).not.toContain('BD');
    expect(getDefaultsJson.defaultGenres).not.toContain('Roman');
    expect(getDefaultsJson.defaultGenres).not.toContain('Pratique');

    const customDefaults = ['Polar Nordique', 'Franco-Belge', 'Space Opera'];
    const putDefaultsRes = await ctx.app.request('/api/admin/default-genres', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: admin.cookie },
      body: JSON.stringify({ genres: customDefaults })
    });
    expect(putDefaultsRes.status).toBe(200);
    const putDefaultsJson = (await putDefaultsRes.json()) as { defaultGenres: string[] };
    expect(putDefaultsJson.defaultGenres).toEqual(customDefaults);

    // Un nouvel inscrit hérite automatiquement des genres par défaut configurés par l'admin
    const newcomer = await registerUser('newcomer', 'newcomer@biblio.test');
    const meNewcomerRes = await ctx.app.request('/api/me', { headers: { cookie: newcomer.cookie } });
    expect(meNewcomerRes.status).toBe(200);
    const meNewcomer = (await meNewcomerRes.json()) as { profile: { defaultGenres: string[] } };
    expect(meNewcomer.profile.defaultGenres).toEqual(customDefaults);

    // Réinitialisation des genres globaux par défaut -> retour à la liste standard dédupliquée
    const resetDefaultsRes = await ctx.app.request('/api/admin/default-genres/reset', {
      method: 'POST',
      headers: { cookie: admin.cookie }
    });
    expect(resetDefaultsRes.status).toBe(200);
    const resetDefaultsJson = (await resetDefaultsRes.json()) as { defaultGenres: string[] };
    expect(resetDefaultsJson.defaultGenres.length).toBeGreaterThanOrEqual(14);
    expect(resetDefaultsJson.defaultGenres).toContain('Jeunesse');
    expect(resetDefaultsJson.defaultGenres).not.toContain('BD');
  });

  it('gère la politique detach_policy, le détachement atomique avec transfert (Couche 3, prêts, réservations anti-spoiler, amis) et la succession du chef de foyer', async () => {
    const owner = await registerUser('chef', 'chef@biblio.test');
    const clara = await registerUser('clara', 'clara@biblio.test');
    const leo = await registerUser('leo', 'leo@biblio.test');
    const extFriend = await registerUser('externe', 'externe@biblio.test');

    // Clara et Léo rejoignent le foyer de Chef
    for (const member of [clara, leo]) {
      const joinRes = await ctx.app.request('/api/social/family/join', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: member.cookie },
        body: JSON.stringify({ inviteCode: owner.profile.library.familyInviteCode })
      });
      expect(joinRes.status).toBe(200);
    }

    const householdLibraryId = owner.profile.library.id;
    const shareToken = owner.profile.library.friendShareToken;

    // 1 livre possédé avec surcharge Couche 3 + prêt actif, 1 livre souhaité par Clara avec réservation cadeau externe
    const ownedBook = await createManualBook(owner.cookie, {
      title: 'Thorgal T.1',
      authors: ['Jean Van Hamme'],
      ownershipStatus: 'owned'
    });
    const overrideRes = await ctx.app.request(`/api/library/books/${ownedBook.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({ title: 'Thorgal — La Magicienne trahie (Perso)' })
    });
    expect(overrideRes.status).toBe(200);

    const loanRes = await ctx.app.request('/api/loans', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({ bookIds: [ownedBook.id], borrowerName: 'Oncle Paul' })
    });
    expect(loanRes.status).toBe(201);

    const claraWish = await createManualBook(clara.cookie, {
      title: 'Lanfeust de Troy T.1',
      authors: ['Christophe Arleston'],
      ownershipStatus: 'wish'
    });

    // Un ami externe réserve secrètement le souhait de Clara
    const reserveRes = await ctx.app.request(`/api/social/share/${shareToken}/reserve/${claraWish.id}`, {
      method: 'POST',
      headers: { cookie: extFriend.cookie }
    });
    expect(reserveRes.status).toBe(201);

    // 1. Politique 'owner_only' : seul le propriétaire peut modifier la politique ; Clara ne peut plus déplacer de livre possédé
    const forbiddenPolicy = await ctx.app.request('/api/social/family/policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: clara.cookie },
      body: JSON.stringify({ detachPolicy: 'owner_only' })
    });
    expect(forbiddenPolicy.status).toBe(403);

    const setOwnerOnly = await ctx.app.request('/api/social/family/policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({ detachPolicy: 'owner_only' })
    });
    expect(setOwnerOnly.status).toBe(200);

    const claraPreviewRestrictedRes = await ctx.app.request('/api/social/family/detach-preview/me', {
      headers: { cookie: clara.cookie }
    });
    expect(claraPreviewRestrictedRes.status).toBe(200);
    const claraPreviewRestricted = (await claraPreviewRestrictedRes.json()) as {
      preview: { canTransferOwned: boolean; preselectedBookIds: string[]; books: Array<{ id: string }> };
    };
    expect(claraPreviewRestricted.preview.canTransferOwned).toBe(false);
    expect(claraPreviewRestricted.preview.preselectedBookIds).toContain(claraWish.id);
    expect(claraPreviewRestricted.preview.books.map((b) => b.id)).not.toContain(ownedBook.id);

    // Si Clara tente de forcer un livre possédé alors que detachPolicy = 'owner_only' -> 403 (aucune mutation)
    const claraForbiddenOwnedDetach = await ctx.app.request('/api/social/family/detach', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: clara.cookie },
      body: JSON.stringify({
        targetUserId: 'me',
        mode: 'move',
        bookIds: [ownedBook.id],
        keepAsFriends: true
      })
    });
    expect(claraForbiddenOwnedDetach.status).toBe(403);

    // 2. Retour à 'member_choice' et détachement atomique de Clara (avec ownedBook + prêt transféré + claraWish réservé)
    const setMemberChoice = await ctx.app.request('/api/social/family/policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({ detachPolicy: 'member_choice' })
    });
    expect(setMemberChoice.status).toBe(200);

    const detachClaraRes = await ctx.app.request('/api/social/family/detach', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: clara.cookie },
      body: JSON.stringify({
        targetUserId: 'me',
        mode: 'move',
        bookIds: [ownedBook.id, claraWish.id],
        loanDecisions: { [ownedBook.id]: 'transfer' },
        keepAsFriends: true,
        newLibraryName: 'Bibliothèque de Clara'
      })
    });
    expect(detachClaraRes.status).toBe(200);
    const detachClaraJson = (await detachClaraRes.json()) as {
      result: {
        newLibraryId: string;
        transferredOwnedCount: number;
        transferredWishCount: number;
        transferredLoansCount: number;
        keptAsFriends: boolean;
      };
      profile: { library: { id: string; name: string; role: string } };
    };
    const claraNewLibId = detachClaraJson.result.newLibraryId;
    expect(claraNewLibId).not.toBe(householdLibraryId);
    expect(detachClaraJson.result.transferredOwnedCount).toBe(1);
    expect(detachClaraJson.result.transferredWishCount).toBe(1);
    expect(detachClaraJson.result.transferredLoansCount).toBe(1);
    expect(detachClaraJson.result.keptAsFriends).toBe(true);
    expect(detachClaraJson.profile.library.id).toBe(claraNewLibId);
    expect(detachClaraJson.profile.library.name).toBe('Bibliothèque de Clara');
    expect(detachClaraJson.profile.library.role).toBe('owner');

    // Vérifier Couche 3 conservée dans la nouvelle bibliothèque et livre retiré de l'ancien foyer
    const movedRow = ctx.repos.libraryRepo.findLibraryBook(claraNewLibId, ownedBook.id);
    expect(movedRow).not.toBeNull();
    expect(movedRow!.status).toBe('owned');
    expect(JSON.parse(movedRow!.overrides_json).title).toBe('Thorgal — La Magicienne trahie (Perso)');
    const oldHouseholdBook = ctx.repos.libraryRepo.findLibraryBook(householdLibraryId, ownedBook.id);
    expect(oldHouseholdBook === null || oldHouseholdBook.deleted_at !== null).toBe(true);

    // Prêt actif transféré vers la nouvelle bibliothèque
    const claraLoans = ctx.repos.loanRepo.listActiveLoans(claraNewLibId);
    expect(claraLoans).toHaveLength(1);
    expect(claraLoans[0].book_id).toBe(ownedBook.id);
    expect(ctx.repos.loanRepo.listActiveLoans(householdLibraryId)).toHaveLength(0);

    // Réservation cadeau migrée silencieusement vers le nouveau foyer de Clara (et toujours anti-spoiler pour Clara !)
    const migratedReservation = ctx.repos.socialRepo.findReservation(claraNewLibId, claraWish.id);
    expect(migratedReservation).not.toBeNull();
    expect(migratedReservation!.reserved_by_user_id).toBe(extFriend.profile.user.id);
    expect(ctx.repos.socialRepo.findReservation(householdLibraryId, claraWish.id)).toBeNull();
    const claraMeText = await (await ctx.app.request('/api/me', { headers: { cookie: clara.cookie } })).text();
    expect(claraMeText).not.toContain(extFriend.profile.user.id);

    // Connexions amis bidirectionnelles créées entre Clara et Chef
    const claraFriends = ctx.repos.socialRepo.listFriendsForUser(clara.profile.user.id);
    expect(claraFriends.map((f) => f.target_library_id)).toContain(householdLibraryId);
    const ownerFriends = ctx.repos.socialRepo.listFriendsForUser(owner.profile.user.id);
    expect(ownerFriends.map((f) => f.target_library_id)).toContain(claraNewLibId);

    // 3. Succession automatique du chef de foyer : quand Chef quitte le foyer, Léo devient automatiquement 'owner'
    const ownerLeaveRes = await ctx.app.request('/api/social/family/detach', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.cookie },
      body: JSON.stringify({
        targetUserId: 'me',
        mode: 'copy',
        bookIds: [],
        keepAsFriends: false
      })
    });
    expect(ownerLeaveRes.status).toBe(200);
    const ownerLeaveJson = (await ownerLeaveRes.json()) as {
      result: { promotedOwnerUsername: string | null };
    };
    expect(ownerLeaveJson.result.promotedOwnerUsername).toBe('leo');

    const leoMeRes = await ctx.app.request('/api/me', { headers: { cookie: leo.cookie } });
    const leoMe = (await leoMeRes.json()) as { profile: { library: { id: string; role: string } } };
    expect(leoMe.profile.library.id).toBe(householdLibraryId);
    expect(leoMe.profile.library.role).toBe('owner');
  });

  it('enrichit rétroactivement les rôles créateurs via POST /api/admin/maintenance/backfill_creator_roles (dryRun + cache BnF + respect Couche 2 + nettoyage Romans)', async () => {
    const admin = await registerUser('backfillAdmin', 'admin@biblio.test');
    const now = new Date().toISOString();

    // 1. BD en base sans coloriste, dont la notice BnF XML est dans external_cache avec 245$g couleur
    const bd = await createManualBook(admin.cookie, {
      title: 'Histoire de Jérusalem',
      authors: ['Vincent Lemire', 'Christophe Gaultier'],
      mainCategory: 'BD',
      ownershipStatus: 'owned'
    });
    ctx.repos.catalogRepo.upsertBookEdition({
      isbn13: '9782205089998',
      bookId: bd.id,
      publisher: 'Les Arènes',
      collectionName: null,
      publishYear: '2022',
      pageCount: 260,
      coverKey: null,
      source: 'bnf',
      now
    });

    const cachedBnfXml = `
      <srw:searchRetrieveResponse xmlns:srw="http://www.loc.gov/zing/srw/">
        <srw:records><srw:record><srw:recordData>
          <mxc:record xmlns:mxc="info:lc/xmlns/marcxchange-v2">
            <mxc:datafield tag="020"><mxc:subfield code="a">9782205089998</mxc:subfield></mxc:datafield>
            <mxc:datafield tag="051"><mxc:subfield code="a">sti</mxc:subfield></mxc:datafield>
            <mxc:datafield tag="245">
              <mxc:subfield code="a">Histoire de Jérusalem</mxc:subfield>
              <mxc:subfield code="f">texte et scénario, Vincent Lemire</mxc:subfield>
              <mxc:subfield code="g">dessin, Christophe Gaultier</mxc:subfield>
              <mxc:subfield code="g">couleur, Marie Galopin</mxc:subfield>
            </mxc:datafield>
            <mxc:datafield tag="100"><mxc:subfield code="a">Lemire</mxc:subfield><mxc:subfield code="m">Vincent</mxc:subfield><mxc:subfield code="4">0070</mxc:subfield></mxc:datafield>
            <mxc:datafield tag="700"><mxc:subfield code="a">Gaultier</mxc:subfield><mxc:subfield code="m">Christophe</mxc:subfield><mxc:subfield code="4">0440</mxc:subfield></mxc:datafield>
          </mxc:record>
        </srw:recordData></srw:record></srw:records>
      </srw:searchRetrieveResponse>
    `;
    ctx.repos.jobRepo.setExternalCache(
      'bnf:isbn:9782205089998',
      'bnf',
      { text: cachedBnfXml },
      new Date(Date.now() + 86400_000).toISOString()
    );

    // 2. Roman pur ayant hérité à tort d'un scriptwriter via ancien code 0070 -> doit être nettoyé
    const novel = await createManualBook(admin.cookie, {
      title: 'L’Étranger',
      authors: ['Albert Camus'],
      scriptwriters: ['Albert Camus'],
      mainCategory: 'Roman',
      ownershipStatus: 'owned'
    });

    // 3. Livre verrouillé Couche 2 (scriptwriters/illustrators/colorists dans locked_fields_json) -> intouchable
    const lockedBook = await createManualBook(admin.cookie, {
      title: 'Fiche Verrouillée Admin',
      authors: ['Auteur Verrouillé'],
      scriptwriters: ['Auteur Verrouillé'],
      mainCategory: 'Roman',
      ownershipStatus: 'owned'
    });
    db.run('UPDATE books SET locked_fields_json = ? WHERE id = ?', [
      JSON.stringify(['scriptwriters', 'illustrators', 'colorists']),
      lockedBook.id
    ]);

    // A. Dry-run (ne doit rien écrire en base)
    const dryRes = await ctx.app.request('/api/admin/maintenance/backfill_creator_roles?dryRun=1&cacheOnly=1', {
      method: 'POST',
      headers: { cookie: admin.cookie }
    });
    expect(dryRes.status).toBe(200);
    const dryBody = (await dryRes.json()) as {
      result: {
        dryRun: boolean;
        updatedBooks: number;
        skippedLocked: number;
        cleanedProseScriptwriters: number;
        after: { withColorists: number };
      };
    };
    expect(dryBody.result.dryRun).toBe(true);
    expect(dryBody.result.updatedBooks).toBe(2);
    expect(dryBody.result.skippedLocked).toBe(1);
    expect(dryBody.result.cleanedProseScriptwriters).toBe(1);
    expect(dryBody.result.after.withColorists).toBe(1);

    // Vérifie qu'en dry-run la base n'a PAS bougé
    const bdBeforeReal = ctx.repos.catalogRepo.findBookById(bd.id)!;
    expect(JSON.parse(bdBeforeReal.colorists_json ?? '[]')).toEqual([]);

    // B. Exécution réelle (cacheOnly=1)
    const realRes = await ctx.app.request('/api/admin/maintenance/backfill_creator_roles?cacheOnly=1', {
      method: 'POST',
      headers: { cookie: admin.cookie }
    });
    expect(realRes.status).toBe(200);

    const bdAfter = ctx.repos.catalogRepo.findBookById(bd.id)!;
    expect(JSON.parse(bdAfter.scriptwriters_json)).toEqual(['Vincent Lemire']);
    expect(JSON.parse(bdAfter.illustrators_json)).toEqual(['Christophe Gaultier']);
    expect(JSON.parse(bdAfter.colorists_json ?? '[]')).toEqual(['Marie Galopin']);
    expect(bdAfter.title).toBe('Histoire de Jérusalem');

    const novelAfter = ctx.repos.catalogRepo.findBookById(novel.id)!;
    expect(JSON.parse(novelAfter.scriptwriters_json)).toEqual([]);

    const lockedAfter = ctx.repos.catalogRepo.findBookById(lockedBook.id)!;
    expect(JSON.parse(lockedAfter.scriptwriters_json)).toEqual(['Auteur Verrouillé']);
  });

  it('Admin POST /api/admin/catalog/delete supprime les œuvres en cascade et nettoie séries/franchises vides (v1.2.2)', async () => {
    const admin = await registerUser('AdminDel', 'admin@biblio.test');
    const regular = await registerUser('UserDel', 'user-del@biblio.test');

    const b1 = await createManualBook(admin.cookie, {
      title: 'Aya Test T.1',
      authors: ['Marguerite Abouet'],
      seriesName: 'Aya Test',
      volumeNumber: 1,
      ownershipStatus: 'owned'
    });
    const b2 = await createManualBook(admin.cookie, {
      title: 'Aya Test T.2',
      authors: ['Marguerite Abouet'],
      seriesName: 'Aya Test',
      volumeNumber: 2,
      ownershipStatus: 'owned'
    });

    const b1Row = ctx.repos.catalogRepo.findBookById(b1.id)!;
    expect(b1Row.series_id).toBeTruthy();
    const seriesId = b1Row.series_id!;
    const franchiseId = ctx.repos.catalogRepo.findSeriesById(seriesId)!.franchise_id!;
    expect(franchiseId).toBeTruthy();

    // Non-admin bloqué (403)
    const forbidden = await ctx.app.request('/api/admin/catalog/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: regular.cookie },
      body: JSON.stringify({ bookIds: [b1.id] })
    });
    expect(forbidden.status).toBe(403);

    // Vérifie householdsCount sur GET /api/admin/catalog
    const listRes = await ctx.app.request('/api/admin/catalog?search=Aya%20Test', {
      headers: { cookie: admin.cookie }
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { items: Array<{ id: string; householdsCount: number }> };
    expect(listBody.items.find((it) => it.id === b1.id)?.householdsCount).toBe(1);

    // Suppression du tome 1 uniquement -> série conservée avec known_volumes_count = 1
    const del1 = await ctx.app.request('/api/admin/catalog/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: admin.cookie },
      body: JSON.stringify({ bookIds: [b1.id] })
    });
    expect(del1.status).toBe(200);
    const del1Body = (await del1.json()) as {
      deletedBooksCount: number;
      deletedSeriesCount: number;
      deletedFranchisesCount: number;
    };
    expect(del1Body.deletedBooksCount).toBe(1);
    expect(del1Body.deletedSeriesCount).toBe(0);
    expect(del1Body.deletedFranchisesCount).toBe(0);
    expect(ctx.repos.catalogRepo.findBookById(b1.id)).toBeNull();
    expect(ctx.repos.catalogRepo.findSeriesById(seriesId)?.known_volumes_count).toBe(1);

    // Suppression du dernier tome -> série ET franchise orpheline supprimées
    const del2 = await ctx.app.request('/api/admin/catalog/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: admin.cookie },
      body: JSON.stringify({ bookIds: [b2.id] })
    });
    expect(del2.status).toBe(200);
    const del2Body = (await del2.json()) as {
      deletedBooksCount: number;
      deletedSeriesCount: number;
      deletedFranchisesCount: number;
    };
    expect(del2Body.deletedBooksCount).toBe(1);
    expect(del2Body.deletedSeriesCount).toBe(1);
    expect(del2Body.deletedFranchisesCount).toBe(1);
    expect(ctx.repos.catalogRepo.findSeriesById(seriesId)).toBeNull();
    expect(db.get('SELECT id FROM franchises WHERE id = ?', [franchiseId])).toBeNull();
  });

  it('v1.3.0-dev.1 — expose les statistiques agrégées admin (évolution, mutualisation, imports récents, compteurs utilisateurs) sans fuite de détail privé', async () => {
    const admin = await registerUser('adm_analytics', 'admin@biblio.test');
    const alice = await registerUser('alice_analytics', 'alice.analytics@biblio.test');
    const bob = await registerUser('bob_analytics', 'bob.analytics@biblio.test');

    // Alice possède 1 livre + 1 livre en wishlist (titre confidentiel + note perso)
    const secretTitle = 'TitreConfidentielPrive_XYZ99';
    const b1 = await createManualBook(alice.cookie, {
      title: secretTitle,
      authors: ['Auteur Privé'],
      mainCategory: 'BD',
      ownershipStatus: 'owned'
    });
    await createManualBook(alice.cookie, {
      title: 'SouhaitPrive_ABC88',
      authors: ['Auteur Souhait'],
      mainCategory: 'Manga',
      ownershipStatus: 'wish'
    });

    // Bob partage le même livre b1 dans son foyer -> mutualisation mesurée (>= 2 foyers)
    const now = new Date().toISOString();
    ctx.repos.libraryRepo.upsertLibraryBookStatusLww({
      libraryId: bob.profile.library.id,
      bookId: b1.id,
      status: 'owned',
      wishedByUserId: null,
      timestamp: now
    });

    // Simule un job collection_import terminé pour Alice (avec un nom de fichier privé qui ne doit JAMAIS fuiter)
    const secretFilename = 'ma_collection_tres_secrete_2026.xlsx';
    db.run(
      `INSERT INTO background_jobs (
         id, type, user_id, library_id, status, progress_done, progress_total,
         payload_json, result_json, attempts, created_at, updated_at
       ) VALUES (?, 'collection_import', ?, ?, 'done', 120, 120, ?, ?, 1, ?, ?)`,
      [
        'imp_privacy_test_1',
        alice.profile.user.id,
        alice.profile.library.id,
        JSON.stringify({ filename: secretFilename, rows: [] }),
        JSON.stringify({
          filename: secretFilename,
          totalRows: 120,
          importedCount: 112,
          doubtCount: 5,
          unmatchedCount: 3,
          items: [{ title: secretTitle }]
        }),
        now,
        now
      ]
    );

    // 1. Vérifier GET /api/admin/overview?days=7
    const ovRes = await ctx.app.request('/api/admin/overview?days=7', {
      headers: { cookie: admin.cookie }
    });
    expect(ovRes.status).toBe(200);
    const ovRawText = await ovRes.text();
    // Garantie stricte vie privée : aucun titre de livre ni nom de fichier utilisateur ne fuite
    expect(ovRawText).not.toContain(secretTitle);
    expect(ovRawText).not.toContain('SouhaitPrive_ABC88');
    expect(ovRawText).not.toContain(secretFilename);

    const ovJson = JSON.parse(ovRawText) as {
      ok: true;
      overview: {
        booksCount: number;
        activeImportsCount: number;
        rollingActivity: {
          newCatalogBooks24h: number;
          newHouseholdAdditions24h: number;
          newUsers7d: number;
          activeLibraries7d: number;
        };
        catalogHealth: {
          ownedTotalAcrossLibraries: number;
          wishedTotalAcrossLibraries: number;
          sharedBooksCount: number;
          mutualizationPct: number;
        };
        categoryBreakdown: Array<{ category: string; count: number; pct: number }>;
        catalogEvolution: {
          days: number;
          points: Array<{ date: string; newCatalogBooks: number; cumulativeCatalogBooks: number }>;
        };
        recentActivities: Array<{
          id: string;
          type: string;
          username: string;
          status: string;
          progressDone: number;
          progressTotal: number;
          importedCount: number | null;
          doubtCount: number | null;
          unmatchedCount: number | null;
        }>;
      };
    };

    expect(ovJson.overview.booksCount).toBe(2);
    expect(ovJson.overview.activeImportsCount).toBe(0);
    expect(ovJson.overview.rollingActivity.newCatalogBooks24h).toBe(2);
    expect(ovJson.overview.rollingActivity.newHouseholdAdditions24h).toBe(3);
    expect(ovJson.overview.rollingActivity.newUsers7d).toBe(3);
    expect(ovJson.overview.rollingActivity.activeLibraries7d).toBe(2);
    expect(ovJson.overview.catalogHealth.ownedTotalAcrossLibraries).toBe(2);
    expect(ovJson.overview.catalogHealth.wishedTotalAcrossLibraries).toBe(1);
    expect(ovJson.overview.catalogHealth.sharedBooksCount).toBe(1);
    expect(ovJson.overview.catalogHealth.mutualizationPct).toBe(50);
    expect(ovJson.overview.catalogEvolution.days).toBe(7);
    expect(ovJson.overview.catalogEvolution.points).toHaveLength(7);
    expect(ovJson.overview.catalogEvolution.points[6].cumulativeCatalogBooks).toBe(2);
    expect(ovJson.overview.categoryBreakdown.find((c) => c.category === 'BD')?.count).toBe(1);
    expect(ovJson.overview.categoryBreakdown.find((c) => c.category === 'Manga')?.count).toBe(1);

    const act = ovJson.overview.recentActivities.find((a) => a.id === 'imp_privacy_test_1');
    expect(act).toBeDefined();
    expect(act?.type).toBe('collection_import');
    expect(act?.username).toBe('alice_analytics');
    expect(act?.importedCount).toBe(112);
    expect(act?.doubtCount).toBe(5);
    expect(act?.unmatchedCount).toBe(3);

    // 2. Vérifier GET /api/admin/users (compteurs agrégés par compte sans détail privé)
    const usersRes = await ctx.app.request('/api/admin/users', {
      headers: { cookie: admin.cookie }
    });
    expect(usersRes.status).toBe(200);
    const usersRawText = await usersRes.text();
    expect(usersRawText).not.toContain(secretTitle);
    expect(usersRawText).not.toContain(secretFilename);

    const usersJson = JSON.parse(usersRawText) as {
      ok: true;
      users: Array<{
        username: string;
        ownedCount: number;
        wishedCount: number;
        importsCount: number;
        lastImportStatus: string | null;
        lastImportImportedCount: number | null;
        lastActivityAt: string | null;
      }>;
    };
    const aliceRow = usersJson.users.find((u) => u.username === 'alice_analytics');
    expect(aliceRow).toBeDefined();
    expect(aliceRow?.ownedCount).toBe(1);
    expect(aliceRow?.wishedCount).toBe(1);
    expect(aliceRow?.importsCount).toBe(1);
    expect(aliceRow?.lastImportStatus).toBe('done');
    expect(aliceRow?.lastImportImportedCount).toBe(112);
    expect(aliceRow?.lastActivityAt).toBeTruthy();

    const bobRow = usersJson.users.find((u) => u.username === 'bob_analytics');
    expect(bobRow?.ownedCount).toBe(1);
    expect(bobRow?.wishedCount).toBe(0);
    expect(bobRow?.importsCount).toBe(0);
  });

  it('v1.3.0-dev.2 — trie le Catalogue Maître (/api/admin/catalog?sort=...) par catégorie, date d’ajout, parution (NULL en dernier), titre et popularité', async () => {
    const admin = await registerUser('adm_sort', 'admin@biblio.test');
    const friend = await registerUser('fr_sort', 'friend.sort@biblio.test');

    const bAlpha = await createManualBook(admin.cookie, {
      title: 'Alpha Roman',
      authors: ['Auteur A'],
      mainCategory: 'Roman',
      ownershipStatus: 'owned'
    });
    const bZeta = await createManualBook(admin.cookie, {
      title: 'Zeta BD',
      authors: ['Auteur Z'],
      mainCategory: 'BD',
      ownershipStatus: 'owned'
    });
    const bNoYear = await createManualBook(admin.cookie, {
      title: 'Milieu Manga',
      authors: ['Auteur M'],
      mainCategory: 'Manga',
      ownershipStatus: 'owned'
    });

    // Fixe des dates created_at / publish_year distinctes et ajoute bAlpha chez friend (2 foyers -> plus populaire)
    db.run('UPDATE books SET created_at = ?, publish_year = ? WHERE id = ?', ['2026-01-01T10:00:00.000Z', '1990', bAlpha.id]);
    db.run('UPDATE books SET created_at = ?, publish_year = ? WHERE id = ?', ['2026-06-01T10:00:00.000Z', '2024', bZeta.id]);
    db.run('UPDATE books SET created_at = ?, publish_year = NULL WHERE id = ?', ['2026-03-01T10:00:00.000Z', bNoYear.id]);
    ctx.repos.libraryRepo.upsertLibraryBookStatusLww({
      libraryId: friend.profile.library.id,
      bookId: bAlpha.id,
      status: 'owned',
      wishedByUserId: null,
      timestamp: '2026-06-02T10:00:00.000Z'
    });

    const fetchSortedTitles = async (sort: string): Promise<string[]> => {
      const r = await ctx.app.request(`/api/admin/catalog?sort=${encodeURIComponent(sort)}`, {
        headers: { cookie: admin.cookie }
      });
      expect(r.status).toBe(200);
      const body = (await r.json()) as { items: Array<{ title: string; createdAt: string }> };
      expect(body.items.every((it) => Boolean(it.createdAt))).toBe(true);
      return body.items.map((it) => it.title);
    };

    expect(await fetchSortedTitles('category_asc')).toEqual(['Zeta BD', 'Milieu Manga', 'Alpha Roman']);
    expect(await fetchSortedTitles('created_desc')).toEqual(['Zeta BD', 'Milieu Manga', 'Alpha Roman']);
    expect(await fetchSortedTitles('created_asc')).toEqual(['Alpha Roman', 'Milieu Manga', 'Zeta BD']);
    // Sans date de parution toujours repoussé en fin de liste quel que soit le sens
    expect(await fetchSortedTitles('publish_year_desc')).toEqual(['Zeta BD', 'Alpha Roman', 'Milieu Manga']);
    expect(await fetchSortedTitles('publish_year_asc')).toEqual(['Alpha Roman', 'Zeta BD', 'Milieu Manga']);
    expect(await fetchSortedTitles('title_asc')).toEqual(['Alpha Roman', 'Milieu Manga', 'Zeta BD']);
    expect(await fetchSortedTitles('title_desc')).toEqual(['Zeta BD', 'Milieu Manga', 'Alpha Roman']);
    const byPop = await fetchSortedTitles('households_desc');
    expect(byPop[0]).toBe('Alpha Roman');
  });
});

// src/server/routes/tenant-isolation.test.ts
// Suite de sécurité & d'étanchéité stricte inter-comptes et inter-foyers (v1.11.0-dev.2) :
// 1. Isolation stricte par compte (user_id + library_id) des jobs Photo IA, Dictée IA et Imports (même au sein d'un même foyer)
// 2. Protection /api/contact contre le détournement de publicToken par e-mail (CRITIQUE-1)
// 3. Révocation effective du jeton Amis PUB-... et masquage shareToken des amis retirés (CRITIQUE-2)
// 4. Fermeture des IDOR sur livres manuels privés et séries personnalisées privées (HAUTE-1/2/3, MOYENNE-1/2)

import { afterEach, describe, expect, it } from 'vitest';
import type { BibliographicConnectors } from '../connectors/types';
import { createTestAppContext, registerTestUser } from '../test-helpers';

const emptyConnectors: BibliographicConnectors = {
  bnf: {
    lookupByIsbn: async () => null,
    searchByEnsembleId: async () => [],
    sampleByCollectionName: async () => [],
    searchByTitleAndAuthor: async () => []
  },
  sudoc: {
    lookupByIsbn: async () => null
  },
  inventaire: {
    lookupByIsbn: async () => null,
    fetchSeriesWorks: async () => [],
    fetchWorkEditions: async () => ({ isbn13s: [], coverUrls: [] }),
    searchByText: async () => []
  },
  wikidata: {
    lookupWorkByQid: async () => null,
    fetchSeriesWorksByQid: async () => []
  },
  googleBooks: {
    lookupByIsbn: async () => null,
    searchByText: async () => []
  },
  openLibrary: {
    lookupByIsbn: async () => null
  }
};

describe('Tenant & Account Isolation Security Suite', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('isole strictement par compte (user_id + library_id) les historiques Photo IA, Dictée IA et Imports même au sein du même foyer', async () => {
    const ctx = createTestAppContext();
    cleanups.push(ctx.cleanup);
    const { app } = ctx.appCtx;
    const { jobRepo, libraryRepo } = ctx.appCtx.repos;

    const alice = await registerTestUser(app, { username: 'Alice', email: 'alice.iso@example.com' });
    const bob = await registerTestUser(app, { username: 'Bob', email: 'bob.iso@example.com' });

    // Bob rejoint le foyer d'Alice (même libraryId, userId différents)
    const aliceLib = libraryRepo.findLibraryById(alice.libraryId)!;
    const joinRes = await app.request('/api/social/family/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bob.cookie },
      body: JSON.stringify({ inviteCode: aliceLib.family_invite_code })
    });
    expect(joinRes.status).toBe(200);

    const now = new Date().toISOString();
    // Crée 1 job photo_ocr, 1 job voice_ai et 1 job collection_import appartenant à Alice dans ce foyer partagé
    jobRepo.createJob({
      id: 'job_photo_alice',
      type: 'photo_ocr',
      userId: alice.userId,
      libraryId: alice.libraryId,
      payload: { mode: 'shelf' },
      progressTotal: 1,
      now
    });
    jobRepo.completeJob('job_photo_alice', { mode: 'shelf', previewCoverKey: null, previewUrl: null, items: [] }, 1, now);

    jobRepo.createJob({
      id: 'job_voice_alice',
      type: 'voice_ai',
      userId: alice.userId,
      libraryId: alice.libraryId,
      payload: { transcript: 'Mes mangas privés' },
      progressTotal: 1,
      now
    });
    jobRepo.completeJob('job_voice_alice', { transcript: 'Mes mangas privés', items: [] }, 1, now);

    jobRepo.createJob({
      id: 'job_import_alice',
      type: 'collection_import',
      userId: alice.userId,
      libraryId: alice.libraryId,
      payload: {
        userId: alice.userId,
        libraryId: alice.libraryId,
        filename: 'notes_perso_alice.csv',
        defaultStatus: 'owned',
        skippedNoneCount: 0,
        rows: []
      },
      progressTotal: 1,
      now
    });
    jobRepo.completeJob(
      'job_import_alice',
      {
        filename: 'notes_perso_alice.csv',
        totalRows: 1,
        importedCount: 0,
        resolvedByIsbnCount: 0,
        resolvedBySearchCount: 0,
        skippedCount: 0,
        unmatchedCount: 1,
        unmatched: [],
        items: [
          {
            rowNumber: 1,
            input: {
              isbn: null,
              title: 'Journal intime',
              series: null,
              volumeNumber: null,
              author: null,
              publisher: null,
              isIntegral: null,
              includedVolumes: [],
              testCategory: null,
              notes: 'Note strictement confidentielle d’Alice',
              inputProfile: 'title_only'
            },
            status: 'unmatched',
            resolutionChannel: 'unmatched',
            unmatchedReason: 'catalog_not_found',
            durationMs: 10,
            resolvedBookId: null,
            resolvedIsbn13: null,
            snapshot: null
          }
        ]
      },
      1,
      now
    );

    // Alice voit ses 3 jobs partout
    const aliceJobs = (await (await app.request('/api/jobs', { headers: { Cookie: alice.cookie } })).json()) as {
      jobs: Array<{ id: string }>;
    };
    expect(aliceJobs.jobs.map((j) => j.id)).toEqual(
      expect.arrayContaining(['job_photo_alice', 'job_voice_alice', 'job_import_alice'])
    );
    const alicePhotos = (await (
      await app.request('/api/jobs/photo/history', { headers: { Cookie: alice.cookie } })
    ).json()) as { jobs: Array<{ id: string }> };
    expect(alicePhotos.jobs.map((j) => j.id)).toContain('job_photo_alice');
    const aliceVoices = (await (
      await app.request('/api/jobs/voice/history', { headers: { Cookie: alice.cookie } })
    ).json()) as { jobs: Array<{ id: string }> };
    expect(aliceVoices.jobs.map((j) => j.id)).toContain('job_voice_alice');
    const aliceImports = (await (
      await app.request('/api/me/imports', { headers: { Cookie: alice.cookie } })
    ).json()) as { imports: Array<{ jobId: string }> };
    expect(aliceImports.imports.map((i) => i.jobId)).toContain('job_import_alice');

    // Bob (pourtant dans le MÊME foyer) ne voit AUCUN de ces 3 jobs et se fait refuser tout accès direct
    const bobJobs = (await (await app.request('/api/jobs', { headers: { Cookie: bob.cookie } })).json()) as {
      jobs: Array<{ id: string }>;
    };
    expect(bobJobs.jobs).toEqual([]);

    const bobPhotos = (await (
      await app.request('/api/jobs/photo/history', { headers: { Cookie: bob.cookie } })
    ).json()) as { jobs: Array<{ id: string }> };
    expect(bobPhotos.jobs).toEqual([]);

    const bobVoices = (await (
      await app.request('/api/jobs/voice/history', { headers: { Cookie: bob.cookie } })
    ).json()) as { jobs: Array<{ id: string }> };
    expect(bobVoices.jobs).toEqual([]);

    const bobImports = (await (
      await app.request('/api/me/imports', { headers: { Cookie: bob.cookie } })
    ).json()) as { imports: Array<{ jobId: string }> };
    expect(bobImports.imports).toEqual([]);

    const bobPhotoArchive = await app.request('/api/jobs/photo/job_photo_alice/archive', {
      method: 'POST',
      headers: { Cookie: bob.cookie }
    });
    expect(bobPhotoArchive.status).toBe(403);

    const bobVoiceArchive = await app.request('/api/jobs/voice/job_voice_alice/archive', {
      method: 'POST',
      headers: { Cookie: bob.cookie }
    });
    expect(bobVoiceArchive.status).toBe(403);

    const bobImportReport = await app.request('/api/me/imports/job_import_alice/report', {
      headers: { Cookie: bob.cookie }
    });
    expect(bobImportReport.status).toBe(404);

    const bobCancelPhoto = await app.request('/api/jobs/job_photo_alice/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bob.cookie },
      body: JSON.stringify({ mode: 'discard' })
    });
    expect(bobCancelPhoto.status).toBe(403);
  });

  it('bloque le détournement de publicToken /api/contact par un anonyme connaissant l’e-mail d’un utilisateur (CRITIQUE-1)', async () => {
    const ctx = createTestAppContext({
      envOverrides: { ADMIN_EMAIL: 'admin@example.com', CONTACT_TO_EMAIL: 'contact@example.com' },
      mailSender: { sendEmail: async () => ({ sent: true, providerId: 'test_msg' }) }
    });
    cleanups.push(ctx.cleanup);
    const { app } = ctx.appCtx;

    const alice = await registerTestUser(app, { username: 'AliceSupport', email: 'alice.support@example.com' });

    // Alice (connectée) ouvre un échange support privé
    const aliceContactRes = await app.request('/api/contact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie, 'cf-connecting-ip': '198.51.100.10' },
      body: JSON.stringify({
        email: 'alice.support@example.com',
        category: 'question',
        subject: 'Question privée',
        message: 'Contenu strictement confidentiel d’Alice pour le support.'
      })
    });
    expect(aliceContactRes.status).toBe(200);
    const aliceThread = (await aliceContactRes.json()) as { threadId: string; publicToken: string };
    expect(aliceThread.publicToken).toMatch(/^[a-f0-9]{32}$/);

    // Un attaquant non connecté soumet un message avec l'adresse e-mail d'Alice
    const attackerRes = await app.request('/api/contact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.99' },
      body: JSON.stringify({
        email: 'alice.support@example.com',
        category: 'question',
        subject: 'Tentative lecture',
        message: 'Bonjour, je tente d’accéder au fil d’Alice.'
      })
    });
    expect(attackerRes.status).toBe(200);
    const attackerThread = (await attackerRes.json()) as { threadId: string; publicToken: string };

    // Doit créer un fil séparé : JAMAIS le même threadId ni le même publicToken !
    expect(attackerThread.threadId).not.toBe(aliceThread.threadId);
    expect(attackerThread.publicToken).not.toBe(aliceThread.publicToken);

    // La lecture du fil de l'attaquant ne contient aucun message d'Alice
    const attackerRead = await app.request(`/api/contact/threads/${attackerThread.publicToken}`);
    expect(attackerRead.status).toBe(200);
    const attackerReadBody = JSON.stringify(await attackerRead.json());
    expect(attackerReadBody).not.toContain('strictement confidentiel d’Alice');
  });

  it('révoque effectivement tous les accès Amis lors de la régénération du code PUB-... et masque shareToken sur removedFriends (CRITIQUE-2)', async () => {
    const ctx = createTestAppContext();
    cleanups.push(ctx.cleanup);
    const { app } = ctx.appCtx;
    const { libraryRepo } = ctx.appCtx.repos;

    const owner = await registerTestUser(app, { username: 'OwnerPub', email: 'owner.pub@example.com' });
    const friend = await registerTestUser(app, { username: 'FriendPub', email: 'friend.pub@example.com' });
    const removedFriend = await registerTestUser(app, { username: 'RemovedPub', email: 'removed.pub@example.com' });

    const ownerLibBefore = libraryRepo.findLibraryById(owner.libraryId)!;
    const oldToken = ownerLibBefore.friend_share_token;

    // Les deux amis s'abonnent avec l'ancien lien PUB-...
    expect(
      (
        await app.request('/api/social/friends', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: friend.cookie },
          body: JSON.stringify({ shareToken: oldToken })
        })
      ).status
    ).toBe(201);
    expect(
      (
        await app.request('/api/social/friends', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: removedFriend.cookie },
          body: JSON.stringify({ shareToken: oldToken })
        })
      ).status
    ).toBe(201);

    // removedFriend retire l'ami : son shareToken ne doit déjà plus être divulgué dans removedFriends
    await app.request(`/api/social/friends/${owner.libraryId}`, {
      method: 'DELETE',
      headers: { Cookie: removedFriend.cookie }
    });
    const removedBefore = (await (
      await app.request('/api/social/friends', { headers: { Cookie: removedFriend.cookie } })
    ).json()) as { removedFriends: Array<{ libraryId: string; shareToken: string }> };
    expect(removedBefore.removedFriends).toHaveLength(1);
    expect(removedBefore.removedFriends[0].shareToken).toBe('');

    // Le propriétaire régénère son code PUB-...
    const regenRes = await app.request('/api/social/tokens/regenerate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ tokenType: 'friend' })
    });
    expect(regenRes.status).toBe(200);
    const { newCode } = (await regenRes.json()) as { newCode: string };
    expect(newCode).not.toBe(oldToken);

    // L'ancien lien est invalide (404)
    expect((await app.request(`/api/social/share/${oldToken}`, { headers: { Cookie: friend.cookie } })).status).toBe(
      404
    );

    // Les anciens amis (actifs ET retirés) ne reçoivent JAMAIS le nouveau token et ne peuvent plus restaurer
    const friendListAfter = (await (
      await app.request('/api/social/friends', { headers: { Cookie: friend.cookie } })
    ).json()) as { friends: unknown[]; removedFriends: unknown[] };
    expect(friendListAfter.friends).toEqual([]);
    expect(friendListAfter.removedFriends).toEqual([]);
    expect(JSON.stringify(friendListAfter)).not.toContain(newCode);

    const removedListAfter = (await (
      await app.request('/api/social/friends', { headers: { Cookie: removedFriend.cookie } })
    ).json()) as { friends: unknown[]; removedFriends: unknown[] };
    expect(removedListAfter.removedFriends).toEqual([]);
    expect(JSON.stringify(removedListAfter)).not.toContain(newCode);
  });

  it('bloque tous les IDOR inter-foyers sur livres manuels privés et séries personnalisées privées', async () => {
    const ctx = createTestAppContext({ connectors: emptyConnectors });
    cleanups.push(ctx.cleanup);
    const { app } = ctx.appCtx;
    const { catalogRepo, jobRepo } = ctx.appCtx.repos;

    const foyerA = await registerTestUser(app, { username: 'FoyerA', email: 'foyera@example.com' });
    const foyerB = await registerTestUser(app, { username: 'FoyerB', email: 'foyerb@example.com' });

    // Foyer A crée un livre manuel privé rattaché à une nouvelle série personnalisée privée
    const createRes = await app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: foyerA.cookie },
      body: JSON.stringify({
        title: 'Manuscrit Secret Foyer A',
        authors: ['Auteur Confidentiel A'],
        seriesName: 'Série Secrète Foyer A',
        oneShot: false,
        expandSeries: false,
        isIntegral: false,
        includedVolumes: [],
        genres: [],
        ownershipStatus: 'owned',
        isbn13: '9782123456803'
      })
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { book: { id: string; seriesId: string } };
    const privBookId = created.book.id;
    const privSeriesId = created.book.seriesId;
    expect(privBookId).toBeTruthy();
    expect(privSeriesId).toBeTruthy();

    // 1. Foyer B ne peut pas lire la série privée de Foyer A ni la trouver via la recherche catalogue
    expect((await app.request(`/api/series/${privSeriesId}`, { headers: { Cookie: foyerB.cookie } })).status).toBe(404);
    const searchB = (await (
      await app.request('/api/search/catalog', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: foyerB.cookie },
        body: JSON.stringify({ series: 'Série Secrète Foyer A' })
      })
    ).json()) as { series: unknown[]; books: unknown[] };
    expect(searchB.series).toEqual([]);
    expect(searchB.books).toEqual([]);

    // 2. Foyer B ne peut pas appeler replace / mute / preview-edition sur le livre privé de Foyer A
    const replaceB = await app.request(`/api/books/${privBookId}/replace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: foyerB.cookie },
      body: JSON.stringify({ targetIsbn13: '9782123456803' })
    });
    expect(replaceB.status).toBe(404);
    // Vérifie que l'édition ISBN du livre privé de Foyer A n'a pas été détachée
    expect(catalogRepo.findBookByIsbn13('9782123456803', foyerA.libraryId)?.id).toBe(privBookId);

    const muteB = await app.request(`/api/library/manual-matches/${privBookId}/mute`, {
      method: 'POST',
      headers: { Cookie: foyerB.cookie }
    });
    expect(muteB.status).toBe(404);

    const previewCoversB = await app.request(`/api/series/${privSeriesId}/covers/preview-edition`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: foyerB.cookie },
      body: JSON.stringify({
        sourceBookId: privBookId,
        targetEdition: { publisher: 'Casterman' }
      })
    });
    expect(previewCoversB.status).toBe(404);

    // 3. Foyer B ne peut pas exfiltrer le livre privé de Foyer A via POST /api/me/imports/:jobId/report/action
    const now = new Date().toISOString();
    jobRepo.createJob({
      id: 'job_imp_b',
      type: 'collection_import',
      userId: foyerB.userId,
      libraryId: foyerB.libraryId,
      payload: {
        userId: foyerB.userId,
        libraryId: foyerB.libraryId,
        filename: 'probe.csv',
        defaultStatus: 'owned',
        skippedNoneCount: 0,
        rows: []
      },
      progressTotal: 1,
      now
    });
    jobRepo.completeJob(
      'job_imp_b',
      {
        filename: 'probe.csv',
        totalRows: 1,
        importedCount: 0,
        resolvedByIsbnCount: 0,
        resolvedBySearchCount: 0,
        skippedCount: 0,
        unmatchedCount: 1,
        unmatched: [],
        items: [
          {
            rowNumber: 1,
            input: {
              isbn: null,
              title: 'Probe',
              series: null,
              volumeNumber: null,
              author: null,
              publisher: null,
              isIntegral: null,
              includedVolumes: [],
              testCategory: null,
              notes: null,
              inputProfile: 'title_only'
            },
            status: 'unmatched',
            resolutionChannel: 'unmatched',
            unmatchedReason: 'catalog_not_found',
            durationMs: 5,
            resolvedBookId: null,
            resolvedIsbn13: null,
            snapshot: null
          }
        ]
      },
      1,
      now
    );

    const importResolveB = await app.request('/api/me/imports/job_imp_b/report/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: foyerB.cookie },
      body: JSON.stringify({ rowNumber: 1, action: 'resolve', resolvedBookId: privBookId })
    });
    expect(importResolveB.status).toBe(404);

    // 4. Foyer B ne peut ni extraire les auteurs du livre privé via /api/series/attach, ni l'exclure via /exclude
    const attachB = await app.request('/api/series/attach', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: foyerB.cookie },
      body: JSON.stringify({ bookIds: [privBookId], newSeriesName: 'Probe Series B' })
    });
    expect(attachB.status).toBe(200);
    const attachBody = (await attachB.json()) as { targetSeriesId: string; updatedCount: number };
    expect(attachBody.updatedCount).toBe(0);
    const probeSeries = catalogRepo.findSeriesById(attachBody.targetSeriesId)!;
    expect(probeSeries.primary_authors_json).not.toContain('Auteur Confidentiel A');
    expect(probeSeries.private_library_id).toBe(foyerB.libraryId);

    const excludeB = await app.request(`/api/series/${attachBody.targetSeriesId}/exclude`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: foyerB.cookie },
      body: JSON.stringify({ bookIds: [privBookId] })
    });
    expect(excludeB.status).toBe(200);
    const excludeBody = (await excludeB.json()) as { excludedCount: number };
    expect(excludeBody.excludedCount).toBe(0);
  });
});

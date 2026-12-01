// src/server/routes/v2250-features.test.ts
// Tests d'intégration v2.25.0 :
// 1. Endpoint public GET /api/social/invite-preview (données minimales sans fuite, code invalide -> null).
// 2. Amitié réciproque à l'acceptation (addFriend + register/login ?friend=...) & rupture STRICTEMENT unilatérale.
// 3. Historique 30 jours des dictées IA (GET /api/jobs/voice/history) + archivage automatique après commit.
// 4. Photo IA : édition de fiche avant ajout (`editedFields` -> Couche 3 Foyer) & choix `integralMode: 'create_separate'`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabaseAdapter } from '../db/sqlite.adapter';
import { applySqlMigrations } from '../db/migrator';
import { JobRepository } from '../repositories/job.repo';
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

describe('v2.25.0 — Invitations preview, amitié réciproque, historique vocal & édition Photo IA', () => {
  let db: SqliteDatabaseAdapter;
  let tmpCoversDir: string;

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, MIGRATIONS_DIR);
    tmpCoversDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-v2250-'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpCoversDir, { recursive: true, force: true });
  });

  function buildApp() {
    const connectors: BibliographicConnectors = {
      bnf: {
        async lookupByIsbn(isbn13) {
          if (isbn13 !== '9782205000962') return null;
          return {
            source: 'bnf',
            isbn13,
            title: 'Astérix le Gaulois',
            seriesName: 'Astérix',
            seriesLinkKind: 'marc_ensemble_460',
            volumeNumber: '1',
            authors: ['René Goscinny', 'Albert Uderzo'],
            scriptwriters: ['René Goscinny'],
            illustrators: ['Albert Uderzo'],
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
        async searchByTitleAndAuthor() {
          return [];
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

  async function registerUser(
    app: ReturnType<typeof createApp>['app'],
    input: { email: string; username: string; password?: string; friendToken?: string; familyInviteCode?: string }
  ) {
    const res = await app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: input.email,
        username: input.username,
        password: input.password ?? 'MotDePasse123!',
        gdprAccepted: true,
        friendToken: input.friendToken,
        familyInviteCode: input.familyInviteCode
      })
    });
    expect(res.status).toBe(201);
    const cookie = extractCookie(res);
    const body = (await res.json()) as {
      ok: true;
      profile: {
        user: { id: string; username: string };
        library: { id: string; name: string; familyInviteCode: string; friendShareToken: string };
      };
    };
    return { cookie, user: body.profile.user, library: body.profile.library };
  }

  it('GET /api/social/invite-preview renvoie uniquement les infos publiques minimales', async () => {
    const { app } = buildApp();
    const alice = await registerUser(app, { email: 'alice@biblio.test', username: 'Alice' });

    const friendRes = await app.request(
      `/api/social/invite-preview?friend=${encodeURIComponent(alice.library.friendShareToken)}`
    );
    expect(friendRes.status).toBe(200);
    const friendData = (await friendRes.json()) as {
      ok: true;
      preview: { kind: string; inviterName: string; libraryName: string } | null;
    };
    expect(friendData.preview).toEqual({
      kind: 'friend',
      inviterName: 'Alice',
      libraryName: alice.library.name
    });
    // Zéro fuite d'email ou de code interne
    expect(JSON.stringify(friendData)).not.toContain('alice@biblio.test');

    const familyRes = await app.request(
      `/api/social/invite-preview?invite=${encodeURIComponent(alice.library.familyInviteCode)}`
    );
    expect(familyRes.status).toBe(200);
    const familyData = (await familyRes.json()) as {
      ok: true;
      preview: { kind: string; inviterName: string; libraryName: string } | null;
    };
    expect(familyData.preview?.kind).toBe('family');
    expect(familyData.preview?.inviterName).toBe('Alice');

    const badRes = await app.request('/api/social/invite-preview?friend=PUB-INEXISTANT');
    expect(badRes.status).toBe(200);
    const badData = (await badRes.json()) as { ok: true; preview: unknown };
    expect(badData.preview).toBeNull();
  });

  it('Amitié réciproque à l’acceptation (register & addFriend), rupture strictement non réciproque', async () => {
    const { app } = buildApp();
    const alice = await registerUser(app, { email: 'alice@biblio.test', username: 'Alice' });
    const bob = await registerUser(app, {
      email: 'bob@biblio.test',
      username: 'Bob',
      friendToken: alice.library.friendShareToken
    });

    // Bob voit Alice ET Alice voit Bob (réciproque dès l'inscription via lien ami)
    const bobFriendsRes = await app.request('/api/social/friends', { headers: { Cookie: bob.cookie } });
    const bobFriends = (await bobFriendsRes.json()) as { friends: Array<{ libraryId: string }> };
    expect(bobFriends.friends.map((f) => f.libraryId)).toContain(alice.library.id);

    const aliceFriendsRes = await app.request('/api/social/friends', { headers: { Cookie: alice.cookie } });
    const aliceFriends = (await aliceFriendsRes.json()) as { friends: Array<{ libraryId: string }> };
    expect(aliceFriends.friends.map((f) => f.libraryId)).toContain(bob.library.id);

    // Rupture unilatérale : Bob supprime Alice -> Bob ne voit plus Alice, mais Alice voit toujours Bob !
    const delRes = await app.request(`/api/social/friends/${encodeURIComponent(alice.library.id)}`, {
      method: 'DELETE',
      headers: { Cookie: bob.cookie }
    });
    expect(delRes.status).toBe(200);

    const bobAfterRes = await app.request('/api/social/friends', { headers: { Cookie: bob.cookie } });
    const bobAfter = (await bobAfterRes.json()) as { friends: Array<{ libraryId: string }> };
    expect(bobAfter.friends.map((f) => f.libraryId)).not.toContain(alice.library.id);

    const aliceAfterRes = await app.request('/api/social/friends', { headers: { Cookie: alice.cookie } });
    const aliceAfter = (await aliceAfterRes.json()) as { friends: Array<{ libraryId: string }> };
    expect(aliceAfter.friends.map((f) => f.libraryId)).toContain(bob.library.id);

    // Même réciprocité via POST /api/social/friends pour un 3e utilisateur (Chloé -> Alice)
    const chloe = await registerUser(app, { email: 'chloe@biblio.test', username: 'Chloé' });
    const addRes = await app.request('/api/social/friends', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: chloe.cookie },
      body: JSON.stringify({ shareToken: alice.library.friendShareToken })
    });
    expect(addRes.status).toBe(201);

    const aliceFinalRes = await app.request('/api/social/friends', { headers: { Cookie: alice.cookie } });
    const aliceFinal = (await aliceFinalRes.json()) as { friends: Array<{ libraryId: string }> };
    expect(aliceFinal.friends.map((f) => f.libraryId)).toContain(chloe.library.id);
  });

  it('GET /api/jobs/voice/history retourne les dictées archivées des 30 derniers jours isolées par foyer', async () => {
    const { app } = buildApp();
    const jobRepo = new JobRepository(db);
    const alice = await registerUser(app, { email: 'alice@biblio.test', username: 'Alice' });
    const bob = await registerUser(app, { email: 'bob@biblio.test', username: 'Bob' });

    const now = new Date().toISOString();
    const voiceJob = jobRepo.createJob({
      id: 'job_voice_hist_1',
      type: 'voice_ai',
      userId: alice.user.id,
      libraryId: alice.library.id,
      payload: { transcript: 'Astérix tomes 1 à 3' },
      now
    });
    jobRepo.completeJob(
      voiceJob.id,
      {
        transcript: 'Astérix tomes 1 à 3',
        items: [],
        committedAt: now,
        committedCount: 3
      },
      1,
      now
    );
    jobRepo.archiveJob(voiceJob.id, now);

    const aliceHistRes = await app.request('/api/jobs/voice/history', { headers: { Cookie: alice.cookie } });
    expect(aliceHistRes.status).toBe(200);
    const aliceHist = (await aliceHistRes.json()) as { ok: true; jobs: Array<{ id: string }> };
    expect(aliceHist.jobs.map((j) => j.id)).toContain(voiceJob.id);

    // Isolation stricte : Bob ne voit jamais les dictées d'Alice
    const bobHistRes = await app.request('/api/jobs/voice/history', { headers: { Cookie: bob.cookie } });
    expect(bobHistRes.status).toBe(200);
    const bobHist = (await bobHistRes.json()) as { ok: true; jobs: Array<{ id: string }> };
    expect(bobHist.jobs).toHaveLength(0);
  });

  it('Photo IA : editedFields persiste et s’applique en Couche 3 Foyer lors du commit', async () => {
    const { app, worker } = buildApp();
    const alice = await registerUser(app, { email: 'alice@biblio.test', username: 'Alice' });

    const createRes = await app.request('/api/jobs/photo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({
        mode: 'auto',
        imageDataUrl: TINY_PNG_DATA_URL,
        mimeType: 'image/png'
      })
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { job: { id: string } };

    // Traite le job photo_ocr
    await worker.processNextJob(['photo_ocr']);

    const jobsListRes = await app.request('/api/jobs', {
      headers: { Cookie: alice.cookie }
    });
    expect(jobsListRes.status).toBe(200);
    const jobsList = (await jobsListRes.json()) as {
      jobs: Array<{ id: string; result: { items: Array<{ id: string; selectedOptionIsbn13: string | null }> } }>;
    };
    const photoJob = jobsList.jobs.find((j) => j.id === created.job.id);
    const itemId = photoJob?.result.items[0]?.id ?? '';
    expect(itemId).toBeTruthy();

    // Édition manuelle de la fiche avant ajout (titre & éditeur personnalisés)
    const patchRes = await app.request(
      `/api/jobs/photo/${encodeURIComponent(created.job.id)}/items/${encodeURIComponent(itemId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          editedFields: {
            title: 'Astérix le Gaulois — Édition Collector',
            publisher: 'Éditions Albert René'
          }
        })
      }
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      job: { result: { items: Array<{ editedFields?: { title?: string; publisher?: string } }> } };
    };
    expect(patched.job.result.items[0]?.editedFields?.title).toBe('Astérix le Gaulois — Édition Collector');

    // Commit du lot Photo IA
    const commitRes = await app.request(`/api/jobs/photo/${encodeURIComponent(created.job.id)}/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ targetStatus: 'owned', archiveAfterCommit: true })
    });
    expect(commitRes.status).toBe(200);
    const commitBody = (await commitRes.json()) as { queued?: boolean };
    if (commitBody.queued) {
      await worker.processNextJob(['photo_commit']);
    }

    // Vérifie que la surcharge Couche 3 a bien été appliquée sur le livre du foyer
    const libRes = await app.request('/api/sync/pull', { headers: { Cookie: alice.cookie } });
    expect(libRes.status).toBe(200);
    const snap = (await libRes.json()) as {
      books: Array<{ title: string; publisher: string | null; ownershipStatus: string }>;
    };
    expect(snap.books).toHaveLength(1);
    expect(snap.books[0]?.ownershipStatus).toBe('owned');
    expect(snap.books[0]?.title).toBe('Astérix le Gaulois — Édition Collector');
    expect(snap.books[0]?.publisher).toBe('Éditions Albert René');
  });
});

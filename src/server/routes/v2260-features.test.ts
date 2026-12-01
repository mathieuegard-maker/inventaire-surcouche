// src/server/routes/v2260-features.test.ts
// Tests unitaires & d'intégration v2.26.0 :
// 1. Chiffrement Web Push RFC 8291 (`aes128gcm`) : déchiffrement réel côté abonné prouvant la transmission exacte de `{ title, body, url }`.
// 2. Notification Push Dictée IA (`POST /api/jobs/voice/analyze` avec `notifyOnComplete: true`) -> URL `/scan?tab=voice`.
// 3. Rôles créateurs (`scriptwriters`, `illustrators`, `colorists`) en création manuelle et édition Photo IA (`editedFields`).
// 4. Compteur Série avec intégrale sans plage (`includedVolumes: []`, ex. S.O.S. Bonheur) + `totalActiveBooksCount` sur `/api/sync/pull`.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabaseAdapter } from '../db/sqlite.adapter';
import { applySqlMigrations } from '../db/migrator';
import { loadServerConfig } from '../config';
import { createApp } from '../app';
import { createWebPushConnector, encryptWebPushPayload, type WebPushSender } from '../connectors/webpush.connector';
import type { BibliographicConnectors } from '../connectors/types';
import type { GeminiConnector } from '../connectors/gemini.connector';

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') || '';
  const m = raw.match(/biblio_session=([^;]+)/);
  if (!m) throw new Error('Cookie manquant');
  return `biblio_session=${m[1]}`;
}

/** Déchiffre un paquet RFC 8291 / RFC 8188 (`aes128gcm`) avec la clé privée ECDH de l'abonné. */
function decryptAes128GcmPayload(
  encrypted: Buffer,
  uaEcdh: crypto.ECDH,
  authSecret: Buffer
): string {
  const salt = encrypted.subarray(0, 16);
  const recordSize = encrypted.readUInt32BE(16);
  expect(recordSize).toBe(4096);
  const idLen = encrypted[20];
  expect(idLen).toBe(65);
  const asPublicRaw = encrypted.subarray(21, 21 + idLen);
  const body = encrypted.subarray(21 + idLen);
  const ciphertext = body.subarray(0, body.length - 16);
  const authTag = body.subarray(body.length - 16);

  const sharedSecret = uaEcdh.computeSecret(asPublicRaw);
  const uaPublicRaw = uaEcdh.getPublicKey();
  const ikmInfo = Buffer.concat([Buffer.from('WebPush: info\x00', 'utf8'), uaPublicRaw, asPublicRaw]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, ikmInfo, 32));
  const cek = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\x00', 'utf8'), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\x00', 'utf8'), 12)
  );

  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(authTag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  // Retire le délimiteur final RFC 8188 (0x02) et éventuel padding nul
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end--;
  expect(padded[end]).toBe(0x02);
  return padded.subarray(0, end).toString('utf8');
}

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations');

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('v2.26.0 — Web Push RFC 8291, Dictée IA Push, créateurs détaillés & intégrale sans plage', () => {
  let db: SqliteDatabaseAdapter;
  let tmpCoversDir: string;

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, MIGRATIONS_DIR);
    tmpCoversDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-v2260-'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpCoversDir, { recursive: true, force: true });
  });

  it('chiffre le payload Web Push en RFC 8291 (aes128gcm) et transmet le vrai { title, body, url }', async () => {
    // Génère une vraie paire VAPID + une vraie paire abonné navigateur
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const vapidJwk = privateKey.export({ format: 'jwk' }) as { x: string; y: string };
    const vapidPublicKey = Buffer.concat([
      Buffer.from([0x04]),
      Buffer.from(vapidJwk.x, 'base64url'),
      Buffer.from(vapidJwk.y, 'base64url')
    ]).toString('base64url');

    const uaEcdh = crypto.createECDH('prime256v1');
    uaEcdh.generateKeys();
    const authSecret = crypto.randomBytes(16);
    const p256dh = uaEcdh.getPublicKey().toString('base64url');
    const auth = authSecret.toString('base64url');

    // Vérification directe encryptWebPushPayload
    const rawMsg = {
      title: 'Ma Biblio — Photo IA terminée',
      body: '3 livre(s) identifié(s), prêts à valider.',
      url: '/scan?tab=photo'
    };
    const encrypted = encryptWebPushPayload(p256dh, auth, JSON.stringify(rawMsg));
    expect(encrypted).not.toBeNull();
    const decryptedDirect = JSON.parse(decryptAes128GcmPayload(encrypted!, uaEcdh, authSecret));
    expect(decryptedDirect).toEqual(rawMsg);

    // Vérification complète via createWebPushConnector + en-têtes HTTP
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Uint8Array | null = null;
    const connector = createWebPushConnector({
      vapidPublicKey,
      vapidPrivateJwk: JSON.stringify(vapidJwk),
      vapidSubject: 'mailto:test@mabibliocloud.fr',
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        capturedBody = init?.body instanceof Uint8Array ? init.body : null;
        return new Response(null, { status: 201 });
      }) as typeof fetch
    });

    const outcome = await connector.sendNotification(
      { endpoint: 'https://fcm.googleapis.com/fcm/send/fake-token', p256dh, auth },
      rawMsg
    );
    expect(outcome.sent).toBe(true);
    expect(capturedHeaders['Content-Encoding']).toBe('aes128gcm');
    expect(capturedHeaders['Content-Type']).toBe('application/octet-stream');
    expect(capturedHeaders.Authorization).toMatch(/^vapid t=.+, k=/);
    expect(capturedBody).not.toBeNull();

    const decryptedFromHttp = JSON.parse(decryptAes128GcmPayload(Buffer.from(capturedBody!), uaEcdh, authSecret));
    expect(decryptedFromHttp).toEqual(rawMsg);
  });

  function buildApp(opts?: { sentPushes?: Array<{ title: string; body: string; url?: string }> }) {
    const sentPushes = opts?.sentPushes ?? [];
    const webPushSender: WebPushSender = {
      isConfigured: () => true,
      async sendNotification(_target, message) {
        sentPushes.push(message);
        return { sent: true };
      }
    };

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
        return [
          {
            kind: 'single_book',
            title: 'Astérix le Gaulois',
            author: 'René Goscinny',
            confidence: 'high'
          }
        ];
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
      webPushSender,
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
    const body = (await res.json()) as { profile: { user: { id: string }; library: { id: string } } };
    return { cookie, userId: body.profile.user.id, libraryId: body.profile.library.id };
  }

  it('Dictée IA : envoie une notification Web Push pointant vers /scan?tab=voice si notifyOnComplete est activé', async () => {
    const sentPushes: Array<{ title: string; body: string; url?: string }> = [];
    const { app, worker } = buildApp({ sentPushes });
    const alice = await registerUser(app, 'alice-voice@biblio.test', 'Alice');

    // Enregistre un abonnement Web Push pour Alice
    const subRes = await app.request('/api/notifications/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({
        endpoint: 'https://fcm.googleapis.com/fcm/send/voice-test-sub',
        keys: { p256dh: 'dummy-p256dh', auth: 'dummy-auth' }
      })
    });
    expect(subRes.status).toBe(201);

    const analyzeRes = await app.request('/api/jobs/voice/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({
        transcript: 'J’ai Astérix le Gaulois',
        notifyOnComplete: true
      })
    });
    expect(analyzeRes.status).toBe(201);

    await worker.processNextJob(['voice_ai']);

    expect(sentPushes).toHaveLength(1);
    expect(sentPushes[0]?.url).toBe('/scan?tab=voice');
    expect(sentPushes[0]?.title).toContain('Analyse vocale');
  });

  it('Rôles créateurs (scénariste, dessinateur, coloriste) en création manuelle et édition Photo IA', async () => {
    const { app, worker } = buildApp();
    const alice = await registerUser(app, 'alice-creators@biblio.test', 'Alice');

    // 1. Création manuelle avec rôles détaillés
    const manualRes = await app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({
        title: 'S.O.S. Bonheur — Intégrale',
        authors: ['Jean Van Hamme', 'Griffo', 'Bertrand Denoulet'],
        scriptwriters: ['Jean Van Hamme'],
        illustrators: ['Griffo'],
        colorists: ['Bertrand Denoulet'],
        seriesName: 'SOS Bonheur',
        oneShot: false,
        expandSeries: false,
        isIntegral: true,
        includedVolumes: [],
        mainCategory: 'BD',
        genres: ['BD'],
        ownershipStatus: 'owned'
      })
    });
    expect(manualRes.status).toBe(201);
    const manualBody = (await manualRes.json()) as {
      book: { id: string; seriesId: string | null; scriptwriters: string[]; illustrators: string[]; colorists: string[] };
    };
    expect(manualBody.book.scriptwriters).toEqual(['Jean Van Hamme']);
    expect(manualBody.book.illustrators).toEqual(['Griffo']);
    expect(manualBody.book.colorists).toEqual(['Bertrand Denoulet']);

    // Ajoute aussi un tome unitaire NON possédé dans la même série SOS Bonheur (reproduit le cas exact S.O.S. Bonheur)
    const unownedVolRes = await app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({
        title: 'S.O.S. Bonheur T1',
        authors: ['Jean Van Hamme', 'Griffo'],
        seriesId: manualBody.book.seriesId,
        seriesName: 'SOS Bonheur',
        volumeNumber: 1,
        oneShot: false,
        expandSeries: false,
        isIntegral: false,
        includedVolumes: [],
        mainCategory: 'BD',
        genres: ['BD'],
        ownershipStatus: 'none'
      })
    });
    expect(unownedVolRes.status).toBe(201);

    // Vérifie que la série apparaît bien avec ownedCount >= 1 (ne disparaît pas entre Séries et One-shots !)
    // ET que totalActiveBooksCount est exposé sur /api/sync/pull
    const pullRes = await app.request('/api/sync/pull', { headers: { Cookie: alice.cookie } });
    expect(pullRes.status).toBe(200);
    const pullData = (await pullRes.json()) as {
      books: Array<{ id: string }>;
      totalActiveBooksCount: number;
      series: Array<{ id: string; ownedCount: number }>;
    };
    expect(pullData.totalActiveBooksCount).toBe(pullData.books.length);
    const sosSeries = pullData.series.find((s) => s.id === manualBody.book.seriesId);
    expect(sosSeries).toBeTruthy();
    expect(sosSeries!.ownedCount).toBeGreaterThanOrEqual(1);

    // 2. Photo IA : édition avec rôles détaillés -> appliquée en Couche 3 Foyer au commit
    const photoRes = await app.request('/api/jobs/photo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ mode: 'auto', imageDataUrl: TINY_PNG_DATA_URL, mimeType: 'image/png' })
    });
    expect(photoRes.status).toBe(201);
    const photoCreated = (await photoRes.json()) as { job: { id: string } };
    await worker.processNextJob(['photo_ocr']);

    const jobsRes = await app.request('/api/jobs', { headers: { Cookie: alice.cookie } });
    const jobsBody = (await jobsRes.json()) as {
      jobs: Array<{ id: string; result: { items: Array<{ id: string }> } }>;
    };
    const itemId = jobsBody.jobs.find((j) => j.id === photoCreated.job.id)?.result.items[0]?.id ?? '';
    expect(itemId).toBeTruthy();

    const patchRes = await app.request(
      `/api/jobs/photo/${encodeURIComponent(photoCreated.job.id)}/items/${encodeURIComponent(itemId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
        body: JSON.stringify({
          editedFields: {
            authors: ['René Goscinny', 'Albert Uderzo', 'Thierry Mébarki'],
            scriptwriters: ['René Goscinny'],
            illustrators: ['Albert Uderzo'],
            colorists: ['Thierry Mébarki']
          }
        })
      }
    );
    expect(patchRes.status).toBe(200);

    const commitRes = await app.request(`/api/jobs/photo/${encodeURIComponent(photoCreated.job.id)}/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: alice.cookie },
      body: JSON.stringify({ targetStatus: 'owned', archiveAfterCommit: true })
    });
    expect(commitRes.status).toBe(200);
    const commitData = (await commitRes.json()) as { queued?: boolean };
    if (commitData.queued) await worker.processNextJob(['photo_commit']);

    const pullAfter = (await (
      await app.request('/api/sync/pull', { headers: { Cookie: alice.cookie } })
    ).json()) as {
      books: Array<{ title: string; colorists: string[]; scriptwriters: string[]; illustrators: string[] }>;
    };
    const asterix = pullAfter.books.find((b) => b.title.includes('Astérix'));
    expect(asterix).toBeTruthy();
    expect(asterix!.colorists).toEqual(['Thierry Mébarki']);
    expect(asterix!.scriptwriters).toEqual(['René Goscinny']);
    expect(asterix!.illustrators).toEqual(['Albert Uderzo']);
  });
});

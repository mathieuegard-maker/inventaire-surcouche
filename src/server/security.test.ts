// src/server/security.test.ts
// Suite complète de tests défensifs Vague 1 (SEC-01 → SEC-08, SEC-10) + SecurityMonitorService (Push immédiat + digest quotidien).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabaseAdapter } from './db/sqlite.adapter';
import { applySqlMigrations } from './db/migrator';
import { loadServerConfig } from './config';
import { createApp } from './app';
import type { BibliographicConnectors } from './connectors/types';
import type { GeminiConnector } from './connectors/gemini.connector';
import type { MailSender } from './connectors/resend.connector';
import type { WebPushSender } from './connectors/webpush.connector';
import type { DnsLookupFn } from './utils/ssrf-guard.util';
import { isPrivateOrReservedIp, assertSafeWebPushEndpoint } from './utils/ssrf-guard.util';
import { normalizeRateLimitIp } from './middleware/rate-limit.middleware';
import { escapeCsvCell, escapeHtml } from '../shared/utils/sanitize.util';

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') || '';
  const m = raw.match(/biblio_session=([^;]+)/);
  if (!m) throw new Error('Cookie biblio_session absent de la réponse');
  return `biblio_session=${m[1]}`;
}

async function makeTinyPngBuffer(): Promise<Buffer> {
  const w = 120;
  const h = 160;
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 3;
      raw[idx] = (x * 2) % 256;
      raw[idx + 1] = (y * 2) % 256;
      raw[idx + 2] = (x + y) % 256;
    }
  }
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toBuffer();
}

async function makeTinyPngDataUrl(): Promise<string> {
  const buf = await makeTinyPngBuffer();
  return `data:image/png;base64,${buf.toString('base64')}`;
}

function makeEmptyConnectors(): BibliographicConnectors {
  return {
    bnf: {
      async lookupByIsbn() {
        return null;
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
    inventaire: {
      async lookupByIsbn() { return null; },
      async fetchSeriesWorks() { return []; }
    },
    wikidata: {
      async lookupWorkByQid() { return null; },
      async fetchSeriesWorksByQid() { return []; }
    },
    googleBooks: {
      async lookupByIsbn() { return null; }
    },
    openLibrary: { async lookupByIsbn() { return null; } }
  };
}

interface SentEmailRecord {
  to: string;
  subject: string;
  html: string;
}

interface SentPushRecord {
  endpoint: string;
  payload: Record<string, unknown>;
}

describe('Durcissement Sécurité Vague 1 (SEC-01 → SEC-10) & SecurityMonitorService', () => {
  let db: SqliteDatabaseAdapter;
  let tmpCoversDir: string;
  let sentEmails: SentEmailRecord[];
  let sentPushes: SentPushRecord[];
  let mockDnsLookup: DnsLookupFn;
  let mockCoverFetch: typeof fetch;
  let geminiShouldFail: boolean;

  function buildTestApp(overrides?: {
    appEnv?: 'production' | 'dev';
    rateLimitEnabled?: boolean;
    dnsLookup?: DnsLookupFn;
    coverFetchImpl?: typeof fetch;
  }) {
    const config = loadServerConfig({
      NODE_ENV: 'test',
      APP_ENV: overrides?.appEnv ?? 'production',
      ADMIN_EMAIL: 'admin@mabibliocloud.test',
      COVERS_DIR: tmpCoversDir,
      SQLITE_PATH: ':memory:',
      JWT_SECRET: 'test-secret-security-suite-123456',
      GEMINI_API_KEY: 'test-gemini-key',
      MONTHLY_AI_QUOTA: '1'
    });

    const mailSender: MailSender = {
      async sendEmail(input) {
        sentEmails.push({ to: input.to, subject: input.subject, html: input.html });
        return { sent: true, id: `mail_${sentEmails.length}` };
      }
    };

    const webPushSender: WebPushSender = {
      isConfigured: () => true,
      async sendNotification(sub, payload) {
        sentPushes.push({ endpoint: sub.endpoint, payload: { ...payload } });
        return { sent: true };
      }
    };

    const geminiConnector: GeminiConnector = {
      isConfigured: () => true,
      async extractBooksFromImage() {
        if (geminiShouldFail) {
          throw new Error('Gemini temporairement indisponible');
        }
        return [{ title: 'Tintin au Tibet', series: 'Tintin', volumeNumber: '20', confidence: 'high' }];
      }
    };

    return createApp({
      db,
      config,
      mailSender,
      webPushSender,
      connectors: makeEmptyConnectors(),
      geminiConnector,
      coverFetchImpl: overrides?.coverFetchImpl ?? mockCoverFetch,
      dnsLookup: overrides?.dnsLookup ?? mockDnsLookup,
      rateLimitEnabled: overrides?.rateLimitEnabled ?? true
    });
  }

  async function registerUser(
    appCtx: ReturnType<typeof createApp>,
    input: { username: string; email: string; password: string; ip?: string; inviteCode?: string }
  ): Promise<{ cookie: string; userId: string; libraryId: string; shareToken: string; inviteCode: string }> {
    const res = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'cf-connecting-ip': input.ip ?? '198.51.100.10'
      },
      body: JSON.stringify({
        username: input.username,
        email: input.email,
        password: input.password,
        gdprAccepted: true,
        inviteCode: input.inviteCode
      })
    });
    expect(res.status).toBe(201);
    const json = (await res.json()) as {
      profile: {
        user: { id: string };
        library: { id: string; friendShareToken: string; familyInviteCode: string };
      };
    };
    return {
      cookie: extractCookie(res),
      userId: json.profile.user.id,
      libraryId: json.profile.library.id,
      shareToken: json.profile.library.friendShareToken,
      inviteCode: json.profile.library.familyInviteCode
    };
  }

  async function subscribeAdminPush(appCtx: ReturnType<typeof createApp>, adminCookie: string) {
    const res = await appCtx.app.request('/api/notifications/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'cf-connecting-ip': '203.0.113.1'
      },
      body: JSON.stringify({
        endpoint: 'https://fcm.googleapis.com/fcm/send/admin-device-token',
        keys: { p256dh: 'p256dh_admin_key_value', auth: 'auth_admin_secret_val' }
      })
    });
    expect(res.status).toBe(201);
  }

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, path.resolve(process.cwd(), 'migrations'));
    tmpCoversDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-sec-test-'));
    sentEmails = [];
    sentPushes = [];
    geminiShouldFail = false;

    mockDnsLookup = async (hostname: string) => {
      const lower = hostname.toLowerCase();
      if (lower === 'rebinding.evil.test') {
        return [{ address: '10.0.0.5', family: 4 }];
      }
      if (lower === 'lan-alias.evil.test') {
        return [{ address: '192.168.1.254', family: 4 }];
      }
      return [{ address: '93.184.216.34', family: 4 }];
    };

    mockCoverFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://images.public.test/redirect-to-internal.jpg') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://172.17.0.1:8082/health' }
        });
      }
      if (url === 'https://images.public.test/huge-stream.jpg') {
        // Génère un flux > 12 Mo sans en-tête Content-Length pour tester la coupure streaming anti-OOM
        const chunk = new Uint8Array(1024 * 1024); // 1 Mo
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= 14) {
              controller.close();
              return;
            }
            sent++;
            controller.enqueue(chunk);
          }
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'image/jpeg' }
        });
      }
      const png = await makeTinyPngBuffer();
      return new Response(new Uint8Array(png), {
        status: 200,
        headers: { 'content-type': 'image/png' }
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpCoversDir, { recursive: true, force: true });
  });

  // ==================== SEC-01 : Auth Rate-Limit & Reset Brute-Force ====================

  it('SEC-01 : invalide définitivement le code de réinitialisation après 5 échecs et envoie un Push critique immédiat à l’admin', async () => {
    const appCtx = buildTestApp();
    const admin = await registerUser(appCtx, {
      username: 'Admin',
      email: 'admin@mabibliocloud.test',
      password: 'AdminPassword123!',
      ip: '198.51.100.1'
    });
    await subscribeAdminPush(appCtx, admin.cookie);

    const victim = await registerUser(appCtx, {
      username: 'Alice',
      email: 'alice@exemple.test',
      password: 'AlicePassword123!',
      ip: '198.51.100.2'
    });

    // Demande de reset -> récupère le vrai code à 6 chiffres dans l'e-mail envoyé
    const forgotRes = await appCtx.app.request('/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.2' },
      body: JSON.stringify({ identifier: 'alice@exemple.test' })
    });
    expect(forgotRes.status).toBe(200);
    expect(sentEmails.length).toBe(1);
    const codeMatch = sentEmails[0].html.match(/>(\d{6})</);
    expect(codeMatch).not.toBeNull();
    const realCode = codeMatch![1];
    const wrongCode = realCode === '000000' ? '999999' : '000000';

    // 5 mauvaises tentatives depuis l'IP attaquant
    for (let i = 0; i < 5; i++) {
      const badRes = await appCtx.app.request('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.99' },
        body: JSON.stringify({
          identifier: 'alice@exemple.test',
          code: wrongCode,
          newPassword: 'HackedPassword123!'
        })
      });
      expect(badRes.status).toBe(400);
    }

    // À la 6e tentative, même avec le VRAI code, le jeton est définitivement invalidé
    const realAfterLock = await appCtx.app.request('/api/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.99' },
      body: JSON.stringify({
        identifier: 'alice@exemple.test',
        code: realCode,
        newPassword: 'NewValidPassword123!'
      })
    });
    expect(realAfterLock.status).toBe(400);

    // Laisse la promesse Push asynchrone se résoudre
    await new Promise((r) => setTimeout(r, 20));

    // Vérifie l'enregistrement dans security_events + le Push critique immédiat envoyé à l'admin
    const events = appCtx.repos.securityRepo.listRecent(10);
    const bruteEvent = events.find((e) => e.event_type === 'RESET_CODE_BRUTEFORCE');
    expect(bruteEvent).toBeDefined();
    expect(bruteEvent?.severity).toBe('critical');
    expect(bruteEvent?.client_ip).toBe('203.0.113.99');
    expect(bruteEvent?.user_id).toBe(victim.userId);
    expect(bruteEvent?.push_sent).toBe(1);
    expect(sentPushes.length).toBe(1);
    expect(String(sentPushes[0].payload.title)).toContain('RESET_CODE_BRUTEFORCE');
  });

  it('SEC-01 : applique le rate-limiting strict sur /register (3/h) et /login (10/15m) avec Retry-After, alerte Push et anti-tempête 15 min', async () => {
    const appCtx = buildTestApp();
    const admin = await registerUser(appCtx, {
      username: 'Admin',
      email: 'admin@mabibliocloud.test',
      password: 'AdminPassword123!',
      ip: '198.51.100.1'
    });
    await subscribeAdminPush(appCtx, admin.cookie);

    // 3 inscriptions autorisées depuis une même IP, la 4e est bloquée (429)
    for (let i = 1; i <= 3; i++) {
      await registerUser(appCtx, {
        username: `User${i}`,
        email: `user${i}@exemple.test`,
        password: 'ValidPassword123!',
        ip: '198.51.100.50'
      });
    }
    const fourthRegister = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.50' },
      body: JSON.stringify({
        username: 'User4',
        email: 'user4@exemple.test',
        password: 'ValidPassword123!',
        gdprAccepted: true
      })
    });
    expect(fourthRegister.status).toBe(429);
    expect(Number(fourthRegister.headers.get('retry-after'))).toBeGreaterThan(0);

    // Un 5e essai immédiat depuis la même IP est aussi 429 mais NE déclenche PAS un 2e Push (cooldown 15 min)
    const fifthRegister = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.50' },
      body: JSON.stringify({
        username: 'User5',
        email: 'user5@exemple.test',
        password: 'ValidPassword123!',
        gdprAccepted: true
      })
    });
    expect(fifthRegister.status).toBe(429);

    await new Promise((r) => setTimeout(r, 20));
    expect(sentPushes.length).toBe(1);
    expect(String(sentPushes[0].payload.title)).toContain('AUTH_RATE_LIMITED');

    // Rate-limit /login : 10 essais, le 11e renvoie 429
    for (let i = 0; i < 10; i++) {
      const loginRes = await appCtx.app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.77' },
        body: JSON.stringify({ identifier: 'user1@exemple.test', password: 'WrongPassword!' })
      });
      expect(loginRes.status).toBe(401);
    }
    const eleventhLogin = await appCtx.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.77' },
      body: JSON.stringify({ identifier: 'user1@exemple.test', password: 'WrongPassword!' })
    });
    expect(eleventhLogin.status).toBe(429);

    // Mot de passe < 8 caractères rejeté à l'inscription
    const shortPwdRes = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.88' },
      body: JSON.stringify({
        username: 'ShortPwd',
        email: 'short@exemple.test',
        password: '1234567',
        gdprAccepted: true
      })
    });
    expect(shortPwdRes.status).toBe(400);
  });

  // ==================== SEC-02 : Garde SSRF (Covers + Redirections + DNS + WebPush + Streaming) ====================

  it('SEC-02 : bloque toute tentative SSRF sur /api/covers/import-url (IP privées, localhost, DNS rebinding, redirect 302 interne, flux > 12 Mo) et alerte l’admin', async () => {
    // Vérifications unitaires de la table d'IP réservées IPv4 / IPv6 / IPv4-mapped
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('10.1.2.3')).toBe(true);
    expect(isPrivateOrReservedIp('172.17.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('192.168.1.1')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('fe80::1')).toBe(true);
    expect(isPrivateOrReservedIp('fc00::1')).toBe(true);
    expect(isPrivateOrReservedIp('93.184.216.34')).toBe(false);

    const appCtx = buildTestApp();
    const admin = await registerUser(appCtx, {
      username: 'Admin',
      email: 'admin@mabibliocloud.test',
      password: 'AdminPassword123!',
      ip: '198.51.100.1'
    });
    await subscribeAdminPush(appCtx, admin.cookie);

    const attacker = await registerUser(appCtx, {
      username: 'Attacker',
      email: 'attacker@exemple.test',
      password: 'ValidPassword123!',
      ip: '203.0.113.55'
    });

    const blockedUrls = [
      'http://127.0.0.1:8082/health',
      'http://192.168.1.1/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://localhost:8081/',
      'https://rebinding.evil.test/cover.jpg',
      'https://lan-alias.evil.test/cover.jpg',
      'https://images.public.test/redirect-to-internal.jpg'
    ];

    for (const url of blockedUrls) {
      const res = await appCtx.app.request('/api/covers/import-url', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: attacker.cookie,
          'cf-connecting-ip': '203.0.113.55'
        },
        body: JSON.stringify({ url })
      });
      expect(res.status, `URL aurait dû être bloquée: ${url}`).toBe(400);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe('SSRF_BLOCKED_URL');
    }

    // Flux surdimensionné (> 12 Mo sans Content-Length) coupé en streaming anti-OOM
    const hugeRes = await appCtx.app.request('/api/covers/import-url', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: attacker.cookie,
        'cf-connecting-ip': '203.0.113.55'
      },
      body: JSON.stringify({ url: 'https://images.public.test/huge-stream.jpg' })
    });
    expect(hugeRes.status).toBe(400);

    // URL publique légitime toujours acceptée
    const okRes = await appCtx.app.request('/api/covers/import-url', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: attacker.cookie,
        'cf-connecting-ip': '203.0.113.55'
      },
      body: JSON.stringify({ url: 'https://images.public.test/valid-cover.png' })
    });
    expect(okRes.status).toBe(201);

    await new Promise((r) => setTimeout(r, 20));
    const ssrfEvents = appCtx.repos.securityRepo
      .listRecent(50)
      .filter((e) => e.event_type === 'SSRF_BLOCKED');
    expect(ssrfEvents.length).toBe(blockedUrls.length);
    // 1 seul Push malgré 7 tentatives (cooldown anti-tempête par IP)
    expect(sentPushes.length).toBe(1);
    expect(String(sentPushes[0].payload.title)).toContain('SSRF_BLOCKED');
  });

  it('SEC-02 : restreint POST /api/notifications/push aux endpoints Web Push officiels et bloque toute cible arbitraire/privée', async () => {
    const appCtx = buildTestApp();
    const user = await registerUser(appCtx, {
      username: 'UserPush',
      email: 'push@exemple.test',
      password: 'ValidPassword123!',
      ip: '198.51.100.12'
    });

    const badEndpoints = [
      'http://192.168.1.10/hook',
      'https://127.0.0.1:8082/internal',
      'https://evil.exemple.com/push'
    ];
    for (const endpoint of badEndpoints) {
      const res = await appCtx.app.request('/api/notifications/push', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: user.cookie,
          'cf-connecting-ip': '198.51.100.12'
        },
        body: JSON.stringify({
          endpoint,
          keys: { p256dh: 'valid_p256dh_key_value', auth: 'valid_auth_key_value' }
        })
      });
      expect(res.status).toBe(400);
    }

    // Endpoints légitimes acceptés (FCM, Mozilla, Apple, Windows)
    await expect(
      assertSafeWebPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc', {
        dnsLookup: mockDnsLookup
      })
    ).resolves.toBeInstanceOf(URL);
    await expect(
      assertSafeWebPushEndpoint('https://web.push.apple.com/Q123456', {
        dnsLookup: mockDnsLookup
      })
    ).resolves.toBeInstanceOf(URL);
  });

  // ==================== SEC-03 & SEC-04 : Photo IA privée + Anti-bypass quota + Concurrence Import ====================

  it('SEC-03 & SEC-04 : isole les aperçus Photo IA hors de /api/covers (auth + foyer requis), supprime le fichier à la suppression et bloque tout contournement de quota', async () => {
    const appCtx = buildTestApp();
    const userA = await registerUser(appCtx, {
      username: 'FoyerA',
      email: 'foyera@exemple.test',
      password: 'ValidPassword123!',
      ip: '198.51.100.20'
    });
    const userB = await registerUser(appCtx, {
      username: 'FoyerB',
      email: 'foyerb@exemple.test',
      password: 'ValidPassword123!',
      ip: '198.51.100.21'
    });

    const photoDataUrl = await makeTinyPngDataUrl();
    const createRes = await appCtx.app.request('/api/jobs/photo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userA.cookie },
      body: JSON.stringify({ mode: 'shelf', imageDataUrl: photoDataUrl })
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      job: { id: string };
    };
    const jobId = created.job.id;

    // 1. Exécute le job (passe à 'done') puis vérifie la clé privée prv_... et l'URL authentifiée
    await appCtx.worker.processNextJob();
    const jobsRes = await appCtx.app.request('/api/jobs', { headers: { Cookie: userA.cookie } });
    const jobsBody = (await jobsRes.json()) as {
      jobs: Array<{ id: string; result: { previewCoverKey: string; previewUrl: string } }>;
    };
    const finishedJob = jobsBody.jobs.find((j) => j.id === jobId)!;
    const previewKey = finishedJob.result.previewCoverKey;
    expect(previewKey).toMatch(/^prv_/);
    expect(finishedJob.result.previewUrl).toBe(`/api/jobs/photo/${jobId}/preview`);

    // 2. L'endpoint public /api/covers/:key NE sert JAMAIS une preview privée
    const publicRes = await appCtx.app.request(`/api/covers/${previewKey}`);
    expect(publicRes.status).toBe(404);

    // 3. /api/jobs/photo/:id/preview exige authentification (401) et appartenance au foyer (403 pour Foyer B)
    const unauthPreview = await appCtx.app.request(`/api/jobs/photo/${jobId}/preview`);
    expect(unauthPreview.status).toBe(401);

    const otherHouseholdPreview = await appCtx.app.request(`/api/jobs/photo/${jobId}/preview`, {
      headers: { Cookie: userB.cookie }
    });
    expect(otherHouseholdPreview.status).toBe(403);

    const ownerPreview = await appCtx.app.request(`/api/jobs/photo/${jobId}/preview`, {
      headers: { Cookie: userA.cookie }
    });
    expect(ownerPreview.status).toBe(200);
    expect(ownerPreview.headers.get('content-type')).toBe('image/webp');
    expect(ownerPreview.headers.get('cache-control')).toBe('private, no-store');

    // 4. Quota mensuel = 1 : une 2e photo dans le mois est refusée atomiquement (429 AI_QUOTA_EXCEEDED)
    const secondPhotoRes = await appCtx.app.request('/api/jobs/photo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userA.cookie },
      body: JSON.stringify({ mode: 'shelf', imageDataUrl: photoDataUrl })
    });
    expect(secondPhotoRes.status).toBe(429);
    const secondJson = (await secondPhotoRes.json()) as { error?: { code?: string } };
    expect(secondJson.error?.code).toBe('AI_QUOTA_EXCEEDED');

    // 5. Tente un bypass via /retry-ocr sur le job déjà 'done' -> 409 + log QUOTA_BYPASS_ATTEMPT
    const retryDoneRes = await appCtx.app.request(`/api/jobs/photo/${jobId}/retry-ocr`, {
      method: 'POST',
      headers: { Cookie: userA.cookie, 'cf-connecting-ip': '198.51.100.20' }
    });
    expect(retryDoneRes.status).toBe(409);
    const bypassEvent = appCtx.repos.securityRepo
      .listRecent(10)
      .find((e) => e.event_type === 'QUOTA_BYPASS_ATTEMPT');
    expect(bypassEvent).toBeDefined();

    // 5. Un job en erreur autorise 3 relances max puis renvoie 429 à la 4e
    geminiShouldFail = true;
    const failedCreate = await appCtx.app.request('/api/jobs/photo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userB.cookie },
      body: JSON.stringify({ mode: 'shelf', imageDataUrl: photoDataUrl })
    });
    expect(failedCreate.status).toBe(201);
    const failedJobId = ((await failedCreate.json()) as { job: { id: string } }).job.id;
    for (let attempt = 1; attempt <= 3; attempt++) {
      await appCtx.worker.processNextJob();
      const retryRes = await appCtx.app.request(`/api/jobs/photo/${failedJobId}/retry-ocr`, {
        method: 'POST',
        headers: { Cookie: userB.cookie }
      });
      expect(retryRes.status).toBe(200);
    }
    await appCtx.worker.processNextJob();
    const fourthRetry = await appCtx.app.request(`/api/jobs/photo/${failedJobId}/retry-ocr`, {
      method: 'POST',
      headers: { Cookie: userB.cookie }
    });
    expect(fourthRetry.status).toBe(429);

    // 6. Suppression du job supprime immédiatement la preview du disque
    const delRes = await appCtx.app.request(`/api/jobs/photo/${jobId}`, {
      method: 'DELETE',
      headers: { Cookie: userA.cookie }
    });
    expect(delRes.status).toBe(200);
    expect(await appCtx.services.coverService.readPrivatePhotoPreview(previewKey)).toBeNull();
  });

  it('SEC-03 : bloque un 2e import de collection simultané pour le même utilisateur (409 IMPORT_ALREADY_RUNNING)', async () => {
    const appCtx = buildTestApp();
    const user = await registerUser(appCtx, {
      username: 'Importer',
      email: 'importer@exemple.test',
      password: 'ValidPassword123!',
      ip: '198.51.100.30'
    });
    const csvBase64 = Buffer.from('ISBN,Titre\n9782205051230,Blacksad\n', 'utf-8').toString('base64');

    const first = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
      body: JSON.stringify({ filename: 'test1.csv', contentBase64: csvBase64, defaultStatus: 'owned' })
    });
    expect(first.status).toBe(202);

    const second = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
      body: JSON.stringify({ filename: 'test2.csv', contentBase64: csvBase64, defaultStatus: 'owned' })
    });
    expect(second.status).toBe(409);
    const body = (await second.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('IMPORT_ALREADY_RUNNING');
  });

  // ==================== SEC-05, SEC-06, SEC-07, SEC-08, SEC-10 ====================

  it('SEC-05 & SEC-07 : codes FAM-/PUB- 96 bits, rate-limit social, seul le owner régénère les codes, login(inviteCode) quitte proprement l’ancien foyer, sonde /api/admin alertée', async () => {
    const appCtx = buildTestApp();
    const admin = await registerUser(appCtx, {
      username: 'Admin',
      email: 'admin@mabibliocloud.test',
      password: 'AdminPassword123!',
      ip: '198.51.100.1'
    });
    await subscribeAdminPush(appCtx, admin.cookie);

    const owner = await registerUser(appCtx, {
      username: 'Owner',
      email: 'owner@exemple.test',
      password: 'ValidPassword123!',
      ip: '198.51.100.40'
    });
    expect(owner.inviteCode).toMatch(/^FAM-[A-F0-9]{24}$/);
    expect(owner.shareToken).toMatch(/^PUB-[A-F0-9]{24}$/);

    // Member rejoint le foyer d'Owner via login(inviteCode) -> ne doit plus appartenir à son ancien foyer
    const member = await registerUser(appCtx, {
      username: 'Member',
      email: 'member@exemple.test',
      password: 'ValidPassword123!',
      ip: '198.51.100.41'
    });
    const loginJoin = await appCtx.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.41' },
      body: JSON.stringify({
        identifier: 'member@exemple.test',
        password: 'ValidPassword123!',
        inviteCode: owner.inviteCode
      })
    });
    expect(loginJoin.status).toBe(200);
    const memberCookie = extractCookie(loginJoin);
    const memberships = db.all<{ library_id: string }>(
      'SELECT library_id FROM library_members WHERE user_id = ?',
      [member.userId]
    );
    expect(memberships.length).toBe(1);
    expect(memberships[0].library_id).toBe(owner.libraryId);

    // Un simple member NE peut PAS régénérer les codes du foyer (403 FORBIDDEN_NOT_OWNER)
    const memberRegen = await appCtx.app.request('/api/social/tokens/regenerate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
      body: JSON.stringify({ tokenType: 'family' })
    });
    expect(memberRegen.status).toBe(403);

    // Le owner PEUT régénérer les codes (nouveau code 96 bits)
    const ownerRegen = await appCtx.app.request('/api/social/tokens/regenerate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie },
      body: JSON.stringify({ tokenType: 'family' })
    });
    expect(ownerRegen.status).toBe(200);
    const regenBody = (await ownerRegen.json()) as {
      profile: { library: { familyInviteCode: string } };
    };
    expect(regenBody.profile.library.familyInviteCode).toMatch(/^FAM-[A-F0-9]{24}$/);
    expect(regenBody.profile.library.familyInviteCode).not.toBe(owner.inviteCode);

    // Rate-limit social sur /api/social/family/join (15 essais, 16e = 429 + SOCIAL_TOKEN_BRUTEFORCE)
    for (let i = 0; i < 15; i++) {
      const tryRes = await appCtx.app.request('/api/social/family/join', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: memberCookie,
          'cf-connecting-ip': '203.0.113.80'
        },
        body: JSON.stringify({ inviteCode: `FAM-FAKECODE${String(i).padStart(4, '0')}` })
      });
      expect(tryRes.status).toBe(404);
    }
    const sixteenthJoin = await appCtx.app.request('/api/social/family/join', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: memberCookie,
        'cf-connecting-ip': '203.0.113.80'
      },
      body: JSON.stringify({ inviteCode: 'FAM-FAKECODE9999' })
    });
    expect(sixteenthJoin.status).toBe(429);

    // Sonde /api/admin par un non-admin : 1re sonde loguée sans Push, 2e sonde déclenche le Push admin
    const probe1 = await appCtx.app.request('/api/admin/overview', {
      headers: { Cookie: memberCookie, 'cf-connecting-ip': '203.0.113.81' }
    });
    expect(probe1.status).toBe(403);
    const probe2 = await appCtx.app.request('/api/admin/overview', {
      headers: { Cookie: memberCookie, 'cf-connecting-ip': '203.0.113.81' }
    });
    expect(probe2.status).toBe(403);

    await new Promise((r) => setTimeout(r, 20));
    const pushTitles = sentPushes.map((p) => String(p.payload.title));
    expect(pushTitles.some((t) => t.includes('SOCIAL_TOKEN_BRUTEFORCE'))).toBe(true);
    expect(pushTitles.some((t) => t.includes('ADMIN_FORBIDDEN_PROBE'))).toBe(true);
  });

  it('SEC-06, SEC-08 & SEC-10 : rejette les corps > 1 Mo (413), révoque les autres sessions au changement de mot de passe, échappe HTML & formules CSV', async () => {
    const appCtx = buildTestApp();
    const user = await registerUser(appCtx, {
      username: '<b>Alice</b>',
      email: 'alice-xss@exemple.test',
      password: 'OldPassword123!',
      ip: '198.51.100.60'
    });

    // Ouvre une 2e session (autre appareil)
    const login2 = await appCtx.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.61' },
      body: JSON.stringify({ identifier: 'alice-xss@exemple.test', password: 'OldPassword123!' })
    });
    expect(login2.status).toBe(200);
    const otherDeviceCookie = extractCookie(login2);

    // Change le mot de passe depuis l'appareil 1 -> appareil 1 reste connecté, appareil 2 révoqué (401)
    const patchPwd = await appCtx.app.request('/api/me', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
      body: JSON.stringify({
        currentPassword: 'OldPassword123!',
        newPassword: 'NewStrongPassword456!'
      })
    });
    expect(patchPwd.status).toBe(200);

    const meDevice1 = await appCtx.app.request('/api/me', { headers: { Cookie: user.cookie } });
    expect(meDevice1.status).toBe(200);
    const meDevice2 = await appCtx.app.request('/api/me', { headers: { Cookie: otherDeviceCookie } });
    expect(meDevice2.status).toBe(401);

    // SEC-06 : corps JSON > 1 Mo rejeté avec 413 PAYLOAD_TOO_LARGE + PAYLOAD_FLOOD
    const hugeBody = JSON.stringify({ username: 'A'.repeat(1_200_000) });
    const floodRes = await appCtx.app.request('/api/me', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: user.cookie,
        'cf-connecting-ip': '203.0.113.90'
      },
      body: hugeBody
    });
    expect(floodRes.status).toBe(413);
    expect(appCtx.repos.securityRepo.listRecent(10).some((e) => e.event_type === 'PAYLOAD_FLOOD')).toBe(true);

    // SEC-10 : échappement HTML dans e-mail de reset + neutralisation CSV OWASP
    await appCtx.app.request('/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.60' },
      body: JSON.stringify({ identifier: 'alice-xss@exemple.test' })
    });
    expect(sentEmails.length).toBe(1);
    expect(sentEmails[0].html).toContain('&lt;b&gt;Alice&lt;/b&gt;');
    expect(sentEmails[0].html).not.toContain('<b>Alice</b>');

    expect(escapeHtml('<script>alert("x")</script>')).toBe('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
    expect(escapeCsvCell('=CMD("calc")')).toBe('"\'=CMD(""calc"")"');
    expect(escapeCsvCell('+SUM(A1:A2)')).toBe("'+SUM(A1:A2)");
    expect(escapeCsvCell('-2+3')).toBe("'-2+3");
    expect(escapeCsvCell('@HYPERLINK("http://evil")')).toBe('"\'@HYPERLINK(""http://evil"")"');
    expect(escapeCsvCell('Astérix; le Gaulois')).toBe('"Astérix; le Gaulois"');
    expect(escapeCsvCell('Astérix le Gaulois')).toBe('Astérix le Gaulois');
  });

  // ==================== SecurityMonitorService : Digest Quotidien & Mode DEV ====================

  it('SecurityMonitorService : compile un digest quotidien unique par e-mail, n’envoie rien si 0 événement, et reste silencieux en APP_ENV=dev', async () => {
    const appCtx = buildTestApp({ appEnv: 'production' });

    // 0 événement -> 0 e-mail
    const emptyDigest = await appCtx.services.securityMonitor.runDailySecurityDigest();
    expect(emptyDigest).toEqual({ eventsCount: 0, emailSent: false });
    expect(sentEmails.length).toBe(0);

    // Enregistre 2 événements (dont un avec route contenant des balises HTML à échapper)
    appCtx.services.securityMonitor.recordEvent({
      eventType: 'PAYLOAD_FLOOD',
      severity: 'medium',
      clientIp: '203.0.113.44',
      route: '/api/me?x=<script>',
      details: { maxSize: 1048576 }
    });
    appCtx.services.securityMonitor.recordEvent({
      eventType: 'SSRF_BLOCKED',
      severity: 'critical',
      clientIp: '203.0.113.45',
      route: '/api/covers/import-url',
      details: { targetUrl: 'http://127.0.0.1:8082' }
    });

    const digest1 = await appCtx.services.securityMonitor.runDailySecurityDigest(
      new Date('2026-11-29T03:00:00.000Z')
    );
    expect(digest1).toEqual({ eventsCount: 2, emailSent: true });
    expect(sentEmails.length).toBe(1);
    expect(sentEmails[0].to).toBe('admin@mabibliocloud.test');
    expect(sentEmails[0].subject).toContain('2 événement(s)');
    expect(sentEmails[0].html).toContain('PAYLOAD_FLOOD');
    expect(sentEmails[0].html).toContain('SSRF_BLOCKED');
    expect(sentEmails[0].html).toContain('&lt;script&gt;');
    expect(sentEmails[0].html).not.toContain('<script>');

    // 2e exécution sans nouvel événement -> 0 e-mail supplémentaire
    const digest2 = await appCtx.services.securityMonitor.runDailySecurityDigest(
      new Date('2026-11-30T03:00:00.000Z')
    );
    expect(digest2).toEqual({ eventsCount: 0, emailSent: false });
    expect(sentEmails.length).toBe(1);

    // En APP_ENV=dev : journalise en SQLite mais n'envoie ni Push ni E-mail
    const devApp = buildTestApp({ appEnv: 'dev' });
    const resDev = devApp.services.securityMonitor.recordEvent({
      eventType: 'SSRF_BLOCKED',
      severity: 'critical',
      clientIp: '203.0.113.99',
      route: '/api/covers/import-url'
    });
    expect(resDev.pushTriggered).toBe(false);
    const devDigest = await devApp.services.securityMonitor.runDailySecurityDigest();
    expect(devDigest.emailSent).toBe(false);
    expect(sentEmails.length).toBe(1);
  });

  // ==================== VAGUE 2 : SEC-11 (CSP + CSRF Origin) & SEC-09 (Livres manuels privés) ====================

  it('SEC-11 : émet une CSP stricte sans unsafe-inline script et bloque toute mutation cross-origin / inter-sous-domaine (403 + Push CSRF_ORIGIN_BLOCKED)', async () => {
    const appCtx = buildTestApp({ appEnv: 'production' });
    const admin = await registerUser(appCtx, {
      username: 'Admin',
      email: 'admin@mabibliocloud.test',
      password: 'AdminPassword123!',
      ip: '198.51.100.1'
    });
    await subscribeAdminPush(appCtx, admin.cookie);

    // 1. Vérifie l'en-tête CSP sur une réponse standard (script-src strict sans unsafe-inline)
    const healthRes = await appCtx.app.request('/api/health');
    expect(healthRes.status).toBe(200);
    const csp = healthRes.headers.get('content-security-policy') || '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain('https://fonts.googleapis.com');
    expect(csp).toContain('https://fonts.gstatic.com');

    // 2. Mutation légitime same-origin (Origin === Host) -> autorisée (200)
    const sameOriginRes = await appCtx.app.request('https://mabibliocloud.fr/api/me', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Host: 'mabibliocloud.fr',
        Origin: 'https://mabibliocloud.fr',
        'Sec-Fetch-Site': 'same-origin',
        Cookie: admin.cookie
      },
      body: JSON.stringify({ theme: 'dark' })
    });
    expect(sameOriginRes.status).toBe(200);

    // 3. Mutation depuis un site tiers externe -> 403 CSRF_ORIGIN_FORBIDDEN
    const crossOriginRes = await appCtx.app.request('https://mabibliocloud.fr/api/me', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Host: 'mabibliocloud.fr',
        Origin: 'https://evil.example.org',
        'Sec-Fetch-Site': 'cross-site',
        'cf-connecting-ip': '203.0.113.120',
        Cookie: admin.cookie
      },
      body: JSON.stringify({ theme: 'light' })
    });
    expect(crossOriginRes.status).toBe(403);
    expect(((await crossOriginRes.json()) as { error?: { code?: string } }).error?.code).toBe(
      'CSRF_ORIGIN_FORBIDDEN'
    );

    // 4. Mutation inter-sous-domaine (same-site mais pas same-origin : dev.mabibliocloud.fr -> mabibliocloud.fr) -> 403
    const crossSubdomainRes = await appCtx.app.request('https://mabibliocloud.fr/api/me', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Host: 'mabibliocloud.fr',
        Origin: 'https://autre.mabibliocloud.fr',
        'Sec-Fetch-Site': 'same-site',
        'cf-connecting-ip': '203.0.113.121',
        Cookie: admin.cookie
      },
      body: JSON.stringify({ theme: 'light' })
    });
    expect(crossSubdomainRes.status).toBe(403);

    // 5. Mutation sans Origin mais avec Sec-Fetch-Site: cross-site ou Referer étranger -> 403
    const badRefererRes = await appCtx.app.request('https://mabibliocloud.fr/api/me', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Host: 'mabibliocloud.fr',
        Referer: 'https://phishing.example.org/form',
        'cf-connecting-ip': '203.0.113.122',
        Cookie: admin.cookie
      },
      body: JSON.stringify({ theme: 'light' })
    });
    expect(badRefererRes.status).toBe(403);

    await new Promise((r) => setTimeout(r, 20));
    const csrfEvents = appCtx.repos.securityRepo
      .listRecent(20)
      .filter((e) => e.event_type === 'CSRF_ORIGIN_BLOCKED');
    expect(csrfEvents.length).toBe(3);
    expect(sentPushes.some((p) => String(p.payload.title).includes('CSRF_ORIGIN_BLOCKED'))).toBe(true);
  });

  it('SEC-09 : isole strictement les livres créés manuellement par un compte standard hors du Catalogue Central tout en préservant l’accès foyer, vitrine Amis et Admin', async () => {
    const appCtx = buildTestApp({ appEnv: 'production' });
    const admin = await registerUser(appCtx, {
      username: 'Admin',
      email: 'admin@mabibliocloud.test',
      password: 'AdminPassword123!',
      ip: '198.51.100.1'
    });
    const foyerA = await registerUser(appCtx, {
      username: 'FoyerA',
      email: 'foyer-a-sec09@exemple.test',
      password: 'ValidPassword123!',
      ip: '198.51.100.2'
    });
    const foyerB = await registerUser(appCtx, {
      username: 'FoyerB',
      email: 'foyer-b-sec09@exemple.test',
      password: 'ValidPassword123!',
      ip: '198.51.100.3'
    });

    // Foyer A (non-admin) crée un livre manuel dans une nouvelle série ad-hoc
    const manualRes = await appCtx.app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: foyerA.cookie },
      body: JSON.stringify({
        title: 'Carnet Secret Prive A',
        authors: ['Auteur Prive A'],
        seriesName: 'Serie Privee Spam A',
        volumeNumber: 1,
        oneShot: false,
        ownershipStatus: 'owned'
      })
    });
    expect(manualRes.status).toBe(201);
    const manualBody = (await manualRes.json()) as { book: { id: string; seriesId: string } };
    const privateBookId = manualBody.book.id;

    // 1. Foyer A le voit dans sa fiche et sa recherche locale
    const detA = await appCtx.app.request(`/api/books/${privateBookId}`, { headers: { Cookie: foyerA.cookie } });
    expect(detA.status).toBe(200);
    const searchA = await appCtx.app.request('/api/search/catalog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: foyerA.cookie },
      body: JSON.stringify({ title: 'Carnet Secret Prive' })
    });
    expect(searchA.status).toBe(200);
    const searchABody = (await searchA.json()) as {
      books: Array<{ id: string }>;
      series: Array<{ canonicalName: string }>;
    };
    expect(searchABody.books.some((b) => b.id === privateBookId)).toBe(true);

    // 2. Foyer B NE le voit NI en fiche directe (404), NI en recherche titre/série, NI en recherche auteur !
    const detB = await appCtx.app.request(`/api/books/${privateBookId}`, { headers: { Cookie: foyerB.cookie } });
    expect(detB.status).toBe(404);

    const searchBTitle = await appCtx.app.request('/api/search/catalog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: foyerB.cookie },
      body: JSON.stringify({ title: 'Carnet Secret Prive' })
    });
    expect(searchBTitle.status).toBe(200);
    const searchBTitleBody = (await searchBTitle.json()) as { books: Array<{ id: string }> };
    expect(searchBTitleBody.books.some((b) => b.id === privateBookId)).toBe(false);

    const searchBSeries = await appCtx.app.request('/api/search/catalog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: foyerB.cookie },
      body: JSON.stringify({ series: 'Serie Privee Spam' })
    });
    expect(searchBSeries.status).toBe(200);
    const searchBSeriesBody = (await searchBSeries.json()) as {
      books: Array<{ id: string }>;
      series: Array<{ canonicalName: string }>;
    };
    expect(searchBSeriesBody.books.some((b) => b.id === privateBookId)).toBe(false);
    expect(searchBSeriesBody.series.some((s) => s.canonicalName === 'Serie Privee Spam A')).toBe(false);

    const authorB = await appCtx.app.request(`/api/authors/${encodeURIComponent('Auteur Prive A')}`, {
      headers: { Cookie: foyerB.cookie }
    });
    const authorBBody = (await authorB.json()) as { books: Array<{ id: string }> };
    expect(authorBBody.books.some((b) => b.id === privateBookId)).toBe(false);

    // 3. Un ami ouvrant la vitrine partagée /share/:token de Foyer A voit bien les livres de Foyer A
    const shareRes = await appCtx.app.request(`/api/social/share/${foyerA.shareToken}`);
    expect(shareRes.status).toBe(200);
    const shareBody = (await shareRes.json()) as { shared: { books: Array<{ id: string }> } };
    expect(shareBody.shared.books.some((b) => b.id === privateBookId)).toBe(true);

    // 4. L'Admin conserve la visibilité complète pour la modération
    const detAdmin = await appCtx.app.request(`/api/books/${privateBookId}`, {
      headers: { Cookie: admin.cookie }
    });
    expect(detAdmin.status).toBe(200);

    // 5. BB-01 : Foyer B ne peut PAS non plus muter ou rattacher ce livre privé (batch-status, overrides, reading, sync/push)
    const patchForeign = await appCtx.app.request(`/api/library/books/${privateBookId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: foyerB.cookie },
      body: JSON.stringify({ title: 'Vol de livre privé' })
    });
    expect(patchForeign.status).toBe(404);

    const readingForeign = await appCtx.app.request(`/api/reading/${privateBookId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: foyerB.cookie },
      body: JSON.stringify({ status: 'read', rating: 5, notes: 'tentative' })
    });
    expect(readingForeign.status).toBe(404);

    const batchForeign = await appCtx.app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: foyerB.cookie },
      body: JSON.stringify({ bookIds: [privateBookId], status: 'owned' })
    });
    expect(batchForeign.status).toBe(200);
    expect(((await batchForeign.json()) as { updatedIds: string[] }).updatedIds).toEqual([]);

    const syncForeign = await appCtx.app.request('/api/sync/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: foyerB.cookie },
      body: JSON.stringify({
        operations: [
          {
            id: 'op_sec_1',
            op: 'SET_STATUS',
            bookId: privateBookId,
            status: 'owned',
            timestamp: new Date().toISOString()
          }
        ]
      })
    });
    expect(syncForeign.status).toBe(200);
    const syncBody = (await syncForeign.json()) as { results: Array<{ applied: boolean; reason?: string }> };
    expect(syncBody.results[0]).toMatchObject({ applied: false, reason: 'book_not_found' });
  });

  // ==================== VAGUE 3 (BB-02 → BB-08) ====================

  it('BB-02, BB-03, BB-05, BB-06, BB-07 & BB-08 : isolation jobs après départ foyer, anti-énumération forgot-password, IPv6 /64, SSRF selectedCoverUrl, COOP/CORP et déconnexion SSE au ban', async () => {
    // BB-05 : regroupement IPv6 /64 pour le rate-limiter
    expect(normalizeRateLimitIp('2001:db8:abcd:1234::1')).toBe('2001:0db8:abcd:1234::/64');
    expect(normalizeRateLimitIp('2001:db8:abcd:1234:ffff:eeee:dddd:cccc')).toBe('2001:0db8:abcd:1234::/64');
    expect(normalizeRateLimitIp('::ffff:198.51.100.42')).toBe('198.51.100.42');
    expect(normalizeRateLimitIp('198.51.100.42')).toBe('198.51.100.42');

    const appCtx = buildTestApp({ appEnv: 'production' });
    const admin = await registerUser(appCtx, {
      username: 'AdminV3',
      email: 'admin@mabibliocloud.test',
      password: 'AdminPassword123!',
      ip: '198.51.100.1'
    });
    await subscribeAdminPush(appCtx, admin.cookie);

    // BB-08 : en-têtes COOP & CORP présents
    const healthRes = await appCtx.app.request('/api/health');
    expect(healthRes.headers.get('cross-origin-opener-policy')).toBe('same-origin');
    expect(healthRes.headers.get('cross-origin-resource-policy')).toBe('same-origin');

    // BB-03 : forgot-password retourne exactement ***@*** pour un compte existant comme inexistant (zéro fuite de domaine)
    const userA = await registerUser(appCtx, {
      username: 'UserEnum',
      email: 'secret.person@domaine-prive.fr',
      password: 'ValidPassword123!',
      ip: '2001:db8:1111:2222::1'
    });
    const forgotExist = await appCtx.app.request('/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '2001:db8:1111:2222::2' },
      body: JSON.stringify({ identifier: 'UserEnum' })
    });
    const forgotGhost = await appCtx.app.request('/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '2001:db8:1111:2222::3' },
      body: JSON.stringify({ identifier: 'UtilisateurInexistant999' })
    });
    expect(((await forgotExist.json()) as { maskedEmail: string }).maskedEmail).toBe('***@***');
    expect(((await forgotGhost.json()) as { maskedEmail: string }).maskedEmail).toBe('***@***');

    // BB-05 : 3 inscriptions depuis 3 IPv6 différentes du MÊME /64 suffisent à déclencher le 429 sur la 4e IPv6 du /64 !
    await registerUser(appCtx, {
      username: 'Ipv6User2',
      email: 'ipv6-2@exemple.test',
      password: 'ValidPassword123!',
      ip: '2001:db8:1111:2222::20'
    });
    await registerUser(appCtx, {
      username: 'Ipv6User3',
      email: 'ipv6-3@exemple.test',
      password: 'ValidPassword123!',
      ip: '2001:db8:1111:2222::30'
    });
    const fourthSameSlash64 = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '2001:db8:1111:2222::40' },
      body: JSON.stringify({
        username: 'Ipv6User4',
        email: 'ipv6-4@exemple.test',
        password: 'ValidPassword123!',
        gdprAccepted: true
      })
    });
    expect(fourthSameSlash64.status).toBe(429);

    // BB-02 & BB-06 : job Photo IA -> SSRF sur selectedCoverUrl bloqué + alerté, puis départ de foyer masque le job
    const photoDataUrl = await makeTinyPngDataUrl();
    const photoCreate = await appCtx.app.request('/api/jobs/photo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userA.cookie },
      body: JSON.stringify({ mode: 'shelf', imageDataUrl: photoDataUrl })
    });
    expect(photoCreate.status).toBe(201);
    const jobId = ((await photoCreate.json()) as { job: { id: string } }).job.id;
    await appCtx.worker.processNextJob();
    const listBefore = await appCtx.app.request('/api/jobs', { headers: { Cookie: userA.cookie } });
    const listBeforeBody = (await listBefore.json()) as {
      jobs: Array<{ id: string; result?: { items?: Array<{ id: string }> } }>;
    };
    const jobBefore = listBeforeBody.jobs.find((j) => j.id === jobId)!;
    const itemId = jobBefore.result!.items![0].id;

    // BB-06 : URL interne dans selectedCoverUrl rejetée 400 SSRF_BLOCKED_URL + alerte Push SSRF_BLOCKED
    const ssrfPatch = await appCtx.app.request(`/api/jobs/photo/${jobId}/items/${itemId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: userA.cookie, 'cf-connecting-ip': '203.0.113.150' },
      body: JSON.stringify({ selectedCoverUrl: 'http://192.168.1.254/admin.png' })
    });
    expect(ssrfPatch.status).toBe(400);
    expect(((await ssrfPatch.json()) as { error?: { code?: string } }).error?.code).toBe('SSRF_BLOCKED_URL');

    // BB-02 : userA rejoint le foyer d'Admin -> ne voit plus les jobs de son ancien foyer dans /api/jobs ni /photo/history
    const joinRes = await appCtx.app.request('/api/social/family/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userA.cookie },
      body: JSON.stringify({ inviteCode: admin.inviteCode })
    });
    expect(joinRes.status).toBe(200);
    const listAfter = await appCtx.app.request('/api/jobs', { headers: { Cookie: userA.cookie } });
    const listAfterBody = (await listAfter.json()) as { jobs: Array<{ id: string }> };
    expect(listAfterBody.jobs.some((j) => j.id === jobId)).toBe(false);

    // BB-07 : bannir un utilisateur coupe immédiatement son flux SSE ouvert
    const sseRes = await appCtx.app.request('/api/jobs/stream', { headers: { Cookie: userA.cookie } });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);

    const banRes = await appCtx.app.request(`/api/admin/users/${userA.userId}/ban`, {
      method: 'POST',
      headers: { Cookie: admin.cookie }
    });
    expect(banRes.status).toBe(200);

    const nextAfterBan = await reader.read();
    expect(nextAfterBan.done).toBe(true);
  });
});

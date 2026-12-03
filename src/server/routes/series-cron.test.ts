// src/server/routes/series-cron.test.ts
// Tests d'intégration Jalon 6 : Séries (Franchise/Découpages, expand, attach, exclude), Auteurs, Nouveautés sans faux positif intégrales et CRON idempotent.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabaseAdapter } from '../db/sqlite.adapter';
import { applySqlMigrations } from '../db/migrator';
import { loadServerConfig } from '../config';
import { createApp } from '../app';
import { isRecentReleaseYear } from '../services/notification.service';
import type { BibliographicConnectors } from '../connectors/types';
import type { MailSender } from '../connectors/resend.connector';
import type { WebPushSender } from '../connectors/webpush.connector';

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') || '';
  const m = raw.match(/biblio_session=([^;]+)/);
  if (!m) throw new Error('Cookie manquant');
  return `biblio_session=${m[1]}`;
}

async function makePngBuffer(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({
    create: { width: 80, height: 120, channels: 3, background: { r, g, b } }
  })
    .png()
    .toBuffer();
}

describe('Jalon 6 — Séries, Auteurs, Nouveautés & CRON Calendaire Idempotent', () => {
  let db: SqliteDatabaseAdapter;
  let tmpCoversDir: string;
  let sentEmails: Array<{ to: string; subject: string }>;
  let sentPushes: Array<{ endpoint: string; title: string }>;
  let appCtx: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, path.resolve(process.cwd(), 'migrations'));
    tmpCoversDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-j6-covers-'));
    sentEmails = [];
    sentPushes = [];

    const mockMail: MailSender = {
      async sendEmail(params) {
        sentEmails.push({ to: params.to, subject: params.subject });
        return { sent: true, providerId: 'mail_1' };
      }
    };

    const mockPush: WebPushSender = {
      isConfigured: () => true,
      async sendNotification(target, message) {
        sentPushes.push({ endpoint: target.endpoint, title: message.title });
        return { sent: true };
      }
    };

    const mockConnectors: BibliographicConnectors = {
      bnf: {
        async lookupByIsbn() { return null; },
        async searchByEnsembleId() { return []; },
        async sampleByCollectionName() { return []; },
        async searchByTitleAndAuthor() { return []; }
      },
      sudoc: { async lookupByIsbn() { return null; } },
      inventaire: {
        async lookupByIsbn() { return null; },
        async fetchSeriesWorks() { return []; }
      },
      wikidata: {
        async lookupWorkByQid() { return null; },
        async fetchSeriesWorksByQid(qid) {
          if (qid !== 'Q999999') return [];
          return [
            {
              title: 'Tome 2 (déjà couvert par intégrale)',
              volumeNumber: 2,
              volumeLabel: '2',
              wikidataQid: 'Q999002',
              authors: ['Auteur Saga'],
              isbn13s: [],
              publishYear: '2026',
              source: 'wikidata'
            },
            {
              title: 'Tome 4 (vraie nouveauté 2026)',
              volumeNumber: 4,
              volumeLabel: '4',
              wikidataQid: 'Q999004',
              authors: ['Auteur Saga'],
              isbn13s: [],
              publishYear: '2026',
              source: 'wikidata'
            },
            {
              title: 'Tome 5 (ancien album 2004, jamais nouveauté)',
              volumeNumber: 5,
              volumeLabel: '5',
              wikidataQid: 'Q999005',
              authors: ['Auteur Saga'],
              isbn13s: [],
              publishYear: '2004',
              source: 'wikidata'
            },
            {
              title: 'Tome 6 (sans date de sortie, ignoré)',
              volumeNumber: 6,
              volumeLabel: '6',
              wikidataQid: 'Q999006',
              authors: ['Auteur Saga'],
              isbn13s: [],
              publishYear: null,
              source: 'wikidata'
            }
          ];
        }
      },
      googleBooks: { async lookupByIsbn() { return null; } },
      openLibrary: { async lookupByIsbn() { return null; } }
    };

    const config = loadServerConfig({
      NODE_ENV: 'test',
      COVERS_DIR: tmpCoversDir,
      CRON_NIGHTLY_HOUR: '2'
    });

    appCtx = createApp({
      db,
      config,
      mailSender: mockMail,
      webPushSender: mockPush,
      connectors: mockConnectors
    });
  });

  afterEach(() => {
    appCtx.cronScheduler.stop();
    appCtx.worker.stop();
    db.close();
    fs.rmSync(tmpCoversDir, { recursive: true, force: true });
  });

  it('gère GET /api/series/:id (découpages frères Franchise), attach (HS 0.5), exclude Couche 3 et GET /api/authors/:name', async () => {
    const reg = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'SeriesTester',
        email: 'ser@biblio.test',
        password: 'Password123',
        gdprAccepted: true
      })
    });
    const cookie = extractCookie(reg);

    // Crée 2 découpages dans une même Franchise (Fables classique vs Fables Nomad)
    const cut1 = appCtx.services.seriesGraphService.resolveOrCreateSeriesCut({
      seriesName: 'Fables',
      bookTitle: 'La Marche des soldats de bois',
      volumeNumber: 4,
      isHorsSerie: false,
      isIntegral: false,
      pageCount: 216,
      collectionName: 'Vertigo Classiques',
      publisher: 'Urban Comics',
      authors: ['Bill Willingham']
    });
    const now = new Date().toISOString();
    const bClassic = appCtx.repos.catalogRepo.upsertBookAutomatic({
      id: 'bk_fab_4',
      workCanonicalId: 'w_fab_4',
      seriesId: cut1.series.id,
      title: 'La Marche des soldats de bois',
      normalizedTitle: 'la marche des soldats de bois',
      volumeNumber: 4,
      volumeLabel: '4',
      sortOrder: 4,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Bill Willingham'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'Urban Comics',
      collectionName: 'Vertigo Classiques',
      publishYear: '2005',
      pageCount: 216,
      description: null,
      language: 'fr',
      mainCategory: 'Comics',
      subgenres: [],
      coverKey: null,
      wikidataQid: null,
      inventaireUri: null,
      sourceOrigin: 'auto',
      now
    });

    const cut2 = appCtx.services.seriesGraphService.resolveOrCreateSeriesCut({
      seriesName: 'Fables',
      bookTitle: 'Les Mille et Une Nuits',
      volumeNumber: 4,
      isHorsSerie: false,
      isIntegral: false,
      pageCount: 440,
      collectionName: 'Urban Nomad',
      publisher: 'Urban Comics',
      authors: ['Bill Willingham']
    });

    // Crée un one-shot à rattacher en HS position 0.5
    const hsCreated = await appCtx.app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        title: 'Fables — Prélude HS',
        authors: ['Bill Willingham'],
        oneShot: true,
        ownershipStatus: 'owned'
      })
    });
    const hsBookId = ((await hsCreated.json()) as { book: { id: string } }).book.id;

    // Rattache le HS en position 0.5 dans cut1
    const attachRes = await appCtx.app.request('/api/series/attach', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        bookIds: [hsBookId],
        targetSeriesId: cut1.series.id,
        volumeType: 'hors_serie',
        volumeLabel: 'HS',
        sortOrder: 0.5
      })
    });
    expect(attachRes.status).toBe(200);

    // GET /api/series/:id retourne les 2 tomes triés (HS 0.5 avant T.4) ET le découpage frère Urban Nomad !
    const detRes = await appCtx.app.request(`/api/series/${cut1.series.id}`, { headers: { cookie } });
    expect(detRes.status).toBe(200);
    const detBody = (await detRes.json()) as {
      series: { id: string };
      siblingCuts: Array<{ id: string }>;
      books: Array<{ id: string; isHorsSerie: boolean; sortOrder: number }>;
    };
    expect(detBody.siblingCuts.map((c) => c.id)).toEqual([cut2.series.id]);
    expect(detBody.books.map((b) => b.id)).toEqual([hsBookId, bClassic.id]);
    expect(detBody.books[0].isHorsSerie).toBe(true);

    // Exclusion Couche 3 de bClassic -> disparaît de la série pour ce foyer
    const excRes = await appCtx.app.request(`/api/series/${cut1.series.id}/exclude`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ bookIds: [bClassic.id] })
    });
    expect(excRes.status).toBe(200);

    const detAfter = await appCtx.app.request(`/api/series/${cut1.series.id}`, { headers: { cookie } });
    const detAfterBody = (await detAfter.json()) as { books: Array<{ id: string }> };
    expect(detAfterBody.books.map((b) => b.id)).toEqual([hsBookId]);

    // GET /api/authors/Bill Willingham
    const authorRes = await appCtx.app.request('/api/authors/Bill%20Willingham', { headers: { cookie } });
    expect(authorRes.status).toBe(200);
    const authorBody = (await authorRes.json()) as { series: unknown[]; books: unknown[] };
    expect(authorBody.series.length).toBeGreaterThanOrEqual(1);
    expect(authorBody.books.length).toBeGreaterThanOrEqual(2);

    // Fusion de toute une série en 1 appel (`bookIds: []` + `mergeEntireSourceSeriesId`)
    const mergeWholeRes = await appCtx.app.request('/api/series/attach', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        bookIds: [],
        targetSeriesId: cut2.series.id,
        mergeEntireSourceSeriesId: cut1.series.id
      })
    });
    expect(mergeWholeRes.status).toBe(200);
    const mergedTargetDet = await appCtx.app.request(`/api/series/${cut2.series.id}`, { headers: { cookie } });
    const mergedTargetBody = (await mergedTargetDet.json()) as { books: Array<{ id: string }> };
    expect(mergedTargetBody.books.map((b) => b.id)).toContain(hsBookId);

    // Déduplication intelligente lors d'une fusion complète de série :
    // Un tome possédé sans numéro dans la série source masque le doublon non possédé homonyme dans la cible et hérite de son numéro !
    const dupTargetCut = appCtx.services.seriesGraphService.resolveOrCreateSeriesCut({
      seriesName: 'Tintin Cible',
      bookTitle: 'Tintin en Amérique',
      volumeNumber: 3,
      isHorsSerie: false,
      isIntegral: false,
      authors: ['Hergé']
    });
    const unownedTargetBook = appCtx.repos.catalogRepo.upsertBookAutomatic({
      id: 'bk_target_amerique',
      workCanonicalId: 'wd:Q_TIN_AMERIQUE',
      seriesId: dupTargetCut.series.id,
      title: 'Tintin en Amérique',
      normalizedTitle: 'tintin en amerique',
      volumeNumber: 3,
      volumeLabel: '3',
      sortOrder: 3,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Hergé'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'Casterman',
      collectionName: null,
      publishYear: '1932',
      pageCount: 62,
      description: null,
      language: 'fr',
      mainCategory: 'BD',
      subgenres: [],
      coverKey: null,
      wikidataQid: 'Q_TIN_AMERIQUE',
      inventaireUri: null,
      sourceOrigin: 'auto',
      now
    });

    const ownedSourceRes = await appCtx.app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        title: 'Les Aventures de Tintin en Amérique',
        authors: ['Hergé'],
        seriesName: 'Tintin Source',
        oneShot: false,
        ownershipStatus: 'owned'
      })
    });
    const ownedSource = ((await ownedSourceRes.json()) as { book: { id: string; seriesId: string } }).book;

    const dedupMergeRes = await appCtx.app.request('/api/series/attach', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        bookIds: [],
        targetSeriesId: dupTargetCut.series.id,
        mergeEntireSourceSeriesId: ownedSource.seriesId
      })
    });
    expect(dedupMergeRes.status).toBe(200);

    const dedupTargetDet = await appCtx.app.request(`/api/series/${dupTargetCut.series.id}`, { headers: { cookie } });
    const dedupTargetBody = (await dedupTargetDet.json()) as {
      books: Array<{ id: string; volumeNumber: number | null; ownershipStatus: string }>;
    };
    // Le doublon non possédé est masqué en Couche 3 et l'exemplaire possédé a hérité du tome #3 !
    expect(dedupTargetBody.books.map((b) => b.id)).toEqual([ownedSource.id]);
    expect(dedupTargetBody.books.map((b) => b.id)).not.toContain(unownedTargetBook.id);
    expect(dedupTargetBody.books[0].volumeNumber).toBe(3);
    expect(dedupTargetBody.books[0].ownershipStatus).toBe('owned');
  });

  it('exécute le CRON nocturne & horaire de manière idempotente (zéro faux positif intégrale, purge couvertures orphelines > 30j, envoi Push + E-mail)', async () => {
    const reg = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'CronTester',
        email: 'cron@biblio.test',
        password: 'Password123',
        gdprAccepted: true
      })
    });
    const cookie = extractCookie(reg);

    // Crée une série avec Q-ID Wikidata Q999999 et une Intégrale T.1-3 possédée par le foyer
    const created = await appCtx.app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        title: 'Ma Saga — Intégrale T1-T3',
        authors: ['Auteur Saga'],
        seriesName: 'Ma Saga',
        oneShot: false,
        isIntegral: true,
        includedVolumes: ['1', '2', '3'],
        ownershipStatus: 'owned'
      })
    });
    const createdBody = (await created.json()) as { book: { seriesId: string } };
    // Série déjà initialement enrichie (baseline établie) -> toute apparition ultérieure d'un tome récent est une vraie nouveauté
    db.run('UPDATE series SET wikidata_qid = ?, is_complete_expanded = 1 WHERE id = ?', [
      'Q999999',
      createdBody.book.seriesId
    ]);

    // Ajoute une couverture orpheline de > 40 jours et un vieux log > 40 jours
    const orphanCov = await appCtx.services.coverService.storeBufferAsWebp(await makePngBuffer(120, 40, 200));
    const oldDate = '2026-10-01T00:00:00.000Z';
    db.run('UPDATE covers SET last_referenced_at = ? WHERE cover_key = ?', [oldDate, orphanCov.coverKey]);
    appCtx.repos.logRepo.append({
      traceId: 'old_trace',
      channel: 'test',
      stage: 'old',
      step: 'old',
      status: 'ok',
      summary: 'Vieux log',
      now: oldDate
    });

    // 1. Passe nocturne à 02h15 UTC -> détecte uniquement Tome 4 (zéro faux positif sur Tome 2 couvert par l'intégrale !), purge 1 log et 1 couverture orpheline
    const nightDate = new Date('2026-11-23T02:15:00.000Z');
    const night1 = await appCtx.cronScheduler.runNightlyPass(nightDate);
    expect(night1.skipped).toBe(false);
    expect(night1.newAlertsCount).toBe(1);
    expect(night1.logsPurged).toBeGreaterThanOrEqual(1);
    expect(night1.orphanCoversDeleted).toBe(1);

    // Vérifie GET /api/releases : uniquement Tome 4 !
    const relRes = await appCtx.app.request('/api/releases', { headers: { cookie } });
    const relBody = (await relRes.json()) as { alerts: Array<{ book: { title: string; volumeNumber: number } }> };
    expect(relBody.alerts).toHaveLength(1);
    expect(relBody.alerts[0].book.volumeNumber).toBe(4);

    // 2. Idempotence : 2e passe nocturne le même jour -> skipped: true !
    const night2 = await appCtx.cronScheduler.runNightlyPass(new Date('2026-11-23T03:00:00.000Z'));
    expect(night2.skipped).toBe(true);

    // 3. Configure préférences notifications (quotidien, 09h UTC, push + email) + souscription Push
    await appCtx.app.request('/api/notifications/prefs', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        frequency: 'daily',
        dayOfWeek: 1,
        dayOfMonth: 1,
        hour: 9,
        timezone: 'UTC',
        channel: 'both'
      })
    });
    await appCtx.app.request('/api/notifications/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        endpoint: 'https://fcm.googleapis.com/fcm/send/test-sub1',
        keys: { p256dh: 'key_p256dh', auth: 'key_auth' }
      })
    });

    // Passe horaire à 09h00 UTC -> 1 Push + 1 E-mail envoyés !
    const hourDate = new Date('2026-11-23T09:00:00.000Z');
    const hourly1 = await appCtx.cronScheduler.runHourlyPass(hourDate);
    expect(hourly1.skipped).toBe(false);
    expect(hourly1.notifiedUsers).toBe(1);
    expect(hourly1.pushSent).toBe(1);
    expect(hourly1.emailsSent).toBe(1);
    expect(sentPushes).toHaveLength(1);
    expect(sentEmails).toHaveLength(1);

    // Idempotence passe horaire sur la même heure -> skipped: true !
    const hourly2 = await appCtx.cronScheduler.runHourlyPass(new Date('2026-11-23T09:30:00.000Z'));
    expect(hourly2.skipped).toBe(true);
  });

  it('Lot 2 (Intégrales) : normalise la franchise depuis une intégrale, crée une œuvre intégrale distincte sans écraser T.1, couvre T.1-T.3 et calcule stats physiques + progression unitaire', async () => {
    const { extractFranchiseBaseName } = await import('../../shared/bibliographic/text-normalize.util');
    expect(extractFranchiseBaseName("L'intégrale Lucky Luke").normalizedKey).toBe('lucky luke');
    expect(extractFranchiseBaseName('Lucky Luke intégrale').normalizedKey).toBe('lucky luke');

    const reg = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'IntTester',
        email: 'int@biblio.test',
        password: 'Password123',
        gdprAccepted: true
      })
    });
    const cookie = extractCookie(reg);

    // Création d'une série Lucky Luke avec 4 tomes unitaires (non possédés)
    const now = new Date().toISOString();
    const { series } = appCtx.services.seriesGraphService.resolveOrCreateSeriesCut({
      seriesName: 'Lucky Luke',
      bookTitle: 'La Mine d’or de Dick Digger',
      volumeNumber: 1,
      isHorsSerie: false,
      isIntegral: false,
      authors: ['Morris'],
      now
    });

    for (const [n, title] of [
      [1, 'La Mine d’or de Dick Digger'],
      [2, 'Rodéo'],
      [3, 'Arizona'],
      [4, 'Sous le ciel de l’Ouest']
    ] as const) {
      appCtx.repos.catalogRepo.upsertBookAutomatic({
        id: `bk_ll_${n}`,
        workCanonicalId: `wd:Q_LL_${n}`,
        seriesId: series.id,
        title,
        normalizedTitle: title.toLowerCase(),
        volumeNumber: n,
        volumeLabel: String(n),
        sortOrder: n,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Morris'],
        scriptwriters: [],
        illustrators: [],
        publisher: 'Dupuis',
        collectionName: null,
        publishYear: '1949',
        pageCount: 48,
        description: null,
        language: 'fr',
        mainCategory: 'BD',
        subgenres: [],
        coverKey: null,
        wikidataQid: `Q_LL_${n}`,
        inventaireUri: null,
        sourceOrigin: 'auto',
        now
      });
    }

    // L'utilisateur déclare une intégrale couvrant les tomes 1 à 3 depuis la série (ou depuis T.1)
    const intRes = await appCtx.app.request(`/api/series/${series.id}/integrals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        includedVolumes: ['1', '2', '3'],
        sourceBookId: 'bk_ll_1',
        ownershipStatus: 'owned'
      })
    });
    expect(intRes.status).toBe(201);
    const intBody = (await intRes.json()) as { book: { id: string; isIntegral: boolean; includedVolumes: string[] } };
    expect(intBody.book.isIntegral).toBe(true);
    expect(intBody.book.id).not.toBe('bk_ll_1'); // Le tome 1 unitaire n'a JAMAIS été écrasé !
    expect(intBody.book.includedVolumes).toEqual(['1', '2', '3']);

    // Vérification détail série : T.1..T.3 intacts et marqués ownedViaIntegral, progression unitaire = 3 / 4 !
    const detRes = await appCtx.app.request(`/api/series/${series.id}`, { headers: { cookie } });
    const detBody = (await detRes.json()) as {
      series: { ownedCount: number; knownVolumesCount: number };
      books: Array<{ id: string; isIntegral: boolean; ownedViaIntegral: { integralBookId: string } | null }>;
    };
    expect(detBody.series.ownedCount).toBe(3);
    expect(detBody.series.knownVolumesCount).toBe(4);
    const t1 = detBody.books.find((b) => b.id === 'bk_ll_1');
    const t3 = detBody.books.find((b) => b.id === 'bk_ll_3');
    const t4 = detBody.books.find((b) => b.id === 'bk_ll_4');
    expect(t1?.isIntegral).toBe(false);
    expect(t1?.ownedViaIntegral?.integralBookId).toBe(intBody.book.id);
    expect(t3?.ownedViaIntegral?.integralBookId).toBe(intBody.book.id);
    expect(t4?.ownedViaIntegral).toBeNull();

    // Stats globales : 1 livre physique possédé, couvrant 3 tomes !
    const statsRes = await appCtx.app.request('/api/stats', { headers: { cookie } });
    const statsBody = (await statsRes.json()) as {
      stats: { kpis: { ownedCount: number; coveredVolumesCount: number } };
    };
    expect(statsBody.stats.kpis.ownedCount).toBe(1);
    expect(statsBody.stats.kpis.coveredVolumesCount).toBe(3);
  });

  it('v2.4.1 — ne perd jamais les jobs actifs dans listJobsForUser, priorise priority:high, déduplique expandSeriesByGraph et annule proprement après purge', async () => {
    const reg = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'QueueGuard',
        email: 'queue@biblio.test',
        password: 'Password123',
        gdprAccepted: true
      })
    });
    const regBody = (await reg.json()) as {
      profile: { user: { id: string }; library: { id: string } };
    };
    const userId = regBody.profile.user.id;
    const libraryId = regBody.profile.library.id;
    const baseMs = Date.parse('2026-11-26T20:00:00.000Z');

    // 1. Créer 1 job running ancien + 1 job pending + 25 jobs terminés plus récents -> listJobsForUser(limit=10) garde TOUS les actifs en tête (running avant pending)
    appCtx.repos.jobRepo.createJob({
      id: 'job_old_running',
      type: 'series_enrich_volumes',
      userId,
      libraryId,
      payload: { seriesId: 'ser_run' },
      progressTotal: 10,
      now: new Date(baseMs).toISOString()
    });
    appCtx.repos.jobRepo.claimNextPendingJob(new Date(baseMs + 1000).toISOString(), ['series_enrich_volumes']);

    appCtx.repos.jobRepo.createJob({
      id: 'job_queued_normal',
      type: 'series_expand',
      userId,
      libraryId,
      payload: { seriesId: 'ser_norm' },
      progressTotal: 1,
      now: new Date(baseMs + 2000).toISOString()
    });
    appCtx.repos.jobRepo.createJob({
      id: 'job_queued_high',
      type: 'series_enrich_volumes',
      userId,
      libraryId,
      payload: { seriesId: 'ser_high', priority: 'high' },
      progressTotal: 4,
      now: new Date(baseMs + 3000).toISOString()
    });

    for (let i = 0; i < 25; i++) {
      const id = `job_done_${i}`;
      const ts = new Date(baseMs + 10_000 + i * 1000).toISOString();
      appCtx.repos.jobRepo.createJob({
        id,
        type: 'series_expand',
        userId,
        libraryId,
        payload: { seriesId: `ser_done_${i}` },
        progressTotal: 1,
        now: ts
      });
      appCtx.repos.jobRepo.completeJob(id, { ok: true }, 1, ts);
    }

    const listed = appCtx.repos.jobRepo.listJobsForUser(userId, libraryId, 10);
    expect(listed[0].id).toBe('job_old_running');
    expect(listed[0].status).toBe('running');
    expect(listed.some((j) => j.id === 'job_queued_normal')).toBe(true);
    expect(listed.some((j) => j.id === 'job_queued_high')).toBe(true);

    // 2. claimNextPendingJob choisit le job priority:high avant le job FIFO normal créé plus tôt
    const claimed = appCtx.repos.jobRepo.claimNextPendingJob(new Date(baseMs + 50_000).toISOString(), [
      'series_expand',
      'series_enrich_volumes'
    ]);
    expect(claimed?.id).toBe('job_queued_high');

    // 3. Déduplication en mémoire d'expandSeriesByGraph sur un même seriesId + protection si série supprimée en vol
    const nowIso = new Date().toISOString();
    const { series } = appCtx.services.seriesGraphService.resolveOrCreateSeriesCut({
      seriesName: 'Thorgal',
      bookTitle: 'La Magicienne trahie',
      volumeNumber: 1,
      isHorsSerie: false,
      isIntegral: false,
      authors: ['Rosinski'],
      now: nowIso
    });
    const [r1, r2] = await Promise.all([
      appCtx.services.seriesGraphService.expandSeriesByGraph(series.id),
      appCtx.services.seriesGraphService.expandSeriesByGraph(series.id)
    ]);
    expect(r1).toEqual(r2);

    // 4. Annulation coopérative via worker.cancelActiveJobs() : aucun crash si un job est annulé pendant son exécution
    let observedCancelled = false;
    appCtx.worker.registerHandler('book_enrich', async ({ isCancelled }) => {
      appCtx.worker.cancelActiveJobs();
      observedCancelled = isCancelled();
      return { result: { ok: true }, total: 1 };
    });
    appCtx.repos.jobRepo.createJob({
      id: 'job_cancel_test',
      type: 'book_enrich',
      userId,
      libraryId,
      payload: {},
      progressTotal: 1,
      now: nowIso
    });
    const ran = await appCtx.worker.processNextJob(['book_enrich']);
    expect(ran).toBe(true);
    expect(observedCancelled).toBe(true);
    // Un job annulé ne passe jamais en 'done'
    expect(appCtx.repos.jobRepo.findJobById('job_cancel_test')?.status).not.toBe('done');
  });

  it('v2.4.2 — isole collection_import sur sa propre voie pour que photo_ocr démarre immédiatement même pendant un gros import CSV', async () => {
    const reg = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'LaneTester',
        email: 'lane@biblio.test',
        password: 'Password123',
        gdprAccepted: true
      })
    });
    const regBody = (await reg.json()) as {
      profile: { user: { id: string }; library: { id: string } };
    };
    const userId = regBody.profile.user.id;
    const libraryId = regBody.profile.library.id;
    const nowIso = new Date().toISOString();

    let releaseImport!: () => void;
    const importStarted = new Promise<void>((resolve) => {
      appCtx.worker.registerHandler('collection_import', async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseImport = done;
        });
        return { result: { ok: true }, total: 1 };
      });
    });

    let photoCompletedWhileImportRunning = false;
    let importStillRunning = true;
    appCtx.worker.registerHandler('photo_ocr', async () => {
      photoCompletedWhileImportRunning = importStillRunning;
      return { result: { items: [] }, total: 1 };
    });

    appCtx.repos.jobRepo.createJob({
      id: 'imp_long_csv',
      type: 'collection_import',
      userId,
      libraryId,
      payload: {},
      progressTotal: 50,
      now: nowIso
    });
    appCtx.repos.jobRepo.createJob({
      id: 'pjob_fast_ocr',
      type: 'photo_ocr',
      userId,
      libraryId,
      payload: {},
      progressTotal: 1,
      now: nowIso
    });

    appCtx.worker.start();
    try {
      await importStarted;
      // Attendre que photo_ocr termine PENDANT que collection_import est encore bloqué en running
      for (let i = 0; i < 40; i++) {
        const pRow = appCtx.repos.jobRepo.findJobById('pjob_fast_ocr');
        if (pRow?.status === 'done') break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(appCtx.repos.jobRepo.findJobById('pjob_fast_ocr')?.status).toBe('done');
      expect(photoCompletedWhileImportRunning).toBe(true);
      expect(appCtx.repos.jobRepo.findJobById('imp_long_csv')?.status).toBe('running');
    } finally {
      importStillRunning = false;
      releaseImport?.();
      appCtx.worker.stop();
    }
  });

  it('v2.5.0 — intercale équitablement les utilisateurs en tour de rôle (Alice/Bob/Charlie), exécute 2 imports de 2 utilisateurs en parallèle (max 1/user) et 3 Photos IA en parallèle', async () => {
    const regUser = async (username: string, email: string) => {
      const res = await appCtx.app.request('/api/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, email, password: 'Password123', gdprAccepted: true })
      });
      const body = (await res.json()) as { profile: { user: { id: string }; library: { id: string } } };
      return { userId: body.profile.user.id, libraryId: body.profile.library.id };
    };

    const alice = await regUser('AliceFair', 'alice@fair.test');
    const bob = await regUser('BobFair', 'bob@fair.test');
    const charlie = await regUser('CharlieFair', 'charlie@fair.test');
    const baseMs = Date.parse('2026-11-26T22:00:00.000Z');

    // 1. Tour de rôle équitable N-utilisateurs sur la voie `catalog` :
    //    Alice empile 4 séries avant Bob (2) et Charlie (1) -> l'ordre doit alterner Alice -> Bob -> Charlie -> Alice -> Bob -> Alice -> Alice !
    const catalogOrder: string[] = [];
    appCtx.worker.registerHandler('series_expand', async ({ job }) => {
      catalogOrder.push(
        job.user_id === alice.userId ? 'Alice' : job.user_id === bob.userId ? 'Bob' : 'Charlie'
      );
      return { result: { ok: true }, total: 1 };
    });

    const queueCatalog = (id: string, u: { userId: string; libraryId: string }, offsetSec: number) =>
      appCtx.repos.jobRepo.createJob({
        id,
        type: 'series_expand',
        userId: u.userId,
        libraryId: u.libraryId,
        payload: { seriesId: `ser_${id}` },
        progressTotal: 1,
        now: new Date(baseMs + offsetSec * 1000).toISOString()
      });

    queueCatalog('a1', alice, 1);
    queueCatalog('a2', alice, 2);
    queueCatalog('a3', alice, 3);
    queueCatalog('a4', alice, 4);
    queueCatalog('b1', bob, 5);
    queueCatalog('b2', bob, 6);
    queueCatalog('c1', charlie, 7);

    while (await appCtx.worker.processNextJob(['series_expand', 'series_enrich_volumes', 'series_apply_edition_covers', 'book_enrich'])) {
      // dépile toute la voie catalog
    }
    expect(catalogOrder).toEqual(['Alice', 'Bob', 'Charlie', 'Alice', 'Bob', 'Alice', 'Alice']);

    // 2. Voie `import` : 2 slots en parallèle MAIS max 1 import actif par utilisateur
    //    Alice a 2 imports + Bob a 1 import -> Alice #1 et Bob #1 tournent EN PARALLÈLE, Alice #2 attend Alice #1 !
    const runningImports = new Set<string>();
    const resolvers = new Map<string, () => void>();
    appCtx.worker.registerHandler('collection_import', async ({ job }) => {
      runningImports.add(job.id);
      await new Promise<void>((resolve) => {
        resolvers.set(job.id, resolve);
      });
      runningImports.delete(job.id);
      return { result: { ok: true }, total: 1 };
    });

    appCtx.repos.jobRepo.createJob({
      id: 'imp_alice_1',
      type: 'collection_import',
      userId: alice.userId,
      libraryId: alice.libraryId,
      payload: {},
      progressTotal: 10,
      now: new Date(baseMs + 10_000).toISOString()
    });
    appCtx.repos.jobRepo.createJob({
      id: 'imp_alice_2',
      type: 'collection_import',
      userId: alice.userId,
      libraryId: alice.libraryId,
      payload: {},
      progressTotal: 10,
      now: new Date(baseMs + 11_000).toISOString()
    });
    appCtx.repos.jobRepo.createJob({
      id: 'imp_bob_1',
      type: 'collection_import',
      userId: bob.userId,
      libraryId: bob.libraryId,
      payload: {},
      progressTotal: 5,
      now: new Date(baseMs + 12_000).toISOString()
    });

    // 3. Voie `interactive` : 3 Photos IA en parallèle simultanément !
    const runningPhotos = new Set<string>();
    const photoResolvers = new Map<string, () => void>();
    appCtx.worker.registerHandler('photo_ocr', async ({ job }) => {
      runningPhotos.add(job.id);
      await new Promise<void>((resolve) => {
        photoResolvers.set(job.id, resolve);
      });
      runningPhotos.delete(job.id);
      return { result: { items: [] }, total: 1 };
    });

    for (const [id, u, off] of [
      ['p_alice', alice, 20],
      ['p_bob', bob, 21],
      ['p_charlie', charlie, 22]
    ] as const) {
      appCtx.repos.jobRepo.createJob({
        id,
        type: 'photo_ocr',
        userId: u.userId,
        libraryId: u.libraryId,
        payload: {},
        progressTotal: 1,
        now: new Date(baseMs + off * 1000).toISOString()
      });
    }

    appCtx.worker.start();
    try {
      // Attendre que les slots soient remplis
      for (let i = 0; i < 40; i++) {
        if (runningImports.size === 2 && runningPhotos.size === 3) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      // Import : Alice #1 + Bob #1 en parallèle, jamais Alice #2 en même temps qu'Alice #1
      expect(runningImports.has('imp_alice_1')).toBe(true);
      expect(runningImports.has('imp_bob_1')).toBe(true);
      expect(runningImports.has('imp_alice_2')).toBe(false);

      // Photo IA : les 3 photos tournent simultanément !
      expect(runningPhotos.size).toBe(3);

      // Libère Alice #1 -> Alice #2 doit alors démarrer automatiquement !
      resolvers.get('imp_alice_1')?.();
      for (let i = 0; i < 40; i++) {
        if (runningImports.has('imp_alice_2')) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(runningImports.has('imp_alice_2')).toBe(true);
    } finally {
      for (const r of resolvers.values()) r();
      for (const r of photoResolvers.values()) r();
      appCtx.worker.stop();
    }
  });

  it('v2.18.0 — POST /api/series/merge (fusion multi-séries Couche 3 isolée par foyer + anti-doublon) & PATCH /api/library/books/:id (résolution seriesId automatique)', async () => {
    const regA = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'MergeOwnerA',
        email: 'merge-a@biblio.test',
        password: 'Password123',
        gdprAccepted: true
      })
    });
    const cookieA = extractCookie(regA);

    const regB = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'MergeOwnerB',
        email: 'merge-b@biblio.test',
        password: 'Password123',
        gdprAccepted: true
      })
    });
    const cookieB = extractCookie(regB);

    const now = new Date().toISOString();
    const sMain = appCtx.repos.catalogRepo.createSeries({
      id: 'ser_bosch_main',
      franchiseId: null,
      canonicalName: 'Harry Bosch',
      normalizedKey: 'harry bosch',
      editionSignature: '',
      aliases: [],
      primaryAuthors: ['Michael Connelly'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });
    const sGlm = appCtx.repos.catalogRepo.createSeries({
      id: 'ser_bosch_glm',
      franchiseId: null,
      canonicalName: 'Harry Bosch (le Grand livre du mois)',
      normalizedKey: 'harry bosch',
      editionSignature: 'le grand livre du mois',
      aliases: [],
      primaryAuthors: ['Michael Connelly'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });
    const sFl = appCtx.repos.catalogRepo.createSeries({
      id: 'ser_bosch_fl',
      franchiseId: null,
      canonicalName: 'Harry Bosch (Éditions France loisirs)',
      normalizedKey: 'harry bosch',
      editionSignature: 'editions france loisirs',
      aliases: [],
      primaryAuthors: ['Michael Connelly'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });

    const mkBook = (id: string, seriesId: string | null, title: string, vol: number | null) =>
      appCtx.repos.catalogRepo.upsertBookAutomatic({
        id,
        workCanonicalId: `w_${id}`,
        seriesId,
        title,
        normalizedTitle: title.toLowerCase(),
        volumeNumber: vol,
        volumeLabel: vol !== null ? String(vol) : null,
        sortOrder: vol,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Michael Connelly'],
        scriptwriters: [],
        illustrators: [],
        colorists: [],
        publisher: 'Seuil',
        collectionName: null,
        publishYear: '2000',
        pageCount: 380,
        description: null,
        language: 'fr',
        mainCategory: 'Roman',
        subgenres: [],
        coverKey: null,
        wikidataQid: null,
        inventaireUri: null,
        sourceOrigin: 'auto',
        now
      });

    // Série principale : T.1 possédé + T.8 fantôme non possédé (qui doit être masqué lors de la fusion !)
    mkBook('bk_b1', sMain.id, 'Les Égouts de Los Angeles', 1);
    mkBook('bk_b8_ghost', sMain.id, 'Wonderland avenue', 8);
    // Série GLM : T.8 possédé
    mkBook('bk_b8_glm', sGlm.id, 'Wonderland avenue', 8);
    // Série FL : T.16 possédé
    mkBook('bk_b16_fl', sFl.id, 'Dans la ville en feu', 16);
    // Livre sans seriesId (cas Alix T.45 issu d'une notice BnF sans ensemble 460)
    mkBook('bk_alix_45', null, "L'Œil du Minotaure", null);

    // Foyer A possède les 3 tomes Bosch (répartis dans 3 séries) + Alix T.45 sans série
    await appCtx.app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieA },
      body: JSON.stringify({ bookIds: ['bk_b1', 'bk_b8_glm', 'bk_b16_fl', 'bk_alix_45'], status: 'owned' })
    });
    // Foyer B possède aussi bk_b8_glm (pour vérifier l'isolation stricte Couche 3)
    await appCtx.app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieB },
      body: JSON.stringify({ bookIds: ['bk_b8_glm'], status: 'owned' })
    });

    // 1. Fusion multi-séries de 3 séries vers 'ser_bosch_main' ("Harry Bosch")
    const mergeRes = await appCtx.app.request('/api/series/merge', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieA },
      body: JSON.stringify({
        sourceSeriesIds: [sMain.id, sGlm.id, sFl.id],
        targetSeriesId: sMain.id
      })
    });
    expect(mergeRes.status).toBe(200);
    const mergeBody = (await mergeRes.json()) as {
      targetSeriesId: string;
      targetSeriesName: string;
      mergedSeriesCount: number;
      movedBooksCount: number;
    };
    expect(mergeBody.targetSeriesId).toBe(sMain.id);
    expect(mergeBody.targetSeriesName).toBe('Harry Bosch');
    expect(mergeBody.mergedSeriesCount).toBe(3);
    expect(mergeBody.movedBooksCount).toBe(2);

    // Vérification Foyer A : une seule série "Harry Bosch" avec 3/3 possédés (le doublon non possédé bk_b8_ghost est masqué !)
    const pullA = (await (await appCtx.app.request('/api/sync/pull', { headers: { cookie: cookieA } })).json()) as {
      series: Array<{ id: string; canonicalName: string; ownedCount: number; knownVolumesCount: number }>;
    };
    const boschSeriesA = pullA.series.filter((s) => s.canonicalName.toLowerCase().includes('bosch'));
    expect(boschSeriesA).toHaveLength(1);
    expect(boschSeriesA[0].id).toBe(sMain.id);
    expect(boschSeriesA[0].ownedCount).toBe(3);
    expect(boschSeriesA[0].knownVolumesCount).toBe(3);

    // Vérification isolation Foyer B : voit toujours sa série GLM intacte (Couche 3 privée au Foyer A)
    const pullB = (await (await appCtx.app.request('/api/sync/pull', { headers: { cookie: cookieB } })).json()) as {
      series: Array<{ id: string; canonicalName: string }>;
    };
    expect(pullB.series.some((s) => s.id === sGlm.id)).toBe(true);

    // 2. PATCH /api/library/books/:bookId avec seriesName seul (cas Alix T.45) -> résout/crée seriesId automatiquement !
    const patchAlixRes = await appCtx.app.request('/api/library/books/bk_alix_45', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: cookieA },
      body: JSON.stringify({ seriesName: 'Alix', volumeNumber: 45, volumeLabel: '45' })
    });
    expect(patchAlixRes.status).toBe(200);
    const patchAlixBody = (await patchAlixRes.json()) as {
      book: { seriesId: string | null; seriesName: string | null; volumeNumber: number | null };
    };
    expect(patchAlixBody.book.seriesId).toBeTruthy();
    expect(patchAlixBody.book.seriesName).toBe('Alix');
    expect(patchAlixBody.book.volumeNumber).toBe(45);

    const pullAAfterAlix = (await (await appCtx.app.request('/api/sync/pull', { headers: { cookie: cookieA } })).json()) as {
      series: Array<{ id: string; canonicalName: string; ownedCount: number }>;
    };
    const alixSeries = pullAAfterAlix.series.find((s) => s.canonicalName === 'Alix');
    expect(alixSeries).toBeDefined();
    expect(alixSeries!.ownedCount).toBe(1);
  });

  it('n’émet aucune alerte lors du 1er enrichissement initial, filtre [N-1..N+1] toute l’année et auto-nettoie les vieilles alertes (v1.2.2)', async () => {
    // 1. Validation pure de isRecentReleaseYear : année précédente, année en cours et année + 1 toute l'année
    const dec2026 = new Date('2026-12-01T12:00:00Z');
    expect(isRecentReleaseYear('2025', dec2026)).toBe(true);
    expect(isRecentReleaseYear('2026', dec2026)).toBe(true);
    expect(isRecentReleaseYear('2027', dec2026)).toBe(true);
    expect(isRecentReleaseYear('2024', dec2026)).toBe(false);
    expect(isRecentReleaseYear('2004', dec2026)).toBe(false);
    expect(isRecentReleaseYear(null, dec2026)).toBe(false);

    const feb2027 = new Date('2027-02-10T12:00:00Z');
    expect(isRecentReleaseYear('2026', feb2027)).toBe(true);
    expect(isRecentReleaseYear('2027', feb2027)).toBe(true);
    expect(isRecentReleaseYear('2028', feb2027)).toBe(true);
    expect(isRecentReleaseYear('2025', feb2027)).toBe(false);
    expect(isRecentReleaseYear('2004', feb2027)).toBe(false);

    // 2. Série pas encore enrichie (`is_complete_expanded = 0`) : le 1er passage établit la baseline -> 0 alerte même sur tome 2026 !
    const reg = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'BaselineTester',
        email: 'baseline@biblio.test',
        password: 'Password123',
        gdprAccepted: true
      })
    });
    const cookie = extractCookie(reg);
    const created = await appCtx.app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        title: 'Ma Saga T.1',
        authors: ['Auteur Saga'],
        seriesName: 'Ma Saga Baseline',
        volumeNumber: 1,
        oneShot: false,
        expandSeries: false,
        isIntegral: false,
        includedVolumes: [],
        ownershipStatus: 'owned'
      })
    });
    const body = (await created.json()) as { book: { seriesId: string } };
    const seriesId = body.book.seriesId;
    const libraryId = appCtx.repos.libraryRepo.findLibraryByUserId(
      appCtx.repos.userRepo.findByEmail('baseline@biblio.test')!.id
    )!.id;

    db.run('UPDATE series SET wikidata_qid = ?, is_complete_expanded = 0 WHERE id = ?', ['Q999999', seriesId]);

    const firstPass = await appCtx.services.notificationService.checkReleasesForLibrary(libraryId, dec2026);
    expect(firstPass.newAlertsCount).toBe(0);

    // 3. Auto-nettoyage à la lecture (listActiveReleaseAlerts) :
    //    - vieille alerte 2018 héritée -> auto-acquittée
    //    - alerte langue étrangère (nl) récente -> auto-acquittée
    //    - alerte titre intégrale récente (même avec is_integral = 0) -> auto-acquittée
    //    - alerte valide 2025 en français dans la série possédée -> conservée !
    const nowIso = dec2026.toISOString();
    const insertBookAndAlert = (params: {
      id: string;
      alertId: string;
      title: string;
      year: string | null;
      lang: string;
      vol: number | null;
    }) => {
      db.run(
        `INSERT INTO books (
           id, work_canonical_id, series_id, title, normalized_title, volume_number, volume_label, sort_order,
           is_hors_serie, is_integral, included_volumes_json, authors_json, scriptwriters_json, illustrators_json,
           publisher, collection_name, publish_year, page_count, description, language, main_category,
           subgenres_json, cover_key, wikidata_qid, inventaire_uri, source_origin, locked_fields_json,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, '[]', '["Auteur Saga"]', '[]', '[]', 'Éditeur', NULL, ?, 48, NULL, ?, 'BD', '[]', NULL, NULL, NULL, 'auto', '[]', ?, ?)`,
        [
          params.id,
          `work_${params.id}`,
          seriesId,
          params.title,
          params.title.toLowerCase(),
          params.vol,
          params.vol ? String(params.vol) : null,
          params.vol,
          params.year,
          params.lang,
          nowIso,
          nowIso
        ]
      );
      db.run(
        `INSERT INTO series_release_alerts (id, library_id, series_id, book_id, detected_at, dismissed_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
        [params.alertId, libraryId, seriesId, params.id, nowIso]
      );
    };

    insertBookAndAlert({
      id: 'bk_rel_old_2018',
      alertId: 'alt_rel_old_2018',
      title: 'Ma Saga — Ancien tome',
      year: '2018',
      lang: 'fr',
      vol: 2
    });
    insertBookAndAlert({
      id: 'bk_rel_nl_2026',
      alertId: 'alt_rel_nl_2026',
      title: 'Mijn Saga',
      year: '2026',
      lang: 'nl',
      vol: 3
    });
    insertBookAndAlert({
      id: 'bk_rel_int_2026',
      alertId: 'alt_rel_int_2026',
      title: "Ma Saga L'intégrale Tome 1",
      year: '2026',
      lang: 'fr',
      vol: null
    });
    insertBookAndAlert({
      id: 'bk_rel_ok_2025',
      alertId: 'alt_rel_ok_2025',
      title: 'Ma Saga — Nouveauté 2025',
      year: '2025',
      lang: 'fr',
      vol: 4
    });

    const activeAlerts = appCtx.services.notificationService.listActiveReleaseAlerts(libraryId, dec2026);
    expect(activeAlerts.map((a) => a.alertId)).toEqual(['alt_rel_ok_2025']);

    // Vérifie que les 3 alertes invalides ont bien été marquées dismissed_at en base SQLite
    const remainingRaw = db.all<{ id: string }>(
      'SELECT id FROM series_release_alerts WHERE library_id = ? AND dismissed_at IS NULL',
      [libraryId]
    );
    expect(remainingRaw.map((r) => r.id)).toEqual(['alt_rel_ok_2025']);
  });

  it('v1.2.2-dev.2 — fusionne publishYear BnF sur un même ISBN issu d’Inventaire, exécute POST /api/releases/check en job asynchrone 202 (anti-doublon) et enrichit par ISBN un tome sans date', async () => {
    const localDb = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(localDb, path.resolve(process.cwd(), 'migrations'));
    const localCoversDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-rel-async-'));

    try {
      const currentYear = new Date().getUTCFullYear();
      const recentYear = String(currentYear - 1);
      const currentYearStr = String(currentYear);

      const customConnectors: BibliographicConnectors = {
        bnf: {
          async lookupByIsbn(isbn13) {
            if (isbn13 === '9791036399992') {
              return {
                source: 'bnf',
                isbn13,
                title: 'Tome 13 (résolu par filet ISBN)',
                authors: ['Romain Pujol', 'Vincent Caut'],
                scriptwriters: ['Romain Pujol'],
                illustrators: ['Vincent Caut'],
                publisher: 'Bayard jeunesse',
                publishYear: currentYearStr,
                pageCount: 48,
                language: 'fr',
                rawSubjects: []
              };
            }
            return null;
          },
          async searchByEnsembleId(ensId) {
            if (ensId !== '44264196') return [];
            return [
              {
                title: "Le seul, l'unique",
                volumeNumber: 5,
                volumeLabel: '5',
                bnfEnsembleId: '44264196',
                authors: ['Romain Pujol', 'Vincent Caut'],
                isbn13s: ['9782408007454'],
                editionRecords: [
                  {
                    isbn13: '9782408007454',
                    publisher: 'BD kids',
                    publishYear: '2018',
                    pageCount: 48,
                    source: 'bnf'
                  }
                ],
                publisher: 'BD kids',
                publishYear: '2018',
                pageCount: 48,
                language: 'fr',
                source: 'bnf'
              },
              {
                title: 'Le roi des surprises',
                volumeNumber: 12,
                volumeLabel: '12',
                bnfEnsembleId: '44264196',
                authors: ['Romain Pujol', 'Vincent Caut'],
                isbn13s: ['9791036385155'],
                editionRecords: [
                  {
                    isbn13: '9791036385155',
                    publisher: 'Bayard jeunesse',
                    publishYear: recentYear,
                    pageCount: 48,
                    source: 'bnf'
                  }
                ],
                publisher: 'Bayard jeunesse',
                publishYear: recentYear,
                pageCount: 48,
                language: 'fr',
                source: 'bnf'
              }
            ];
          },
          async sampleByCollectionName() { return []; },
          async searchByTitleAndAuthor() { return []; }
        },
        sudoc: { async lookupByIsbn() { return null; } },
        inventaire: {
          async lookupByIsbn() { return null; },
          async searchSeriesUri(name) {
            return name.toLowerCase() === 'avni' ? { seriesUri: 'inv:ser_avni', wikidataQid: null } : null;
          },
          async fetchSeriesWorks(uri) {
            if (uri !== 'inv:ser_avni') return [];
            return [
              {
                title: "Le seul, l'unique",
                volumeNumber: 5,
                volumeLabel: '5',
                inventaireUri: 'inv:avni_t5',
                authors: ['Romain Pujol'],
                isbn13s: ['9782408007454'],
                publishYear: null,
                source: 'inventaire'
              },
              {
                title: 'Le roi des surprises',
                volumeNumber: 12,
                volumeLabel: '12',
                inventaireUri: 'inv:avni_t12',
                authors: ['Romain Pujol'],
                isbn13s: ['9791036385155'],
                publishYear: null,
                source: 'inventaire'
              },
              {
                title: 'Tome 13 (sans date au graphe)',
                volumeNumber: 13,
                volumeLabel: '13',
                inventaireUri: 'inv:avni_t13',
                authors: ['Romain Pujol'],
                isbn13s: ['9791036399992'],
                publishYear: null,
                source: 'inventaire'
              }
            ];
          }
        },
        wikidata: {
          async lookupWorkByQid() { return null; },
          async fetchSeriesWorksByQid() { return []; }
        },
        googleBooks: { async lookupByIsbn() { return null; } },
        openLibrary: { async lookupByIsbn() { return null; } }
      };

      const localApp = createApp({
        db: localDb,
        config: loadServerConfig({ NODE_ENV: 'test', COVERS_DIR: localCoversDir }),
        connectors: customConnectors,
        coverFetchImpl: (async () => new Response('', { status: 404 })) as typeof fetch
      });

      try {
        const reg = await localApp.app.request('/api/auth/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            username: 'AvniTester',
            email: 'avni@biblio.test',
            password: 'Password123',
            gdprAccepted: true
          })
        });
        const cookie = extractCookie(reg);

        const created = await localApp.app.request('/api/books/manual', {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({
            title: 'Une vie rose bonbon !',
            authors: ['Romain Pujol', 'Vincent Caut'],
            seriesName: 'Avni',
            volumeNumber: 6,
            oneShot: false,
            expandSeries: false,
            isIntegral: false,
            includedVolumes: [],
            ownershipStatus: 'owned'
          })
        });
        const { book } = (await created.json()) as { book: { seriesId: string } };
        localDb.run(
          'UPDATE series SET bnf_ensemble_ids_json = ?, is_complete_expanded = 1 WHERE id = ?',
          [JSON.stringify(['44264196']), book.seriesId]
        );

        // 1. POST /api/releases/check retourne immédiatement 202 + job asynchrone
        const check1 = await localApp.app.request('/api/releases/check', {
          method: 'POST',
          headers: { cookie }
        });
        expect(check1.status).toBe(202);
        const body1 = (await check1.json()) as {
          ok: boolean;
          alreadyRunning: boolean;
          job: { id: string; type: string; status: string; progressTotal: number };
        };
        expect(body1.ok).toBe(true);
        expect(body1.alreadyRunning).toBe(false);
        expect(body1.job.type).toBe('releases_check');
        expect(body1.job.status).toBe('pending');
        expect(body1.job.progressTotal).toBe(1);

        // 2. Un 2e appel immédiat se rattache au même job (anti-doublon foyer)
        const check2 = await localApp.app.request('/api/releases/check', {
          method: 'POST',
          headers: { cookie }
        });
        expect(check2.status).toBe(202);
        const body2 = (await check2.json()) as { alreadyRunning: boolean; job: { id: string } };
        expect(body2.alreadyRunning).toBe(true);
        expect(body2.job.id).toBe(body1.job.id);

        // 3. Exécution du job par le worker sur sa voie dédiée `releases_check`
        const processed = await localApp.worker.processNextJob(['releases_check']);
        expect(processed).toBe(true);

        const finishedJob = localApp.repos.jobRepo.findJobById(body1.job.id)!;
        expect(finishedJob.status).toBe('done');
        expect(finishedJob.progress_done).toBe(1);
        expect(finishedJob.progress_total).toBe(1);
        const resultPayload = JSON.parse(finishedJob.result_json || '{}') as {
          checkedSeriesCount: number;
          newAlertsCount: number;
        };
        expect(resultPayload.checkedSeriesCount).toBe(1);
        expect(resultPayload.newAlertsCount).toBe(2);

        // 4. Vérifie que mergeGraphWorks a bien fusionné publish_year BnF sur T.5 (2018) et T.12 (recentYear),
        //    et que le filet de sécurité ISBN a enrichi T.13 (currentYearStr) !
        const seriesBooks = localApp.repos.catalogRepo.listBooksBySeriesId(book.seriesId);
        const t5 = seriesBooks.find((b) => b.volume_number === 5);
        const t12 = seriesBooks.find((b) => b.volume_number === 12);
        const t13 = seriesBooks.find((b) => b.volume_number === 13);
        expect(t5?.publish_year).toBe('2018');
        expect(t12?.publish_year).toBe(recentYear);
        expect(t12?.publisher).toBe('Bayard jeunesse');
        expect(t13?.publish_year).toBe(currentYearStr);

        // 5. GET /api/releases remonte uniquement T.12 et T.13 (JAMAIS T.5 de 2018 !)
        const relRes = await localApp.app.request('/api/releases', { headers: { cookie } });
        const relBody = (await relRes.json()) as { alerts: Array<{ book: { volumeNumber: number; publishYear: string } }> };
        const alertedVols = relBody.alerts.map((a) => a.book.volumeNumber).sort((a, b) => a - b);
        expect(alertedVols).toEqual([12, 13]);
      } finally {
        localApp.cronScheduler.stop();
        localApp.worker.stop();
      }
    } finally {
      localDb.close();
      fs.rmSync(localCoversDir, { recursive: true, force: true });
    }
  });
});

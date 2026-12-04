// src/server/services/collective-and-admin-propagation.test.ts
// Tests d'intégration SQLite :memory: (rejeu complet 0001 -> 0015) :
// 1. Verrou 10 foyers actifs (>= 10 livres chacun) : sommeil garanti en dessous, réveil au cap
// 2. Couche 1.5 Collectif : auto-application, protection contre Robots (Couche 1),
//    primauté Couche 2 Admin et Couche 3 Foyer
// 3. Digeste Admin : champs structurels, conflits, hideFromSeries vs livres possédés,
//    validation (Couche 2), rejet + mémoire 3x, e-mail hebdomadaire Resend (idempotent & 0 mail si vide)
// 4. Propagation Admin perso (`is_admin = 1` uniquement, jamais les autres membres du foyer)
//    excluant couverture, sous-genres, hiddenSeriesIds, livres privés et fusions de séries
// 5. Tâche rétroactive `promote_admin_overrides` (`dryRun` puis exécution + croisement pipeline_logs)

import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabaseAdapter } from '../db/sqlite.adapter';
import { applySqlMigrations } from '../db/migrator';
import { loadServerConfig } from '../config';
import { createApp } from '../app';
import type { MailSender } from '../connectors/resend.connector';
import { compactAlnumKey, extractFranchiseBaseName } from '../../shared/bibliographic/text-normalize.util';

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

describe('Intelligence collective (Couche 1.5) & Propagation Admin Couche 2', () => {
  let db: SqliteDatabaseAdapter;
  let ctx: ReturnType<typeof createApp>;
  let sentMails: Array<{ to: string; subject: string; text: string; html: string }>;

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, path.resolve(process.cwd(), 'migrations'));
    sentMails = [];
    const mailSender: MailSender = {
      sendEmail: async (msg) => {
        sentMails.push({ to: msg.to, subject: msg.subject, text: msg.text ?? '', html: msg.html });
        return { sent: true, providerId: `mail_${sentMails.length}` };
      }
    };
    const config = loadServerConfig({
      NODE_ENV: 'test',
      APP_ENV: 'production',
      ADMIN_EMAIL: 'admin@biblio.test',
      JWT_SECRET: 'test-secret-collective',
      CRON_ENABLED: 'false'
    });
    ctx = createApp({ db, config, mailSender });
  });

  afterEach(() => {
    db.close();
  });

  async function registerUser(username: string, email: string) {
    const res = await ctx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, email, password: 'Password123!', gdprAccepted: true })
    });
    expect(res.status).toBe(201);
    const cookie = extractCookie(res);
    const body = (await res.json()) as {
      ok: true;
      profile: {
        user: { id: string; username: string; isAdmin: boolean };
        library: { id: string; familyInviteCode: string };
      };
    };
    return { cookie, profile: body.profile };
  }

  function seedPublicBook(id: string, opts?: { title?: string; seriesId?: string | null; volumeNumber?: number | null }) {
    const now = '2026-12-01T10:00:00.000Z';
    return ctx.repos.catalogRepo.upsertBookAutomatic({
      id,
      workCanonicalId: `work:${id}`,
      seriesId: opts?.seriesId ?? null,
      title: opts?.title ?? `Album ${id}`,
      normalizedTitle: (opts?.title ?? `album ${id}`).toLowerCase(),
      volumeNumber: opts?.volumeNumber ?? 1,
      volumeLabel: opts?.volumeNumber !== undefined ? String(opts.volumeNumber) : '1',
      sortOrder: opts?.volumeNumber ?? 1,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Loisel'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'Casterman',
      collectionName: null,
      publishYear: '2018',
      pageCount: 240,
      description: null,
      language: 'fr',
      mainCategory: 'Autre',
      subgenres: [],
      coverKey: null,
      wikidataQid: null,
      inventaireUri: null,
      sourceOrigin: 'auto',
      privateLibraryId: null,
      now
    });
  }

  function seedSeries(id: string, name: string) {
    const now = '2026-12-01T10:00:00.000Z';
    return ctx.repos.catalogRepo.createSeries({
      id,
      franchiseId: null,
      canonicalName: name,
      normalizedKey: name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(),
      editionSignature: '',
      aliases: [],
      primaryAuthors: ['Loisel'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });
  }

  /** Crée N foyers avec `booksPerLibrary` livres chacun (possédés) pour tester le seuil des 10 foyers actifs. */
  function seedLibrariesWithBooks(count: number, booksPerLibrary: number, prefix = 'lib'): string[] {
    const now = '2026-12-01T10:00:00.000Z';
    const fillerBookIds: string[] = [];
    for (let b = 0; b < booksPerLibrary; b++) {
      const bid = `bk_fill_${prefix}_${b}`;
      seedPublicBook(bid, { title: `Filler ${prefix} ${b}` });
      fillerBookIds.push(bid);
    }

    const libIds: string[] = [];
    for (let i = 0; i < count; i++) {
      const uid = `usr_${prefix}_${i}`;
      const lid = `lib_${prefix}_${i}`;
      db.run(
        `INSERT INTO users (id, username, email, password_hash, is_admin, gdpr_accepted_at, created_at, updated_at)
         VALUES (?, ?, ?, 'hash', 0, ?, ?, ?)`,
        [uid, `user_${prefix}_${i}`, `${prefix}_${i}@test.local`, now, now, now]
      );
      ctx.repos.libraryRepo.createLibrary({
        id: lid,
        name: `Foyer ${prefix} ${i}`,
        ownerUserId: uid,
        familyInviteCode: `FAM${prefix.toUpperCase()}${i}`,
        friendShareToken: `PUB${prefix.toUpperCase()}${i}`,
        now
      });
      for (const bid of fillerBookIds) {
        ctx.repos.libraryRepo.upsertLibraryBookStatus({
          libraryId: lid,
          bookId: bid,
          status: 'owned',
          wishedByUserId: null,
          now
        });
      }
      libIds.push(lid);
    }
    return libIds;
  }

  it('reste en sommeil tant que moins de 10 foyers actifs (>= 10 livres) existent, même avec 15 foyers peu remplis', () => {
    const targetBook = seedPublicBook('bk_target_sleep');
    // 15 foyers avec seulement 5 livres chacun (< 10 livres -> non comptés comme actifs !)
    const smallLibs = seedLibrariesWithBooks(15, 5, 'small');
    const now = '2026-12-02T10:00:00.000Z';
    for (const lid of smallLibs.slice(0, 6)) {
      ctx.repos.libraryRepo.setLibraryBookOverrides(
        lid,
        targetBook.id,
        { isIntegral: true, includedVolumes: ['1', '2', '3'] },
        now
      );
    }

    const status = ctx.services.collectiveService.getStatus();
    expect(status.activeLibrariesCount).toBe(0);
    expect(status.isActive).toBe(false);

    const sweep = ctx.services.collectiveService.runEvaluationPass();
    expect(sweep.skipped).toBe(true);
    expect(sweep.reason).toBe('below_active_libraries_threshold');

    // Le livre central n'a pas été modifié
    const reloaded = ctx.repos.catalogRepo.findBookById(targetBook.id)!;
    expect(reloaded.is_integral).toBe(0);

    // En revanche, la simulation Admin (ignoreActivationGate=true, dryRun=true) peut prévisualiser sans rien écrire
    const sim = ctx.services.collectiveService.runEvaluationPass({ dryRun: true, ignoreActivationGate: true });
    expect(sim.skipped).toBe(false);
    expect(sim.autoAppliedCount).toBe(1);
    expect(ctx.repos.catalogRepo.findBookById(targetBook.id)!.is_integral).toBe(0);
  });

  it('auto-applique en Couche 1.5 dès 10 foyers actifs, résiste aux Robots Couche 1, respecte Couche 2 Admin et Couche 3 Foyer', async () => {
    const admin = await registerUser('Mathieu', 'admin@biblio.test');
    const ser = seedSeries('ser_mg', 'Magasin Général');
    const targetBook = seedPublicBook('bk_mg_int1', { title: 'Magasin Général Intégrale 1', seriesId: ser.id });
    const adminLockedBook = seedPublicBook('bk_admin_locked', { title: 'Locked Book', seriesId: ser.id });
    const conflictBook = seedPublicBook('bk_conflict', { title: 'Conflict Book', seriesId: ser.id });
    const ghostBook = seedPublicBook('bk_ghost', { title: 'Faux Tome BnF', seriesId: ser.id, volumeNumber: 99 });
    const realHsBook = seedPublicBook('bk_real_hs', { title: 'Vrai Hors-Série', seriesId: ser.id, volumeNumber: null });

    // Verrouiller Couche 2 Admin sur `adminLockedBook`
    ctx.repos.catalogRepo.applyLockedBookFields(
      adminLockedBook.id,
      'admin',
      { mainCategory: 'Roman' },
      '2026-12-01T12:00:00.000Z'
    );

    // 10 foyers actifs (>= 10 livres chacun)
    const activeLibs = seedLibrariesWithBooks(10, 10, 'act');
    const now = '2026-12-02T10:00:00.000Z';

    // 4 foyers unanimes déclarent `bk_mg_int1` comme Intégrale T.1-3 + BD -> Auto Couche 1.5
    for (const lid of activeLibs.slice(0, 4)) {
      ctx.repos.libraryRepo.setLibraryBookOverrides(
        lid,
        targetBook.id,
        { isIntegral: true, includedVolumes: ['1', '2', '3'], mainCategory: 'BD' },
        now
      );
    }
    // Un 5e foyer garde une surcharge locale Couche 3 différente (`mainCategory: 'Comics'`)
    ctx.repos.libraryRepo.setLibraryBookOverrides(
      activeLibs[5],
      targetBook.id,
      { genres: ['Perso'], coverKey: 'cov_local_5' },
      now
    );

    // 5 foyers votent `BD` sur `adminLockedBook` (verrouillé `Roman` en Couche 2 Admin) -> DOIT être ignoré !
    for (const lid of activeLibs.slice(0, 5)) {
      ctx.repos.libraryRepo.setLibraryBookOverrides(lid, adminLockedBook.id, { mainCategory: 'BD' }, now);
    }

    // 4 POUR `Manga` vs 1 CONTRE `BD` sur `conflictBook` -> petit échantillon avec désaccord -> Digeste Admin (`pending`)
    for (const lid of activeLibs.slice(0, 4)) {
      ctx.repos.libraryRepo.setLibraryBookOverrides(lid, conflictBook.id, { mainCategory: 'Manga' }, now);
    }
    ctx.repos.libraryRepo.setLibraryBookOverrides(activeLibs[4], conflictBook.id, { mainCategory: 'BD' }, now);

    // 4 foyers masquent `bk_ghost` que 0 foyer ne possède -> Digeste Admin (`pending`)
    for (const lid of activeLibs.slice(0, 4)) {
      ctx.repos.libraryRepo.setLibraryBookOverrides(lid, ghostBook.id, { hiddenSeriesIds: [ser.id] }, now);
    }

    // 4 foyers masquent `bk_real_hs` mais 2 foyers le possèdent réellement -> bloqué par contre-signal implicite !
    for (const lid of activeLibs.slice(0, 4)) {
      ctx.repos.libraryRepo.setLibraryBookOverrides(lid, realHsBook.id, { hiddenSeriesIds: [ser.id] }, now);
    }
    for (const lid of activeLibs.slice(4, 6)) {
      ctx.repos.libraryRepo.upsertLibraryBookStatus({
        libraryId: lid,
        bookId: realHsBook.id,
        status: 'owned',
        wishedByUserId: null,
        now
      });
    }

    const sweep = ctx.services.collectiveService.runEvaluationPass({ nowDate: new Date('2026-12-06T03:00:00.000Z') });
    expect(sweep.skipped).toBe(false);
    expect(sweep.activeLibrariesCount).toBe(10);
    expect(sweep.autoAppliedCount).toBe(2); // integral + mainCategory sur bk_mg_int1
    expect(sweep.skippedLockedByAdminCount).toBeGreaterThanOrEqual(1);

    // 1. Vérifier Couche 1.5 écrite sur `bk_mg_int1`
    const updatedTarget = ctx.repos.catalogRepo.findBookById(targetBook.id)!;
    expect(updatedTarget.is_integral).toBe(1);
    expect(JSON.parse(updatedTarget.included_volumes_json)).toEqual(['1', '2', '3']);
    expect(updatedTarget.main_category).toBe('BD');
    expect(JSON.parse(updatedTarget.collective_locked_fields_json ?? '[]')).toEqual(
      expect.arrayContaining(['isIntegral', 'includedVolumes', 'mainCategory'])
    );
    expect(JSON.parse(updatedTarget.locked_fields_json)).toEqual([]); // Pas verrouillé Admin

    // 2. Un robot (Couche 1) ne peut PAS écraser les champs verrouillés en Couche 1.5
    ctx.repos.catalogRepo.upsertBookAutomatic({
      id: targetBook.id,
      workCanonicalId: targetBook.work_canonical_id,
      seriesId: ser.id,
      title: targetBook.title,
      normalizedTitle: targetBook.normalized_title,
      volumeNumber: 1,
      volumeLabel: '1',
      sortOrder: 1,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: ['99'],
      authors: ['Loisel'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'Casterman',
      collectionName: null,
      publishYear: '2018',
      pageCount: 240,
      description: null,
      language: 'fr',
      mainCategory: 'Roman',
      subgenres: [],
      coverKey: null,
      wikidataQid: null,
      inventaireUri: null,
      sourceOrigin: 'auto',
      now: '2026-12-06T04:00:00.000Z'
    });
    const afterRobot = ctx.repos.catalogRepo.findBookById(targetBook.id)!;
    expect(afterRobot.is_integral).toBe(1);
    expect(JSON.parse(afterRobot.included_volumes_json)).toEqual(['1', '2', '3']);
    expect(afterRobot.main_category).toBe('BD');

    // 3. Couche 2 Admin sur `adminLockedBook` est restée intouchable
    expect(ctx.repos.catalogRepo.findBookById(adminLockedBook.id)!.main_category).toBe('Roman');

    // 4. Vérifier propositions `pending` : `conflictBook` et `ghostBook` oui, `realHsBook` NON !
    const pending = ctx.services.collectiveService.listProposals({ status: 'pending' });
    expect(pending.some((p) => p.targetId === conflictBook.id && p.fieldKey === 'mainCategory')).toBe(true);
    expect(pending.some((p) => p.targetId === ghostBook.id && p.fieldKey === 'hideFromSeries')).toBe(true);
    expect(pending.some((p) => p.targetId === realHsBook.id)).toBe(false);

    // 5. Digeste hebdomadaire Admin (dimanche 2026-12-06) -> 1 seul e-mail envoyé, idempotent la même semaine
    const sunday = new Date('2026-12-06T09:00:00.000Z'); // Dimanche
    const dig1 = await ctx.services.collectiveService.runWeeklyAdminDigest(sunday);
    expect(dig1.skipped).toBe(false);
    expect(dig1.emailsSent).toBe(1);
    expect(sentMails).toHaveLength(1);
    expect(sentMails[0].to).toBe('admin@biblio.test');
    expect(sentMails[0].html).toContain('/admin?tab=collectif');

    const dig2 = await ctx.services.collectiveService.runWeeklyAdminDigest(sunday);
    expect(dig2.skipped).toBe(true);
    expect(sentMails).toHaveLength(1);

    // 6. Rejet Admin + mémoire des rejets (ne réapparaît pas tant que les votes ne triplent pas)
    const conflictProp = pending.find((p) => p.targetId === conflictBook.id)!;
    ctx.services.collectiveService.rejectProposal(conflictProp.id, admin.profile.user.id);
    const sweepAfterReject = ctx.services.collectiveService.runEvaluationPass();
    expect(sweepAfterReject.skippedRejectedCooldownCount).toBeGreaterThanOrEqual(1);
    expect(
      ctx.services.collectiveService.listProposals({ status: 'pending' }).some((p) => p.id === conflictProp.id)
    ).toBe(false);

    // 7. Validation Admin sur `ghostBook` -> détache le faux tome de la série et verrouille `seriesId` en Couche 2
    const ghostProp = pending.find((p) => p.targetId === ghostBook.id)!;
    ctx.services.collectiveService.approveProposal(ghostProp.id, admin.profile.user.id);
    const fixedGhost = ctx.repos.catalogRepo.findBookById(ghostBook.id)!;
    expect(fixedGhost.series_id).toBeNull();
    expect(JSON.parse(fixedGhost.locked_fields_json)).toContain('seriesId');
  });

  it('propage uniquement les champs factuels modifiés par le compte Admin (jamais un autre membre du foyer, jamais couverture/sous-genres/fusions)', async () => {
    const admin = await registerUser('Mathieu', 'admin@biblio.test');
    const partner = await registerUser('Compagne', 'partner@biblio.test');
    const otherUser = await registerUser('Ami', 'ami@biblio.test');

    // La compagne rejoint le MÊME foyer que l'Admin (elle est non-admin dans le même foyer !)
    const joinRes = await ctx.app.request('/api/social/family/join', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: partner.cookie },
      body: JSON.stringify({ inviteCode: admin.profile.library.familyInviteCode })
    });
    expect(joinRes.status).toBe(200);

    const ser1 = seedSeries('ser_a', 'Série A');
    const ser2 = seedSeries('ser_b', 'Série B');
    const book = seedPublicBook('bk_prop', { title: 'Album Original', seriesId: ser1.id, volumeNumber: 1 });
    const otherBook = seedPublicBook('bk_partner', { title: 'Album Partner', seriesId: ser1.id, volumeNumber: 2 });

    // Un autre foyer a déjà posé son choix Couche 3 perso sur `bk_prop`
    ctx.repos.libraryRepo.setLibraryBookOverrides(
      otherUser.profile.library.id,
      book.id,
      { mainCategory: 'Comics' },
      '2026-12-01T12:00:00.000Z'
    );

    // 1. Admin édite `bk_prop` avec `propagateToCentral: true` en modifiant intégrale + genre principal + couverture + sous-genres + hiddenSeriesIds
    const adminPatchRes = await ctx.app.request(`/api/library/books/${book.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: admin.cookie },
      body: JSON.stringify({
        title: 'Album Original', // inchangé -> ne doit PAS être verrouillé !
        isIntegral: true,
        includedVolumes: ['1', '2', '3'],
        mainCategory: 'BD',
        coverKey: 'cov_edition_mathieu', // DOIT rester local Couche 3 !
        genres: ['Étagère salon'], // DOIT rester local Couche 3 !
        hiddenSeriesIds: [ser1.id], // DOIT rester local Couche 3 !
        propagateToCentral: true
      })
    });
    expect(adminPatchRes.status).toBe(200);

    const centralBook = ctx.repos.catalogRepo.findBookById(book.id)!;
    expect(centralBook.is_integral).toBe(1);
    expect(JSON.parse(centralBook.included_volumes_json)).toEqual(['1', '2', '3']);
    expect(centralBook.main_category).toBe('BD');
    // Jamais propagé : couverture, sous-genres, hiddenSeriesIds (series_id reste ser1.id), titre inchangé non verrouillé
    expect(centralBook.cover_key).toBeNull();
    expect(JSON.parse(centralBook.subgenres_json)).toEqual([]);
    expect(centralBook.series_id).toBe(ser1.id);
    const adminLocks = JSON.parse(centralBook.locked_fields_json) as string[];
    expect(adminLocks).toEqual(expect.arrayContaining(['isIntegral', 'includedVolumes', 'mainCategory']));
    expect(adminLocks).not.toContain('title');
    expect(adminLocks).not.toContain('coverKey');
    expect(adminLocks).not.toContain('genres');

    // Couche 3 de l'autre foyer reste intacte (`Comics` > `BD`)
    const otherView = ctx.services.libraryService.getBookDetail(
      otherUser.profile.library.id,
      otherUser.profile.user.id,
      book.id
    );
    expect(otherView.book.mainCategory).toBe('Comics');
    // Mais il hérite bien de la correction factuelle qu'il n'avait pas surchargée (`isIntegral` T.1-3)
    expect(otherView.book.isIntegral).toBe(true);
    expect(otherView.book.includedVolumes).toEqual(['1', '2', '3']);

    // 2. Admin décoche `propagateToCentral: false` -> reste 100 % privé Couche 3
    const localOnlyRes = await ctx.app.request(`/api/library/books/${otherBook.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: admin.cookie },
      body: JSON.stringify({
        volumeNumber: 9,
        propagateToCentral: false
      })
    });
    expect(localOnlyRes.status).toBe(200);
    expect(ctx.repos.catalogRepo.findBookById(otherBook.id)!.volume_number).toBe(2);

    // 3. L'autre membre DU MÊME FOYER (`is_admin = 0`) envoie `propagateToCentral: true` -> STRICTEMENT IGNORÉ côté serveur !
    const partnerRes = await ctx.app.request(`/api/library/books/${otherBook.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: partner.cookie },
      body: JSON.stringify({
        volumeNumber: 77,
        mainCategory: 'Manga',
        propagateToCentral: true
      })
    });
    expect(partnerRes.status).toBe(200);
    const centralAfterPartner = ctx.repos.catalogRepo.findBookById(otherBook.id)!;
    expect(centralAfterPartner.volume_number).toBe(2);
    expect(centralAfterPartner.main_category).toBe('Autre');
    expect(JSON.parse(centralAfterPartner.locked_fields_json)).toEqual([]);

    // 4. Rattachement individuel Admin -> Couche 2, mais fusion de série entière -> strictement locale + signal collectif
    const attachSingleRes = await ctx.app.request('/api/series/attach', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: admin.cookie },
      body: JSON.stringify({
        bookIds: [otherBook.id],
        targetSeriesId: ser2.id,
        propagateToCentral: true
      })
    });
    expect(attachSingleRes.status).toBe(200);
    expect(ctx.repos.catalogRepo.findBookById(otherBook.id)!.series_id).toBe(ser2.id);

    const mergeSeriesRes = await ctx.app.request('/api/series/merge', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: admin.cookie },
      body: JSON.stringify({
        sourceSeriesIds: [ser1.id, ser2.id],
        targetSeriesId: ser1.id
      })
    });
    expect(mergeSeriesRes.status).toBe(200);
    // La fusion de série ne modifie pas `books.series_id` en central mais dépose un signal collectif
    expect(ctx.repos.catalogRepo.findBookById(otherBook.id)!.series_id).toBe(ser2.id);
    const signals = ctx.repos.collectiveRepo.listAllSignals();
    expect(signals.some((s) => s.action_type === 'merge_series' && s.target_id === ser2.id)).toBe(true);
  });

  it('promeut rétroactivement les corrections historiques factuelles de l’Admin (dryRun puis exécution, hors perso et livres privés)', async () => {
    const admin = await registerUser('Mathieu', 'admin@biblio.test');
    const b1 = seedPublicBook('bk_hist_1', { title: 'Historique 1', volumeNumber: 1 });
    const b2 = seedPublicBook('bk_hist_2', { title: 'Historique 2 (perso uniquement)', volumeNumber: 2 });
    const now = '2026-12-01T15:00:00.000Z';

    // Surcharges historiques déjà présentes dans le foyer Admin
    ctx.repos.libraryRepo.setLibraryBookOverrides(
      admin.profile.library.id,
      b1.id,
      {
        isIntegral: true,
        includedVolumes: ['1', '2'],
        mainCategory: 'BD',
        coverKey: 'cov_perso_ignored',
        genres: ['Sous-genre perso ignoré'],
        hiddenSeriesIds: ['ser_ignored']
      },
      now
    );
    // b2 n'a QUE couverture + sous-genres -> 0 diff factuel -> doit être ignoré !
    ctx.repos.libraryRepo.setLibraryBookOverrides(
      admin.profile.library.id,
      b2.id,
      { coverKey: 'cov_only', genres: ['Perso'] },
      now
    );

    // Simuler une trace récente dans pipeline_logs pour b1 sous le user_id de Mathieu
    ctx.repos.logRepo.append({
      traceId: 'audit_hist_1',
      userId: admin.profile.user.id,
      channel: 'api',
      stage: 'library',
      step: 'books/:id',
      status: 'ok',
      summary: `PATCH /api/library/books/${b1.id}`,
      payload: { path: `/api/library/books/${b1.id}` },
      now
    });

    // 1. Dry-run : aucune écriture, aperçu complet + confirmation audit log
    const dryRes = await ctx.app.request('/api/admin/collective/promote-admin-overrides?dryRun=1', {
      method: 'POST',
      headers: { cookie: admin.cookie }
    });
    expect(dryRes.status).toBe(200);
    const dryBody = (await dryRes.json()) as {
      ok: true;
      report: {
        dryRun: boolean;
        eligibleBooksCount: number;
        promotedBooksCount: number;
        confirmedByAuditLogCount: number;
        skippedNoFactualDiffCount: number;
        samples: Array<{ bookId: string; changedFields: string[]; confirmedByAuditLog: boolean }>;
      };
    };
    expect(dryBody.report.dryRun).toBe(true);
    expect(dryBody.report.eligibleBooksCount).toBe(1);
    expect(dryBody.report.promotedBooksCount).toBe(0);
    expect(dryBody.report.confirmedByAuditLogCount).toBe(1);
    expect(dryBody.report.skippedNoFactualDiffCount).toBe(1);
    expect(dryBody.report.samples[0].bookId).toBe(b1.id);
    expect(dryBody.report.samples[0].confirmedByAuditLog).toBe(true);
    expect(dryBody.report.samples[0].changedFields).toEqual(
      expect.arrayContaining(['isIntegral', 'includedVolumes', 'mainCategory'])
    );
    expect(ctx.repos.catalogRepo.findBookById(b1.id)!.is_integral).toBe(0);

    // 2. Exécution réelle : promeut b1 en Couche 2 (hors couverture/sous-genres) et laisse b2 intact
    const execRes = await ctx.app.request('/api/admin/collective/promote-admin-overrides?dryRun=0', {
      method: 'POST',
      headers: { cookie: admin.cookie }
    });
    expect(execRes.status).toBe(200);
    const execBody = (await execRes.json()) as { ok: true; report: { promotedBooksCount: number } };
    expect(execBody.report.promotedBooksCount).toBe(1);

    const b1After = ctx.repos.catalogRepo.findBookById(b1.id)!;
    expect(b1After.is_integral).toBe(1);
    expect(JSON.parse(b1After.included_volumes_json)).toEqual(['1', '2']);
    expect(b1After.main_category).toBe('BD');
    expect(b1After.cover_key).toBeNull();
    expect(JSON.parse(b1After.subgenres_json)).toEqual([]);
    expect(JSON.parse(b1After.locked_fields_json)).toEqual(
      expect.arrayContaining(['isIntegral', 'includedVolumes', 'mainCategory'])
    );

    const b2After = ctx.repos.catalogRepo.findBookById(b2.id)!;
    expect(b2After.cover_key).toBeNull();
    expect(JSON.parse(b2After.locked_fields_json)).toEqual([]);
  });

  it('normalise "Album de ..." et ": série classique", protège Abélard Intégrale et fusionne livres/séries sans perte', async () => {
    // 1. Normalisation générique des variantes BnF
    expect(extractFranchiseBaseName('Album de Boule & Bill').normalizedKey).toBe('boule et bill');
    expect(extractFranchiseBaseName('Les albums de Gaston').normalizedKey).toBe('gaston');
    expect(extractFranchiseBaseName('Les Schtroumpfs: série classique').normalizedKey).toBe('les schtroumpfs');
    expect(compactAlnumKey('Bwouf allô Bill ?')).toBe(compactAlnumKey('Bwoufallo Bill ?'));

    // 2. Garde-fou Abélard : ne jamais effacer `includedVolumes: ["1","2"]` par `[]` si `isIntegral` reste `true`
    const now = '2026-12-04T19:00:00.000Z';
    const abelard = ctx.repos.catalogRepo.upsertBookAutomatic({
      id: 'bk_abelard_int1',
      workCanonicalId: 'work:abelard:int1',
      seriesId: null,
      title: 'Abélard, Intégrale 1',
      normalizedTitle: 'abelard integrale 1',
      volumeNumber: 1,
      volumeLabel: 'Int. 1',
      sortOrder: 10001,
      isHorsSerie: false,
      isIntegral: true,
      includedVolumes: ['1', '2'],
      authors: ['Régis Hautière'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'Dargaud',
      collectionName: null,
      publishYear: '2015',
      pageCount: 112,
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
    const diffKeep = ctx.repos.catalogRepo.computeFactualBookDiff(abelard, {
      isIntegral: true,
      includedVolumes: []
    });
    expect(diffKeep.changedFields).not.toContain('includedVolumes');
    const diffUnset = ctx.repos.catalogRepo.computeFactualBookDiff(abelard, {
      isIntegral: false,
      includedVolumes: []
    });
    expect(diffUnset.changedFields).toEqual(expect.arrayContaining(['isIntegral', 'includedVolumes']));

    // 3. Fusion catalogue Admin de livres et séries sans aucune perte pour 2 foyers
    const u1 = await registerUser('UserA', 'admin@biblio.test');
    const u2 = await registerUser('UserB', 'userb@biblio.test');
    const serKeep = seedSeries('ser_keep', 'Boule et Bill');
    const serDrop = seedSeries('ser_drop', 'Album de Boule & Bill');
    const bKeep = seedPublicBook('bk_keep', { title: 'Tu te rappelles, Bill ?', seriesId: serKeep.id, volumeNumber: 6 });
    const bDrop = seedPublicBook('bk_drop', { title: 'Tu te rappelles, Bill ?', seriesId: serDrop.id, volumeNumber: 17 });
    ctx.repos.catalogRepo.upsertBookEdition({
      isbn13: '9782800106892',
      bookId: bDrop.id,
      publisher: 'Dupuis',
      collectionName: null,
      publishYear: '1980',
      pageCount: 48,
      coverKey: null,
      source: 'auto',
      now
    });

    // u1 possède bKeep et a masqué bDrop dans serDrop ; u2 possède bDrop avec sous-genre perso
    ctx.repos.libraryRepo.upsertLibraryBookStatus({
      libraryId: u1.profile.library.id,
      bookId: bKeep.id,
      status: 'owned',
      wishedByUserId: null,
      now
    });
    ctx.repos.libraryRepo.setLibraryBookOverrides(
      u1.profile.library.id,
      bDrop.id,
      { hiddenSeriesIds: [serDrop.id] },
      now
    );
    ctx.repos.libraryRepo.upsertLibraryBookStatus({
      libraryId: u2.profile.library.id,
      bookId: bDrop.id,
      status: 'owned',
      wishedByUserId: null,
      now
    });
    ctx.repos.libraryRepo.setLibraryBookOverrides(
      u2.profile.library.id,
      bDrop.id,
      { genres: ['Humour'], coverKey: 'cov_u2_1980' },
      now
    );

    const serRes = ctx.repos.catalogRepo.mergeCatalogSeriesAdmin(serKeep.id, serDrop.id, now);
    expect(serRes.merged).toBe(true);
    expect(ctx.repos.catalogRepo.findSeriesById(serDrop.id)).toBeNull();

    const bookRes = ctx.repos.catalogRepo.mergeCatalogBooksAdmin(bKeep.id, bDrop.id, now);
    expect(bookRes.merged).toBe(true);
    expect(bookRes.movedEditions).toBe(1);
    expect(ctx.repos.catalogRepo.findBookById(bDrop.id)).toBeNull();
    expect(ctx.repos.catalogRepo.findBookByIsbn13('9782800106892')?.id).toBe(bKeep.id);

    // u1 possède toujours bKeep et il n'est PAS masqué dans serKeep
    const u1Lb = ctx.repos.libraryRepo.findLibraryBook(u1.profile.library.id, bKeep.id)!;
    expect(u1Lb.status).toBe('owned');
    expect(JSON.parse(u1Lb.overrides_json).hiddenSeriesIds ?? []).not.toContain(serKeep.id);

    // u2 possède toujours bKeep avec sa couverture perso et ses sous-genres intacts !
    const u2Lb = ctx.repos.libraryRepo.findLibraryBook(u2.profile.library.id, bKeep.id)!;
    expect(u2Lb.status).toBe('owned');
    expect(JSON.parse(u2Lb.overrides_json).coverKey).toBe('cov_u2_1980');
    expect(JSON.parse(u2Lb.overrides_json).genres).toEqual(['Humour']);
  });
});

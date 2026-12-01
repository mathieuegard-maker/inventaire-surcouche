// src/server/services/notification.service.ts
// Service métier Nouveautés Séries (anti-faux-positifs intégrales), Préférences Notifications & Digests Push/E-mail.

import crypto from 'node:crypto';
import { annotateIntegralCoverage } from '../../shared/bibliographic/integral.util';
import { escapeHtml } from '../../shared/utils/sanitize.util';
import type { BackgroundJobView, BookView, NotificationChannel, NotificationFrequency } from '../../shared/types/domain.types';
import { assertSafeWebPushEndpoint, type DnsLookupFn } from '../utils/ssrf-guard.util';
import type { ServerConfig } from '../config';
import type { MailSender } from '../connectors/resend.connector';
import type { WebPushSender } from '../connectors/webpush.connector';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { BackgroundJobRow, JobRepository } from '../repositories/job.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import type { NotificationRepository } from '../repositories/notification.repo';
import { mapJobRowToView } from '../workers/background-worker';
import type { IngestionService } from './acquisition/ingestion.service';
import type { SeriesGraphService } from './acquisition/series-graph.service';

export interface ReleaseAlertView {
  alertId: string;
  seriesId: string;
  seriesName: string;
  detectedAt: string;
  book: BookView;
}

export interface NotificationPrefsView {
  frequency: NotificationFrequency;
  dayOfWeek: number;
  dayOfMonth: number;
  hour: number;
  timezone: string;
  channel: NotificationChannel;
  lastNotifiedAt: string | null;
  vapidPublicKey: string;
  hasPushSubscription: boolean;
}

function getLocalPartsInTimezone(date: Date, timezone: string): {
  hour: number;
  dayOfWeek: number;
  dayOfMonth: number;
  dateKey: string;
} {
  try {
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hour12: false,
      weekday: 'short'
    });
    const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
    const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return {
      hour: Number(parts.hour ?? 0) % 24,
      dayOfWeek: wdMap[parts.weekday ?? 'Sat'] ?? 6,
      dayOfMonth: Number(parts.day ?? 1),
      dateKey: `${parts.year}-${parts.month}-${parts.day}`
    };
  } catch {
    return {
      hour: date.getUTCHours(),
      dayOfWeek: date.getUTCDay(),
      dayOfMonth: date.getUTCDate(),
      dateKey: date.toISOString().slice(0, 10)
    };
  }
}

/**
 * Vérifie qu'une année de parution correspond bien à une nouveauté récente :
 * - Année obligatoire (un tome sans année ou d'une ancienne année ex. 2004 n'est jamais une nouveauté) ;
 * - Accepte toute l'année : l'année précédente (`année - 1`), l'année en cours (`année`) et `année + 1` (à paraître).
 */
export function isRecentReleaseYear(publishYear: string | null | undefined, nowDate = new Date()): boolean {
  if (!publishYear) return false;
  const match = String(publishYear).trim().match(/\b((?:19|20)\d{2})\b/);
  if (!match) return false;
  const year = parseInt(match[1], 10);
  if (!Number.isFinite(year)) return false;

  const currentYear = nowDate.getUTCFullYear();
  const minYear = currentYear - 1;
  const maxYear = currentYear + 1;
  return year >= minYear && year <= maxYear;
}

const RELEASE_INTEGRAL_TITLE_RE = /\b(int[eé]grale?s?|coffret|omnibus|compilation|compil['’]?)\b/i;

function isFrenchOrUnspecifiedLanguage(language: string | null | undefined): boolean {
  if (!language || !language.trim()) return true;
  return /^fr(?:[-_]|$)/i.test(language.trim());
}

/**
 * Règle métier DRY unique d'éligibilité d'un tome aux Nouveautés d'une série suivie
 * (appliquée à la détection ET à la lecture / auto-nettoyage des alertes).
 */
function isEligibleReleaseBook(book: BookView, seriesId: string, nowDate: Date): boolean {
  if (book.ownershipStatus === 'owned' || book.ownedViaIntegral) return false;
  if (book.isIntegral || RELEASE_INTEGRAL_TITLE_RE.test(book.title)) return false;
  if (book.seriesId !== seriesId || book.hiddenSeriesIds.includes(seriesId)) return false;
  if (!isFrenchOrUnspecifiedLanguage(book.language)) return false;
  if (!isRecentReleaseYear(book.publishYear, nowDate)) return false;
  return true;
}

export class NotificationService {
  private readonly config: ServerConfig;
  private readonly notifRepo: NotificationRepository;
  private readonly catalogRepo: CatalogRepository;
  private readonly libraryRepo: LibraryRepository;
  private readonly ingestionService: IngestionService;
  private readonly seriesGraphService: SeriesGraphService;
  private readonly mailSender: MailSender;
  private readonly webPushSender: WebPushSender;
  private readonly jobRepo?: JobRepository;
  private readonly onJobEnqueued?: () => void;
  private readonly onJobChanged?: (row: BackgroundJobRow) => void;
  private readonly dnsLookup?: DnsLookupFn;
  private readonly onSsrfBlocked?: (info: { url: string; userId: string; clientIp: string; route: string }) => void;

  constructor(deps: {
    config: ServerConfig;
    notifRepo: NotificationRepository;
    catalogRepo: CatalogRepository;
    libraryRepo: LibraryRepository;
    ingestionService: IngestionService;
    seriesGraphService: SeriesGraphService;
    mailSender: MailSender;
    webPushSender: WebPushSender;
    jobRepo?: JobRepository;
    onJobEnqueued?: () => void;
    onJobChanged?: (row: BackgroundJobRow) => void;
    dnsLookup?: DnsLookupFn;
    onSsrfBlocked?: (info: { url: string; userId: string; clientIp: string; route: string }) => void;
  }) {
    this.config = deps.config;
    this.notifRepo = deps.notifRepo;
    this.catalogRepo = deps.catalogRepo;
    this.libraryRepo = deps.libraryRepo;
    this.ingestionService = deps.ingestionService;
    this.seriesGraphService = deps.seriesGraphService;
    this.mailSender = deps.mailSender;
    this.webPushSender = deps.webPushSender;
    this.jobRepo = deps.jobRepo;
    this.onJobEnqueued = deps.onJobEnqueued;
    this.onJobChanged = deps.onJobChanged;
    this.dnsLookup = deps.dnsLookup;
    this.onSsrfBlocked = deps.onSsrfBlocked;
  }

  private collectFollowedSeriesIds(libraryId: string): {
    followedSeriesIds: Set<string>;
    firstFollowedAtBySeries: Map<string, string>;
    ownedViews: BookView[];
  } {
    const libRows = this.libraryRepo.listLibraryBooks(libraryId);
    const ownedRows = libRows.filter((r) => r.status === 'owned' && !r.deleted_at);

    const followedSeriesIds = new Set<string>();
    const firstFollowedAtBySeries = new Map<string, string>();
    const ownedViews: BookView[] = [];

    for (const lr of ownedRows) {
      const br = this.catalogRepo.findBookById(lr.book_id);
      if (!br) continue;
      const mv = this.ingestionService.buildMergedBookView(br, lr);
      ownedViews.push(mv);
      if (mv.seriesId && !mv.hiddenSeriesIds.includes(mv.seriesId)) {
        followedSeriesIds.add(mv.seriesId);
        const prev = firstFollowedAtBySeries.get(mv.seriesId);
        const addedAt = lr.added_at || lr.updated_at;
        if (!prev || addedAt < prev) {
          firstFollowedAtBySeries.set(mv.seriesId, addedAt);
        }
      }
    }

    return { followedSeriesIds, firstFollowedAtBySeries, ownedViews };
  }

  /**
   * Met en file un job asynchrone `releases_check` pour vérifier toutes les séries suivies du foyer
   * sans jamais subir de timeout HTTP/Cloudflare (anti-doublon par foyer).
   */
  enqueueReleaseCheckJob(userId: string, libraryId: string): { job: BackgroundJobView; alreadyRunning: boolean } {
    if (!this.jobRepo) {
      throw new Error('JobRepository requis pour enqueueReleaseCheckJob.');
    }
    const existing = this.jobRepo.findActiveJobByTypeAndPayloadKey('releases_check', `"libraryId":"${libraryId}"`);
    if (existing) {
      return { job: mapJobRowToView(existing), alreadyRunning: true };
    }
    const { followedSeriesIds } = this.collectFollowedSeriesIds(libraryId);
    const created = this.jobRepo.createJob({
      id: `job_${crypto.randomBytes(6).toString('hex')}`,
      type: 'releases_check',
      userId,
      libraryId,
      payload: { libraryId },
      progressTotal: followedSeriesIds.size,
      now: new Date().toISOString()
    });
    this.onJobChanged?.(created);
    this.onJobEnqueued?.();
    return { job: mapJobRowToView(created), alreadyRunning: false };
  }

  getPrefs(userId: string): NotificationPrefsView {
    const row = this.notifRepo.getPrefs(userId);
    const subs = this.notifRepo.listPushSubscriptions(userId);
    return {
      frequency: row?.frequency ?? 'weekly',
      dayOfWeek: row?.day_of_week ?? 6,
      dayOfMonth: row?.day_of_month ?? 1,
      hour: row?.hour ?? 9,
      timezone: row?.timezone ?? 'Europe/Paris',
      channel: row?.channel ?? 'push',
      lastNotifiedAt: row?.last_notified_at ?? null,
      vapidPublicKey: this.config.vapidPublicKey,
      hasPushSubscription: subs.length > 0
    };
  }

  savePrefs(
    userId: string,
    input: {
      frequency: NotificationFrequency;
      dayOfWeek: number;
      dayOfMonth: number;
      hour: number;
      timezone: string;
      channel: NotificationChannel;
    }
  ): NotificationPrefsView {
    const now = new Date().toISOString();
    this.notifRepo.upsertPrefs({ userId, ...input, now });
    return this.getPrefs(userId);
  }

  async subscribePush(
    userId: string,
    sub: { endpoint: string; keys: { p256dh: string; auth: string } },
    clientIp = 'local'
  ): Promise<void> {
    try {
      await assertSafeWebPushEndpoint(sub.endpoint, {
        skipDnsLookup: this.config.nodeEnv === 'test' && !this.dnsLookup,
        dnsLookup: this.dnsLookup
      });
    } catch (err) {
      this.onSsrfBlocked?.({
        url: sub.endpoint,
        userId,
        clientIp,
        route: '/api/notifications/push'
      });
      throw err;
    }
    this.notifRepo.upsertPushSubscription({
      id: `push_${crypto.randomBytes(6).toString('hex')}`,
      userId,
      endpoint: sub.endpoint,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
      now: new Date().toISOString()
    });
  }

  unsubscribePush(userId: string, endpoint?: string): void {
    this.notifRepo.deletePushSubscription(userId, endpoint);
  }

  /**
   * Envoie une notification Web Push immédiate à tous les appareils abonnés d'un utilisateur
   * (utilisée notamment à la fin d'un lot Photo IA lorsque l'utilisateur a coché « Me notifier »).
   */
  async sendDirectPushToUser(
    userId: string,
    payload: { title: string; body: string; url?: string }
  ): Promise<{ sentCount: number }> {
    const subs = this.notifRepo.listPushSubscriptions(userId);
    if (subs.length === 0) return { sentCount: 0 };
    let sentCount = 0;
    for (const sub of subs) {
      const res = await this.webPushSender.sendNotification(
        { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
        payload
      );
      if (res.sent) {
        sentCount++;
      } else if (res.gone) {
        this.notifRepo.deletePushSubscription(userId, sub.endpoint);
      }
    }
    return { sentCount };
  }

  /**
   * Liste les alertes nouveautés actives d'un foyer, en filtrant et auto-acquittant silencieusement
   * toute alerte devenue invalide (tome acquis ou couvert par intégrale, série plus possédée,
   * date trop ancienne ou absente, intégrale, langue non-FR ou livre exclu en Couche 3).
   */
  listActiveReleaseAlerts(libraryId: string, nowDate = new Date()): ReleaseAlertView[] {
    const rawAlerts = this.notifRepo.listActiveAlerts(libraryId);
    if (rawAlerts.length === 0) return [];

    // Récupère les séries possédées et les intégrales possédées du foyer (Couche 3 incluse)
    const ownedLibRows = this.libraryRepo
      .listLibraryBooks(libraryId)
      .filter((r) => r.status === 'owned' && !r.deleted_at);

    const ownedSeriesIds = new Set<string>();
    const ownedIntegrals: BookView[] = [];
    for (const lr of ownedLibRows) {
      const br = this.catalogRepo.findBookById(lr.book_id);
      if (!br) continue;
      const mv = this.ingestionService.buildMergedBookView(br, lr);
      if (mv.seriesId && !mv.hiddenSeriesIds.includes(mv.seriesId)) {
        ownedSeriesIds.add(mv.seriesId);
      }
      if (mv.isIntegral && mv.includedVolumes.length > 0) ownedIntegrals.push(mv);
    }

    const now = nowDate.toISOString();
    const out: ReleaseAlertView[] = [];

    for (const alert of rawAlerts) {
      const bookRow = this.catalogRepo.findBookById(alert.book_id);
      if (!bookRow || !ownedSeriesIds.has(alert.series_id)) {
        this.notifRepo.dismissAlert(libraryId, alert.id, now);
        continue;
      }
      const libRow = this.libraryRepo.findLibraryBook(libraryId, bookRow.id);
      const merged = this.ingestionService.buildMergedBookView(bookRow, libRow);
      const [annotated] = annotateIntegralCoverage([merged], ownedIntegrals);

      if (!isEligibleReleaseBook(annotated, alert.series_id, nowDate)) {
        this.notifRepo.dismissAlert(libraryId, alert.id, now);
        continue;
      }

      const seriesRow = this.catalogRepo.findSeriesById(alert.series_id);
      out.push({
        alertId: alert.id,
        seriesId: alert.series_id,
        seriesName: seriesRow?.canonical_name ?? annotated.seriesName ?? '',
        detectedAt: alert.detected_at,
        book: annotated
      });
    }

    return out;
  }

  /**
   * Vérifie les sorties sur toutes les séries suivies par un foyer :
   * - Baseline silencieuse : le 1er enrichissement d'une série (`is_complete_expanded === 0`) ne crée aucune alerte ;
   * - Delta strict : seuls les tomes nouvellement ajoutés à la série (absents avant cette passe OU créés au catalogue
   *   après l'enrichissement initial de la série et après le début du suivi du foyer) sont candidats ;
   * - Sécurité date de parution : année précédente ou année en cours (+ année + 1 à paraître), jamais de vieux tomes ;
   * - Zéro faux positif sur les tomes déjà possédés, couverts par une intégrale, intégrales, exclusions Couche 3 ou non-FR.
   */
  async checkReleasesForLibrary(
    libraryId: string,
    nowDate = new Date(),
    options?: {
      onProgress?: (done: number, total: number, currentSeriesName?: string) => void;
      isCancelled?: () => boolean;
    }
  ): Promise<{ checkedSeriesCount: number; newAlertsCount: number }> {
    const { followedSeriesIds, firstFollowedAtBySeries, ownedViews } = this.collectFollowedSeriesIds(libraryId);

    const ownedIntegrals = ownedViews.filter((b) => b.isIntegral && b.includedVolumes.length > 0);
    let newAlertsCount = 0;
    let checkedSeriesCount = 0;
    const totalSeries = followedSeriesIds.size;
    const now = nowDate.toISOString();

    options?.onProgress?.(0, totalSeries);

    for (const seriesId of followedSeriesIds) {
      if (options?.isCancelled?.()) break;

      const seriesBefore = this.catalogRepo.findSeriesById(seriesId);
      const currentSeriesName = seriesBefore?.canonical_name ?? undefined;
      options?.onProgress?.(checkedSeriesCount, totalSeries, currentSeriesName);

      const wasAlreadyExpanded = Boolean(seriesBefore && seriesBefore.is_complete_expanded === 1);
      const lastCheckedBeforeMs = seriesBefore?.last_checked_at
        ? new Date(seriesBefore.last_checked_at).getTime()
        : NaN;
      const bookIdsBefore = new Set(this.catalogRepo.listBooksBySeriesId(seriesId).map((b) => b.id));

      await this.seriesGraphService.expandSeriesByGraph(seriesId, { isCancelled: options?.isCancelled });

      if (options?.isCancelled?.()) break;

      // Le 1er enrichissement établit la baseline des tomes déjà existants : ce ne sont pas des nouveautés !
      if (!wasAlreadyExpanded) {
        checkedSeriesCount++;
        options?.onProgress?.(checkedSeriesCount, totalSeries, currentSeriesName);
        continue;
      }

      // Calcule le numéro max possédé dans la série (incluant les tomes couverts par intégrales)
      const seriesBooks = this.catalogRepo.listBooksBySeriesId(seriesId);
      const bookCreatedAtById = new Map(seriesBooks.map((br) => [br.id, br.created_at]));
      const mergedSeriesBooks = seriesBooks.map((br) =>
        this.ingestionService.buildMergedBookView(br, this.libraryRepo.findLibraryBook(libraryId, br.id))
      );
      const annotated = annotateIntegralCoverage(mergedSeriesBooks, ownedIntegrals);

      let maxOwnedVol = 0;
      for (const b of annotated) {
        if (b.ownershipStatus === 'owned' && b.seriesId === seriesId && !b.hiddenSeriesIds.includes(seriesId)) {
          if (b.volumeNumber && b.volumeNumber > maxOwnedVol) maxOwnedVol = b.volumeNumber;
          for (const inc of b.includedVolumes) {
            const n = parseInt(inc, 10);
            if (Number.isFinite(n) && n > maxOwnedVol) maxOwnedVol = n;
          }
        }
      }

      const firstFollowedAt = firstFollowedAtBySeries.get(seriesId) ?? null;
      const graceThresholdMs = firstFollowedAt ? new Date(firstFollowedAt).getTime() + 5 * 60 * 1000 : null;
      let fallbackIsbnEnrichCount = 0;

      for (const rawCandidate of annotated) {
        if (options?.isCancelled?.()) break;
        let candidate = rawCandidate;

        // Pré-filtrage rapide hors année (évite tout appel réseau inutile sur les tomes possédés, intégrales, etc.)
        if (candidate.ownershipStatus === 'owned' || candidate.ownedViaIntegral) continue;
        if (candidate.isIntegral || RELEASE_INTEGRAL_TITLE_RE.test(candidate.title)) continue;
        if (candidate.seriesId !== seriesId || candidate.hiddenSeriesIds.includes(seriesId)) continue;
        if (!isFrenchOrUnspecifiedLanguage(candidate.language)) continue;
        // On alerte uniquement sur les tomes suivants (> maxOwnedVol) ou sans numéro
        if (maxOwnedVol > 0 && candidate.volumeNumber !== null && candidate.volumeNumber <= maxOwnedVol) {
          continue;
        }

        // Delta strict : nouvellement apparu dans cette passe OU créé au catalogue après la baseline série + suivi foyer
        const newlyDiscoveredNow = !bookIdsBefore.has(candidate.id);
        const createdAtRaw = bookCreatedAtById.get(candidate.id);
        const createdAtMs = createdAtRaw ? new Date(createdAtRaw).getTime() : NaN;
        const createdAfterFollow =
          graceThresholdMs !== null && Number.isFinite(createdAtMs) && createdAtMs > graceThresholdMs;
        const createdAfterInitialBaseline =
          !Number.isFinite(lastCheckedBeforeMs) || (Number.isFinite(createdAtMs) && createdAtMs > lastCheckedBeforeMs);
        if (!newlyDiscoveredNow && !(createdAfterFollow && createdAfterInitialBaseline)) {
          continue;
        }

        // Filet de sécurité : si un tome nouvellement découvert a un ISBN mais toujours pas d'année après le graphe,
        // tente une résolution ISBN unitaire (BnF / SUDOC / Google Books) avant de trancher son éligibilité.
        if (newlyDiscoveredNow && !candidate.publishYear && candidate.primaryIsbn13 && fallbackIsbnEnrichCount < 5) {
          fallbackIsbnEnrichCount++;
          try {
            await this.ingestionService.enrichExistingBookByIsbn(candidate.id, candidate.primaryIsbn13);
            const refreshedRow = this.catalogRepo.findBookById(candidate.id);
            if (refreshedRow) {
              const refreshedMerged = this.ingestionService.buildMergedBookView(
                refreshedRow,
                this.libraryRepo.findLibraryBook(libraryId, refreshedRow.id)
              );
              const [refreshedAnnotated] = annotateIntegralCoverage([refreshedMerged], ownedIntegrals);
              candidate = refreshedAnnotated;
            }
          } catch {
            // best-effort : si l'enrichissement échoue, la règle d'éligibilité suit son cours
          }
        }

        // Règle d'éligibilité complète (incluant la date récente [N-1..N+1])
        if (!isEligibleReleaseBook(candidate, seriesId, nowDate)) continue;

        const inserted = this.notifRepo.createAlertIfAbsent({
          id: `alt_${crypto.randomBytes(6).toString('hex')}`,
          libraryId,
          seriesId,
          bookId: candidate.id,
          detectedAt: now
        });
        if (inserted) newAlertsCount++;
      }

      checkedSeriesCount++;
      options?.onProgress?.(checkedSeriesCount, totalSeries, currentSeriesName);
    }

    // Auto-nettoyage des éventuelles alertes obsolètes du foyer (ex. ancien millésime ou série supprimée)
    this.listActiveReleaseAlerts(libraryId, nowDate);

    return { checkedSeriesCount, newAlertsCount };
  }

  dismissAlerts(libraryId: string, alertId?: string): { dismissedCount: number } {
    const now = new Date().toISOString();
    if (alertId) {
      const ok = this.notifRepo.dismissAlert(libraryId, alertId, now);
      return { dismissedCount: ok ? 1 : 0 };
    }
    return { dismissedCount: this.notifRepo.dismissAllAlerts(libraryId, now) };
  }

  /**
   * Passe horaire de distribution des digests Push VAPID / E-mail Resend selon le fuseau horaire de chaque utilisateur.
   */
  async runHourlyDigestDispatch(nowDate = new Date()): Promise<{ notifiedUsers: number; pushSent: number; emailsSent: number }> {
    const rows = this.notifRepo.listEnabledPrefsWithUsers();
    let notifiedUsers = 0;
    let pushSent = 0;
    let emailsSent = 0;

    for (const pref of rows) {
      const local = getLocalPartsInTimezone(nowDate, pref.timezone);
      if (local.hour !== pref.hour) continue;
      if (pref.frequency === 'weekly' && local.dayOfWeek !== pref.day_of_week) continue;
      if (pref.frequency === 'monthly' && local.dayOfMonth !== pref.day_of_month) continue;

      // Évite un double envoi le même jour local
      if (pref.last_notified_at) {
        const lastLocal = getLocalPartsInTimezone(new Date(pref.last_notified_at), pref.timezone);
        if (lastLocal.dateKey === local.dateKey) continue;
      }

      const alerts = this.listActiveReleaseAlerts(pref.library_id, nowDate);
      if (alerts.length === 0) continue;

      const summaryTitle = `${alerts.length} nouveauté(s) dans vos séries`;
      const summaryBody = alerts
        .slice(0, 5)
        .map((a) => `${a.seriesName} — ${a.book.title}`)
        .join(', ');

      let delivered = false;

      if (pref.channel === 'push' || pref.channel === 'both') {
        const subs = this.notifRepo.listPushSubscriptions(pref.user_id);
        for (const sub of subs) {
          const res = await this.webPushSender.sendNotification(
            { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
            { title: summaryTitle, body: summaryBody, url: '/releases' }
          );
          if (res.sent) {
            pushSent++;
            delivered = true;
          } else if (res.gone) {
            this.notifRepo.deletePushSubscription(pref.user_id, sub.endpoint);
          }
        }
      }

      if (pref.channel === 'email' || pref.channel === 'both') {
        const mailRes = await this.mailSender.sendEmail({
          to: pref.email,
          subject: `${summaryTitle} — Ma Bibliothèque Cloud`,
          html: `<p>Bonjour ${escapeHtml(pref.username)},</p><p>De nouvelles sorties sont disponibles dans vos séries suivies :</p><ul>${alerts
            .slice(0, 10)
            .map((a) => `<li><strong>${escapeHtml(a.seriesName)}</strong> : ${escapeHtml(a.book.title)}</li>`)
            .join('')}</ul>`
        });
        if (mailRes.sent) {
          emailsSent++;
          delivered = true;
        }
      }

      if (delivered) {
        this.notifRepo.markNotified(pref.user_id, nowDate.toISOString());
        notifiedUsers++;
      }
    }

    return { notifiedUsers, pushSent, emailsSent };
  }
}

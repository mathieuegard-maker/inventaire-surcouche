// src/server/services/collective.service.ts
// Moteur d'Intelligence Collective (Couche 1.5) :
// - En sommeil total sous 10 foyers actifs (>= 10 livres chacun)
// - Calcul par agrégation `library_books` (1 foyer = 1 voix) + `collective_signals`
// - Borne inférieure de Wilson (95 %) + 0 opposition sous 10 voix sur la fiche
// - Hiérarchie stricte : Couche 3 Foyer > Couche 2 Admin > Couche 1.5 Collectif > Couche 1 Robots
// - Digeste hebdomadaire Admin (Resend, 0 e-mail si vide ou en sommeil)

import crypto from 'node:crypto';
import {
  COLLECTIVE_ACTIVE_LIBRARY_MIN_BOOKS,
  COLLECTIVE_MIN_ACTIVE_LIBRARIES,
  evaluateCollectiveConsensus,
  getLockedFieldsForCollectiveKey,
  shouldReopenRejectedProposal,
  stableSerializeCollectiveValue,
  type CollectiveFieldKey
} from '../../shared/bibliographic/collective-consensus.util';
import { parseIncludedVolumeNumbers } from '../../shared/bibliographic/integral.util';
import { escapeHtml } from '../../shared/utils/sanitize.util';
import type {
  BookMainCategory,
  CollectiveProposalStatus,
  CollectiveProposalView,
  CollectiveStatusView,
  CollectiveSweepReport,
  LibraryBookOverrides
} from '../../shared/types/domain.types';
import type { ServerConfig } from '../config';
import type { MailSender } from '../connectors/resend.connector';
import type { DatabaseAdapter } from '../db/database.adapter';
import { AppError } from '../middleware/error.middleware';
import type { BookRow, CatalogRepository, LockedBookFieldPatch } from '../repositories/catalog.repo';
import type {
  CollectiveProposalRow,
  CollectiveRepository,
  PublicOverrideRow
} from '../repositories/collective.repo';
import type { JobRepository } from '../repositories/job.repo';
import type { LogRepository } from '../repositories/log.repo';
import type { UserRepository } from '../repositories/user.repo';

const FIELD_LABELS_FR: Record<string, string> = {
  integral: 'Intégrale & tomes inclus',
  volumeNumber: 'Numéro de tome',
  isHorsSerie: 'Statut Hors-série',
  mainCategory: 'Genre principal',
  title: 'Titre',
  authors: 'Auteurs',
  publisher: 'Éditeur',
  publishYear: 'Année de parution',
  pageCount: 'Pagination',
  seriesAssignment: 'Série / One-shot',
  hideFromSeries: 'Retrait d’un faux tome de la série',
  merge_books: 'Fusion de livres doublons',
  merge_series: 'Fusion de séries doublons'
};

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function parseOverrides(raw: string | null | undefined): LibraryBookOverrides {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as LibraryBookOverrides) : {};
  } catch {
    return {};
  }
}

function safeJsonParse(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function hashCanonical(serialized: string): string {
  return crypto.createHash('sha256').update(serialized).digest('hex').slice(0, 16);
}

function getIsoWeekKey(date: Date): string {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

interface FieldVoteEntry {
  libraryId: string;
  serialized: string;
  value: unknown;
}

export class CollectiveService {
  private readonly db: DatabaseAdapter;
  private readonly config?: ServerConfig;
  private readonly collectiveRepo: CollectiveRepository;
  private readonly catalogRepo: CatalogRepository;
  private readonly jobRepo: JobRepository;
  private readonly logRepo: LogRepository;
  private readonly userRepo: UserRepository;
  private readonly mailSender?: MailSender;

  constructor(deps: {
    db: DatabaseAdapter;
    config?: ServerConfig;
    collectiveRepo: CollectiveRepository;
    catalogRepo: CatalogRepository;
    jobRepo: JobRepository;
    logRepo: LogRepository;
    userRepo: UserRepository;
    mailSender?: MailSender;
  }) {
    this.db = deps.db;
    this.config = deps.config;
    this.collectiveRepo = deps.collectiveRepo;
    this.catalogRepo = deps.catalogRepo;
    this.jobRepo = deps.jobRepo;
    this.logRepo = deps.logRepo;
    this.userRepo = deps.userRepo;
    this.mailSender = deps.mailSender;
  }

  /**
   * Enregistre un signal structurel local (ex. fusion manuelle de 2 livres ou 2 séries)
   * à raison d'un signal à jour par foyer. Non bloquant.
   */
  recordSignal(input: {
    libraryId: string;
    userId: string | null;
    targetType: 'book' | 'series';
    targetId: string;
    actionType: 'merge_books' | 'merge_series';
    payload: Record<string, unknown>;
  }): void {
    try {
      const now = new Date().toISOString();
      this.collectiveRepo.upsertSignal({
        id: `csig_${crypto.randomBytes(6).toString('hex')}`,
        libraryId: input.libraryId,
        userId: input.userId,
        targetType: input.targetType,
        targetId: input.targetId,
        actionType: input.actionType,
        payloadJson: stableSerializeCollectiveValue(input.payload),
        now
      });
    } catch {
      // Non bloquant : l'action locale du foyer ne doit jamais échouer pour un signal collectif
    }
  }

  getStatus(): CollectiveStatusView {
    const activeLibrariesCount = this.collectiveRepo.countActiveLibraries(COLLECTIVE_ACTIVE_LIBRARY_MIN_BOOKS);
    const counts = this.collectiveRepo.getProposalCounts();
    const lastSweep = this.jobRepo.getCronRun('collective_sweep');
    const lastDigest = this.jobRepo.getCronRun('collective_weekly_digest');
    return {
      isActive: activeLibrariesCount >= COLLECTIVE_MIN_ACTIVE_LIBRARIES,
      activeLibrariesCount,
      minActiveLibraries: COLLECTIVE_MIN_ACTIVE_LIBRARIES,
      activeLibraryMinBooks: COLLECTIVE_ACTIVE_LIBRARY_MIN_BOOKS,
      pendingCount: counts.pending,
      autoAppliedCount: counts.autoApplied,
      approvedCount: counts.approved,
      rejectedCount: counts.rejected,
      lastRunAt: lastSweep?.last_run_at ?? null,
      lastDigestAt: lastDigest?.last_run_at ?? null
    };
  }

  listProposals(filter?: { status?: CollectiveProposalStatus | 'all'; limit?: number }): CollectiveProposalView[] {
    const rows = this.collectiveRepo.listProposals(filter);
    return rows.map((row) => this.mapProposalRowToView(row));
  }

  private resolveTargetTitle(targetType: 'book' | 'series', targetId: string): string {
    if (targetType === 'book') {
      return this.catalogRepo.findBookById(targetId)?.title ?? targetId;
    }
    return this.catalogRepo.findSeriesById(targetId)?.canonical_name ?? targetId;
  }

  private mapProposalRowToView(row: CollectiveProposalRow): CollectiveProposalView {
    return {
      id: row.id,
      targetType: row.target_type,
      targetId: row.target_id,
      targetTitle: this.resolveTargetTitle(row.target_type, row.target_id),
      fieldKey: row.field_key,
      proposedValue: safeJsonParse(row.proposed_value_json),
      currentValue: safeJsonParse(row.current_value_json),
      votesFor: row.votes_for,
      votesAgainstExplicit: row.votes_against_explicit,
      votesAgainstImplicit: row.votes_against_implicit,
      activeLibrariesCount: row.active_libraries_count,
      ratio: row.ratio,
      wilsonLowerBound: row.wilson_lower_bound,
      mode: row.mode,
      status: row.status,
      rejectedVotesFor: row.rejected_votes_for,
      digestedAt: row.digested_at,
      decidedAt: row.decided_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private getCurrentBookFieldValue(book: BookRow, fieldKey: CollectiveFieldKey): unknown {
    switch (fieldKey) {
      case 'integral':
        return {
          isIntegral: book.is_integral === 1,
          includedVolumes: parseIncludedVolumeNumbers(parseJsonArray(book.included_volumes_json))
        };
      case 'volumeNumber':
        return book.volume_number;
      case 'isHorsSerie':
        return book.is_hors_serie === 1;
      case 'mainCategory':
        return book.main_category;
      case 'title':
        return book.title;
      case 'authors':
        return parseJsonArray(book.authors_json);
      case 'publisher':
        return book.publisher;
      case 'publishYear':
        return book.publish_year;
      case 'pageCount':
        return book.page_count;
      case 'seriesAssignment':
        return {
          oneShotForced: book.series_id === null,
          seriesId: book.series_id
        };
      case 'hideFromSeries':
        return { seriesId: book.series_id };
      default:
        return null;
    }
  }

  private buildBookPatchFromProposalValue(
    fieldKey: CollectiveFieldKey,
    value: unknown
  ): LockedBookFieldPatch | null {
    switch (fieldKey) {
      case 'integral': {
        const obj = value as { isIntegral?: boolean; includedVolumes?: string[] } | null;
        if (!obj || typeof obj.isIntegral !== 'boolean') return null;
        return {
          isIntegral: obj.isIntegral,
          includedVolumes: obj.isIntegral ? parseIncludedVolumeNumbers(obj.includedVolumes ?? []) : []
        };
      }
      case 'volumeNumber': {
        if (value !== null && typeof value !== 'number') return null;
        return {
          volumeNumber: value,
          volumeLabel: value !== null ? String(value) : null,
          sortOrder: value
        };
      }
      case 'isHorsSerie':
        return typeof value === 'boolean' ? { isHorsSerie: value } : null;
      case 'mainCategory':
        return typeof value === 'string' ? { mainCategory: value as BookMainCategory } : null;
      case 'title':
        return typeof value === 'string' && value.trim() ? { title: value.trim() } : null;
      case 'authors':
        return Array.isArray(value)
          ? { authors: value.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())) }
          : null;
      case 'publisher':
        return value === null || typeof value === 'string' ? { publisher: value } : null;
      case 'publishYear':
        return value === null || typeof value === 'string' ? { publishYear: value } : null;
      case 'pageCount':
        return value === null || typeof value === 'number' ? { pageCount: value } : null;
      case 'seriesAssignment': {
        const obj = value as { oneShotForced?: boolean; seriesId?: string | null } | null;
        if (!obj) return null;
        return { seriesId: obj.oneShotForced ? null : (obj.seriesId ?? null) };
      }
      case 'hideFromSeries':
        return { seriesId: null };
      default:
        return null;
    }
  }

  private extractBookVotesByField(book: BookRow, rows: PublicOverrideRow[]): Map<CollectiveFieldKey, FieldVoteEntry[]> {
    const byField = new Map<CollectiveFieldKey, FieldVoteEntry[]>();
    const addVote = (field: CollectiveFieldKey, libraryId: string, value: unknown) => {
      const serialized = stableSerializeCollectiveValue(value);
      const arr = byField.get(field) ?? [];
      arr.push({ libraryId, serialized, value });
      byField.set(field, arr);
    };

    const seenLibs = new Set<string>();
    for (const row of rows) {
      if (seenLibs.has(row.library_id)) continue;
      seenLibs.add(row.library_id);
      const ov = parseOverrides(row.overrides_json);

      // 1. Intégrale + tomes inclus (auto-éligible)
      if (ov.isIntegral !== undefined || ov.includedVolumes !== undefined) {
        const isInt = ov.isIntegral !== undefined ? Boolean(ov.isIntegral) : book.is_integral === 1;
        const vols = isInt
          ? parseIncludedVolumeNumbers(ov.includedVolumes ?? parseJsonArray(book.included_volumes_json))
          : [];
        addVote('integral', row.library_id, { isIntegral: isInt, includedVolumes: vols });
      }

      // 2. Numéro de tome (auto-éligible)
      if (ov.volumeNumber !== undefined) {
        addVote('volumeNumber', row.library_id, ov.volumeNumber);
      }

      // 3. Statut Hors-série (auto-éligible ; un tome numéroté explicite sans HS vote `false`)
      if (ov.isHorsSerie !== undefined) {
        addVote('isHorsSerie', row.library_id, Boolean(ov.isHorsSerie));
      } else if (typeof ov.volumeNumber === 'number' && ov.volumeNumber > 0) {
        addVote('isHorsSerie', row.library_id, false);
      }

      // 4. Genre principal (auto-éligible)
      if (ov.mainCategory !== undefined) {
        addVote('mainCategory', row.library_id, ov.mainCategory);
      }

      // 5. Champs éditoriaux (digeste Admin uniquement)
      if (ov.title !== undefined && ov.title.trim()) {
        addVote('title', row.library_id, ov.title.trim());
      }
      if (ov.authors !== undefined && ov.authors.length > 0) {
        addVote('authors', row.library_id, ov.authors);
      }
      if (ov.publisher !== undefined) {
        addVote('publisher', row.library_id, ov.publisher);
      }
      if (ov.publishYear !== undefined) {
        addVote('publishYear', row.library_id, ov.publishYear);
      }
      if (ov.pageCount !== undefined) {
        addVote('pageCount', row.library_id, ov.pageCount);
      }

      // 6. Rattachement série / One-shot (digeste Admin uniquement)
      if (ov.oneShotForced === true) {
        addVote('seriesAssignment', row.library_id, { oneShotForced: true, seriesId: null });
      } else if (ov.seriesId !== undefined) {
        addVote('seriesAssignment', row.library_id, { oneShotForced: false, seriesId: ov.seriesId });
      }

      // 7. Retrait d'un faux tome de la série (`hiddenSeriesIds` -> digeste Admin uniquement si contre-signal faible)
      if (book.series_id && Array.isArray(ov.hiddenSeriesIds) && ov.hiddenSeriesIds.includes(book.series_id)) {
        addVote('hideFromSeries', row.library_id, { seriesId: book.series_id });
      }
    }

    return byField;
  }

  /**
   * Exécute une passe d'évaluation collective (CRON nocturne ou simulation Admin).
   * - Sous 10 foyers actifs (et sans `ignoreActivationGate`) : reste strictement en sommeil (`skipped: true`).
   * - En mode `dryRun: true` : aucune écriture en base, retourne uniquement l'aperçu des propositions détectées.
   */
  runEvaluationPass(options?: {
    dryRun?: boolean;
    ignoreActivationGate?: boolean;
    nowDate?: Date;
  }): CollectiveSweepReport {
    const dryRun = Boolean(options?.dryRun);
    const ignoreActivationGate = Boolean(options?.ignoreActivationGate);
    const nowDate = options?.nowDate ?? new Date();
    const nowIso = nowDate.toISOString();

    const activeLibrariesCount = this.collectiveRepo.countActiveLibraries(COLLECTIVE_ACTIVE_LIBRARY_MIN_BOOKS);

    if (!ignoreActivationGate && activeLibrariesCount < COLLECTIVE_MIN_ACTIVE_LIBRARIES) {
      return {
        skipped: true,
        reason: 'below_active_libraries_threshold',
        dryRun,
        ignoreActivationGate,
        activeLibrariesCount,
        minActiveLibraries: COLLECTIVE_MIN_ACTIVE_LIBRARIES,
        booksScanned: 0,
        autoAppliedCount: 0,
        pendingUpsertedCount: 0,
        skippedLockedByAdminCount: 0,
        skippedRejectedCooldownCount: 0,
        proposals: []
      };
    }

    const overrideRows = this.collectiveRepo.listPublicCatalogOverrideRows();
    const rowsByBookId = new Map<string, PublicOverrideRow[]>();
    for (const row of overrideRows) {
      const list = rowsByBookId.get(row.book_id) ?? [];
      list.push(row);
      rowsByBookId.set(row.book_id, list);
    }

    // Préchargement des détenteurs actifs pour les livres ayant au moins un `hiddenSeriesIds`
    const bookIdsWithHidden: string[] = [];
    for (const [bookId, rows] of rowsByBookId) {
      if (rows.some((r) => r.overrides_json.includes('hiddenSeriesIds'))) {
        bookIdsWithHidden.push(bookId);
      }
    }
    const holdersByBookId = new Map<string, Array<{ library_id: string; overrides_json: string }>>();
    for (const h of this.collectiveRepo.listActiveHoldersByBookIds(bookIdsWithHidden)) {
      const list = holdersByBookId.get(h.book_id) ?? [];
      list.push(h);
      holdersByBookId.set(h.book_id, list);
    }

    let autoAppliedCount = 0;
    let pendingUpsertedCount = 0;
    let skippedLockedByAdminCount = 0;
    let skippedRejectedCooldownCount = 0;
    const collectedViews: CollectiveProposalView[] = [];

    const runCore = () => {
      // 1. Évaluation des surcharges `library_books` par livre
      for (const [bookId, rows] of rowsByBookId) {
        const book = this.catalogRepo.findBookById(bookId);
        if (!book || book.private_library_id) continue;

        const adminLocked = new Set(parseJsonArray(book.locked_fields_json));
        const votesByField = this.extractBookVotesByField(book, rows);

        for (const [fieldKey, entries] of votesByField) {
          const lockedKeys = getLockedFieldsForCollectiveKey(fieldKey);
          if (lockedKeys.some((k) => adminLocked.has(k))) {
            skippedLockedByAdminCount++;
            continue;
          }

          // Regroupement par valeur canonique sérialisée
          const buckets = new Map<string, { value: unknown; count: number; libraries: Set<string> }>();
          for (const e of entries) {
            const b = buckets.get(e.serialized) ?? { value: e.value, count: 0, libraries: new Set<string>() };
            if (!b.libraries.has(e.libraryId)) {
              b.libraries.add(e.libraryId);
              b.count++;
            }
            buckets.set(e.serialized, b);
          }

          const sortedBuckets = Array.from(buckets.entries()).sort((a, b) => b[1].count - a[1].count);
          const top = sortedBuckets[0];
          if (!top) continue;

          const [topSerialized, topBucket] = top;
          const currentValue = this.getCurrentBookFieldValue(book, fieldKey);
          const currentSerialized = stableSerializeCollectiveValue(currentValue);

          // Pour `hideFromSeries`, on cherche à détacher `series_id` tant que `book.series_id` correspond encore
          if (fieldKey !== 'hideFromSeries' && topSerialized === currentSerialized) {
            continue;
          }

          const votesFor = topBucket.count;
          const votesAgainstExplicit = Math.max(0, entries.length - votesFor);

          // Contre-signal implicite pour `hideFromSeries` : foyers qui possèdent/souhaitent ce tome dans cette série sans le masquer
          let votesAgainstImplicit = 0;
          if (fieldKey === 'hideFromSeries' && book.series_id) {
            const holders = holdersByBookId.get(bookId) ?? [];
            const activeSupporters = new Set<string>();
            for (const h of holders) {
              if (topBucket.libraries.has(h.library_id)) continue;
              const hov = parseOverrides(h.overrides_json);
              if (hov.oneShotForced) continue;
              if (hov.seriesId && hov.seriesId !== book.series_id) continue;
              if (Array.isArray(hov.hiddenSeriesIds) && hov.hiddenSeriesIds.includes(book.series_id)) continue;
              activeSupporters.add(h.library_id);
            }
            votesAgainstImplicit = activeSupporters.size;
          }

          const evalRes = evaluateCollectiveConsensus({
            fieldKey,
            votesFor,
            votesAgainstExplicit,
            votesAgainstImplicit,
            activeLibrariesCount,
            ignoreActivationGate
          });

          if (evalRes.decision === 'ignore') continue;

          const valueHash = hashCanonical(topSerialized);
          const existing = this.collectiveRepo.findProposalByKey('book', bookId, fieldKey, valueHash);

          // Mémoire des rejets Admin : pas de relance tant que les votes n'ont pas triplé
          if (existing?.status === 'admin_rejected') {
            if (!shouldReopenRejectedProposal(votesFor, existing.rejected_votes_for)) {
              skippedRejectedCooldownCount++;
              continue;
            }
          }

          const proposalId = existing?.id ?? `cprop_${crypto.randomBytes(6).toString('hex')}`;
          const targetStatus: CollectiveProposalStatus =
            evalRes.decision === 'auto_apply' ? 'auto_applied' : 'pending';

          if (!dryRun) {
            if (evalRes.decision === 'auto_apply') {
              const patch = this.buildBookPatchFromProposalValue(fieldKey, topBucket.value);
              if (!patch) continue;
              const applied = this.catalogRepo.applyLockedBookFields(bookId, 'collective', patch, nowIso);
              if (!applied.updated) {
                skippedLockedByAdminCount++;
                continue;
              }
              autoAppliedCount++;
            } else {
              pendingUpsertedCount++;
            }

            const saved = this.collectiveRepo.upsertProposal({
              id: proposalId,
              targetType: 'book',
              targetId: bookId,
              fieldKey,
              proposedValueJson: topSerialized,
              proposedValueHash: valueHash,
              currentValueJson: currentSerialized,
              votesFor,
              votesAgainstExplicit,
              votesAgainstImplicit,
              activeLibrariesCount,
              ratio: evalRes.ratio,
              wilsonLowerBound: evalRes.wilsonLowerBound,
              mode: evalRes.mode,
              status: targetStatus,
              resetDigestedAt: existing?.status === 'admin_rejected',
              now: nowIso
            });
            collectedViews.push(this.mapProposalRowToView(saved));
          } else {
            if (evalRes.decision === 'auto_apply') autoAppliedCount++;
            else pendingUpsertedCount++;
            collectedViews.push({
              id: proposalId,
              targetType: 'book',
              targetId: bookId,
              targetTitle: book.title,
              fieldKey,
              proposedValue: topBucket.value,
              currentValue,
              votesFor,
              votesAgainstExplicit,
              votesAgainstImplicit,
              activeLibrariesCount,
              ratio: evalRes.ratio,
              wilsonLowerBound: evalRes.wilsonLowerBound,
              mode: evalRes.mode,
              status: targetStatus,
              rejectedVotesFor: existing?.rejected_votes_for ?? null,
              digestedAt: existing?.digested_at ?? null,
              decidedAt: existing?.decided_at ?? null,
              createdAt: existing?.created_at ?? nowIso,
              updatedAt: nowIso
            });
          }
        }
      }

      // 2. Évaluation des signaux structurels (`collective_signals` : fusions livres / séries -> Digeste Admin uniquement)
      const signals = this.collectiveRepo.listAllSignals();
      const signalsByGroup = new Map<
        string,
        { targetType: 'book' | 'series'; targetId: string; actionType: 'merge_books' | 'merge_series'; rows: typeof signals }
      >();
      for (const sig of signals) {
        const key = `${sig.target_type}:${sig.target_id}:${sig.action_type}`;
        const grp = signalsByGroup.get(key) ?? {
          targetType: sig.target_type,
          targetId: sig.target_id,
          actionType: sig.action_type,
          rows: []
        };
        grp.rows.push(sig);
        signalsByGroup.set(key, grp);
      }

      for (const grp of signalsByGroup.values()) {
        const buckets = new Map<string, { count: number; value: unknown }>();
        for (const r of grp.rows) {
          const val = safeJsonParse(r.payload_json);
          const ser = stableSerializeCollectiveValue(val);
          const b = buckets.get(ser) ?? { count: 0, value: val };
          b.count++;
          buckets.set(ser, b);
        }
        const sorted = Array.from(buckets.entries()).sort((a, b) => b[1].count - a[1].count);
        const top = sorted[0];
        if (!top) continue;

        const [topSer, topBucket] = top;
        const votesFor = topBucket.count;
        const votesAgainstExplicit = Math.max(0, grp.rows.length - votesFor);

        const evalRes = evaluateCollectiveConsensus({
          fieldKey: grp.actionType,
          votesFor,
          votesAgainstExplicit,
          activeLibrariesCount,
          ignoreActivationGate
        });
        if (evalRes.decision === 'ignore') continue;

        const valueHash = hashCanonical(topSer);
        const existing = this.collectiveRepo.findProposalByKey(
          grp.targetType,
          grp.targetId,
          grp.actionType,
          valueHash
        );
        if (existing?.status === 'admin_rejected' && !shouldReopenRejectedProposal(votesFor, existing.rejected_votes_for)) {
          skippedRejectedCooldownCount++;
          continue;
        }

        const proposalId = existing?.id ?? `cprop_${crypto.randomBytes(6).toString('hex')}`;
        pendingUpsertedCount++;

        if (!dryRun) {
          const saved = this.collectiveRepo.upsertProposal({
            id: proposalId,
            targetType: grp.targetType,
            targetId: grp.targetId,
            fieldKey: grp.actionType,
            proposedValueJson: topSer,
            proposedValueHash: valueHash,
            currentValueJson: null,
            votesFor,
            votesAgainstExplicit,
            votesAgainstImplicit: 0,
            activeLibrariesCount,
            ratio: evalRes.ratio,
            wilsonLowerBound: evalRes.wilsonLowerBound,
            mode: 'admin_review',
            status: 'pending',
            resetDigestedAt: existing?.status === 'admin_rejected',
            now: nowIso
          });
          collectedViews.push(this.mapProposalRowToView(saved));
        } else {
          collectedViews.push({
            id: proposalId,
            targetType: grp.targetType,
            targetId: grp.targetId,
            targetTitle: this.resolveTargetTitle(grp.targetType, grp.targetId),
            fieldKey: grp.actionType,
            proposedValue: topBucket.value,
            currentValue: null,
            votesFor,
            votesAgainstExplicit,
            votesAgainstImplicit: 0,
            activeLibrariesCount,
            ratio: evalRes.ratio,
            wilsonLowerBound: evalRes.wilsonLowerBound,
            mode: 'admin_review',
            status: 'pending',
            rejectedVotesFor: existing?.rejected_votes_for ?? null,
            digestedAt: existing?.digested_at ?? null,
            decidedAt: existing?.decided_at ?? null,
            createdAt: existing?.created_at ?? nowIso,
            updatedAt: nowIso
          });
        }
      }
    };

    if (dryRun) {
      runCore();
    } else {
      this.db.transaction(() => {
        runCore();
      });
    }

    if (!dryRun && !ignoreActivationGate) {
      const runKey = nowIso.slice(0, 10);
      this.jobRepo.upsertCronRun({
        job_name: 'collective_sweep',
        last_run_key: runKey,
        last_run_at: nowIso,
        status: 'ok',
        summary_json: JSON.stringify({
          activeLibrariesCount,
          booksScanned: rowsByBookId.size,
          autoAppliedCount,
          pendingUpsertedCount,
          skippedLockedByAdminCount,
          skippedRejectedCooldownCount
        })
      });
      this.logRepo.safeAppend({
        traceId: `coll_${runKey}`,
        channel: 'cron',
        stage: 'collective_sweep',
        step: 'complete',
        status: 'ok',
        summary: `Intelligence collective : ${activeLibrariesCount} foyers actifs, ${autoAppliedCount} auto-appliquée(s), ${pendingUpsertedCount} en attente Admin.`,
        payload: {
          activeLibrariesCount,
          booksScanned: rowsByBookId.size,
          autoAppliedCount,
          pendingUpsertedCount
        },
        now: nowIso
      });
    }

    return {
      skipped: false,
      dryRun,
      ignoreActivationGate,
      activeLibrariesCount,
      minActiveLibraries: COLLECTIVE_MIN_ACTIVE_LIBRARIES,
      booksScanned: rowsByBookId.size,
      autoAppliedCount,
      pendingUpsertedCount,
      skippedLockedByAdminCount,
      skippedRejectedCooldownCount,
      proposals: collectedViews
    };
  }

  /**
   * Valide une proposition collective et l'applique immédiatement en Couche 2 Admin (`locked_fields_json`).
   */
  approveProposal(proposalId: string, adminUserId: string): CollectiveProposalView {
    const row = this.collectiveRepo.findProposalById(proposalId);
    if (!row) {
      throw new AppError(404, 'COLLECTIVE_PROPOSAL_NOT_FOUND', 'Proposition collective introuvable.');
    }

    const now = new Date().toISOString();
    const proposedValue = safeJsonParse(row.proposed_value_json);

    this.db.transaction(() => {
      if (row.target_type === 'book') {
        const fieldKey = row.field_key as CollectiveFieldKey;
        if (fieldKey === 'merge_books') {
          const obj = proposedValue as { keepBookId?: string; dropBookId?: string } | null;
          if (obj?.keepBookId && obj?.dropBookId) {
            this.catalogRepo.mergeCatalogBooksAdmin(obj.keepBookId, obj.dropBookId, now);
          }
        } else {
          const patch = this.buildBookPatchFromProposalValue(fieldKey, proposedValue);
          if (patch) {
            this.catalogRepo.applyLockedBookFields(row.target_id, 'admin', patch, now);
          }
        }
      } else if (row.target_type === 'series' && row.field_key === 'merge_series') {
        const obj = proposedValue as { sourceSeriesId?: string; targetSeriesId?: string } | null;
        if (obj?.targetSeriesId && obj?.sourceSeriesId) {
          this.catalogRepo.mergeCatalogSeriesAdmin(obj.targetSeriesId, obj.sourceSeriesId, now);
        }
      }

      this.collectiveRepo.updateProposalDecision(row.id, {
        status: 'admin_approved',
        decidedByUserId: adminUserId,
        rejectedVotesFor: null,
        now
      });
    });

    const updated = this.collectiveRepo.findProposalById(row.id)!;
    return this.mapProposalRowToView(updated);
  }

  /**
   * Rejette une proposition collective et mémorise `rejected_votes_for` pour éviter tout spam futur
   * (la proposition ne reviendra que si les votes POUR triplent ultérieurement).
   */
  rejectProposal(proposalId: string, adminUserId: string): CollectiveProposalView {
    const row = this.collectiveRepo.findProposalById(proposalId);
    if (!row) {
      throw new AppError(404, 'COLLECTIVE_PROPOSAL_NOT_FOUND', 'Proposition collective introuvable.');
    }

    const now = new Date().toISOString();
    this.collectiveRepo.updateProposalDecision(row.id, {
      status: 'admin_rejected',
      decidedByUserId: adminUserId,
      rejectedVotesFor: row.votes_for,
      now
    });

    const updated = this.collectiveRepo.findProposalById(row.id)!;
    return this.mapProposalRowToView(updated);
  }

  /**
   * Digeste hebdomadaire Admin par e-mail (Resend) :
   * - Strictement en sommeil sous 10 foyers actifs (sauf `force: true`)
   * - Jamais envoyé en environnement `dev` (sauf `force: true`)
   * - Zéro e-mail si 0 proposition `pending` non digérée
   */
  async runWeeklyAdminDigest(
    nowDate = new Date(),
    options?: { force?: boolean }
  ): Promise<{ skipped: boolean; reason?: string; proposalsCount: number; emailsSent: number }> {
    const force = Boolean(options?.force);
    if (!force && this.config?.appEnv === 'dev') {
      return { skipped: true, reason: 'dev_env', proposalsCount: 0, emailsSent: 0 };
    }

    const activeLibrariesCount = this.collectiveRepo.countActiveLibraries(COLLECTIVE_ACTIVE_LIBRARY_MIN_BOOKS);
    if (!force && activeLibrariesCount < COLLECTIVE_MIN_ACTIVE_LIBRARIES) {
      return { skipped: true, reason: 'below_active_libraries_threshold', proposalsCount: 0, emailsSent: 0 };
    }

    const weekKey = getIsoWeekKey(nowDate);
    if (!force) {
      // Envoi calendaire le dimanche (0), idempotent par semaine ISO
      if (nowDate.getDay() !== 0) {
        return { skipped: true, reason: 'not_digest_day', proposalsCount: 0, emailsSent: 0 };
      }
      const prevRun = this.jobRepo.getCronRun('collective_weekly_digest');
      if (prevRun && prevRun.last_run_key === weekKey && prevRun.status === 'ok') {
        return { skipped: true, reason: 'already_sent_this_week', proposalsCount: 0, emailsSent: 0 };
      }
    }

    const pending = this.collectiveRepo.listUndigestedPendingProposals(30);
    const nowIso = nowDate.toISOString();
    if (pending.length === 0) {
      this.jobRepo.upsertCronRun({
        job_name: 'collective_weekly_digest',
        last_run_key: weekKey,
        last_run_at: nowIso,
        status: 'ok',
        summary_json: JSON.stringify({ proposalsCount: 0, emailsSent: 0 })
      });
      return { skipped: false, proposalsCount: 0, emailsSent: 0 };
    }

    const admins = this.userRepo.listAdminUsers().filter((a) => !a.banned_at && Boolean(a.email));
    if (!this.mailSender || admins.length === 0) {
      return { skipped: true, reason: 'no_mailer_or_admin', proposalsCount: pending.length, emailsSent: 0 };
    }

    const views = pending.map((p) => this.mapProposalRowToView(p));
    const baseUrl = (this.config?.publicBaseUrl || 'https://mabibliocloud.fr').replace(/\/+$/, '');
    const adminUrl = `${baseUrl}/admin?tab=collectif`;

    const subject = `[Ma Biblio] Digeste collectif hebdomadaire — ${views.length} proposition(s) à valider`;
    const textLines = [
      `Bonjour,`,
      '',
      `${views.length} proposition(s) d'amélioration du Catalogue Central issue(s) de l'intelligence collective (${activeLibrariesCount} foyers actifs) attendent votre validation :`,
      '',
      ...views.map((v) => {
        const label = FIELD_LABELS_FR[v.fieldKey] ?? v.fieldKey;
        const wilsonPct = Math.round(v.wilsonLowerBound * 100);
        return `- ${v.targetTitle} [${label}] : ${v.votesFor} POUR / ${v.votesAgainstExplicit} CONTRE (Wilson ${wilsonPct} %) -> ${JSON.stringify(v.proposedValue)}`;
      }),
      '',
      `Valider ou rejeter en 1 clic : ${adminUrl}`
    ];

    const htmlRows = views
      .map((v) => {
        const label = FIELD_LABELS_FR[v.fieldKey] ?? v.fieldKey;
        const wilsonPct = Math.round(v.wilsonLowerBound * 100);
        return `<tr>
          <td style="padding:8px;border-bottom:1px solid #e5e7eb;"><strong>${escapeHtml(v.targetTitle)}</strong><br/><span style="color:#6b7280;font-size:12px;">${escapeHtml(label)}</span></td>
          <td style="padding:8px;border-bottom:1px solid #e5e7eb;font-size:13px;"><code>${escapeHtml(JSON.stringify(v.proposedValue))}</code></td>
          <td style="padding:8px;border-bottom:1px solid #e5e7eb;font-size:13px;">${v.votesFor} POUR / ${v.votesAgainstExplicit} CONTRE${v.votesAgainstImplicit > 0 ? ` / ${v.votesAgainstImplicit} possédés` : ''}<br/><span style="color:#6b7280;">Wilson ${wilsonPct} %</span></td>
        </tr>`;
      })
      .join('');

    const html = `
      <div style="font-family:system-ui,-apple-system,sans-serif;max-width:680px;margin:0 auto;color:#111827;">
        <h2 style="margin-bottom:8px;">Digeste hebdomadaire — Intelligence Collective</h2>
        <p style="color:#4b5563;">${views.length} proposition(s) en attente d'arbitrage (${activeLibrariesCount} foyers actifs).</p>
        <table style="width:100%;border-collapse:collapse;margin:16px 0;">
          <thead>
            <tr style="background:#f9fafb;text-align:left;">
              <th style="padding:8px;border-bottom:1px solid #d1d5db;">Ouvrage &amp; Champ</th>
              <th style="padding:8px;border-bottom:1px solid #d1d5db;">Valeur proposée</th>
              <th style="padding:8px;border-bottom:1px solid #d1d5db;">Consensus</th>
            </tr>
          </thead>
          <tbody>${htmlRows}</tbody>
        </table>
        <p><a href="${escapeHtml(adminUrl)}" style="display:inline-block;padding:10px 16px;background:#2563eb;color:#fff;text-decoration:none;border-radius:8px;">Ouvrir l'onglet Collectif (/admin)</a></p>
      </div>
    `;

    let emailsSent = 0;
    for (const admin of admins) {
      const sent = await this.mailSender.sendEmail({
        to: admin.email,
        subject,
        text: textLines.join('\n'),
        html
      });
      if (sent.sent) emailsSent++;
    }

    if (emailsSent > 0) {
      this.collectiveRepo.markProposalsDigested(
        pending.map((p) => p.id),
        nowIso
      );
    }

    this.jobRepo.upsertCronRun({
      job_name: 'collective_weekly_digest',
      last_run_key: weekKey,
      last_run_at: nowIso,
      status: 'ok',
      summary_json: JSON.stringify({ proposalsCount: pending.length, emailsSent })
    });

    return { skipped: false, proposalsCount: pending.length, emailsSent };
  }
}

// src/server/workers/background-worker.ts
// Worker continu de dépilement `background_jobs` (reprise au démarrage + bus d'événements temps réel pour SSE).

import { EventEmitter } from 'node:events';
import type { BackgroundJobType, BackgroundJobView, JobCancelMode } from '../../shared/types/domain.types';
import { runWithRequestPriority, type RequestPriority } from '../connectors/request-priority';
import type { BackgroundJobRow, JobRepository } from '../repositories/job.repo';
import type { LogRepository } from '../repositories/log.repo';

export interface JobHandlerContext {
  job: BackgroundJobRow;
  payload: Record<string, unknown>;
  reportProgress: (done: number, total: number, partialResult?: unknown) => void;
  /** Retourne true si le job a été supprimé, purgé ou annulé en mode 'discard'. */
  isCancelled: () => boolean;
  /** Retourne le mode d'annulation demandé par l'utilisateur ('discard' | 'keep_processed'), ou null. */
  getCancelMode?: () => JobCancelMode | null;
}

export type JobHandler = (ctx: JobHandlerContext) => Promise<{ result: unknown; total?: number; done?: number }>;

function sanitizeCollectionImportResultForView(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw;
  const obj = raw as Record<string, unknown>;
  if (!('items' in obj) && !('stagedEntries' in obj)) return raw;
  const { items: _omitItems, stagedEntries: _omitStaged, ...summary } = obj;
  return summary;
}

export function mapJobRowToView(row: BackgroundJobRow): BackgroundJobView {
  let result: unknown = null;
  if (row.result_json) {
    try {
      const parsed = JSON.parse(row.result_json);
      // Allège le flux SSE / GET /api/jobs sur les gros imports (ex. 1 080 lignes) :
      // la trace détaillée `items` et le buffer de staging `stagedEntries` ne transitent pas par SSE.
      if (row.type === 'collection_import') {
        result = sanitizeCollectionImportResultForView(parsed);
      } else {
        result = parsed;
      }
    } catch {
      result = null;
    }
  }
  let targetSeriesId: string | null = null;
  if (
    row.payload_json &&
    (row.type === 'series_expand' ||
      row.type === 'series_enrich_volumes' ||
      row.type === 'series_apply_edition_covers')
  ) {
    try {
      const payload = JSON.parse(row.payload_json) as { seriesId?: unknown };
      if (typeof payload?.seriesId === 'string' && payload.seriesId.trim()) {
        targetSeriesId = payload.seriesId.trim();
      }
    } catch {
      targetSeriesId = null;
    }
  }
  return {
    id: row.id,
    type: row.type,
    status: row.status,
    progressDone: row.progress_done,
    progressTotal: row.progress_total,
    targetSeriesId,
    errorMessage: row.error_message,
    result,
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export interface JobUpdatedEvent {
  userId: string | null;
  libraryId: string | null;
  job: BackgroundJobView;
}

export const INTERACTIVE_LANE_TYPES: BackgroundJobType[] = [
  'photo_ocr',
  'photo_retry_item',
  'photo_commit',
  'voice_ai',
  'voice_commit',
  'series_batch_commit'
];

export const IMPORT_LANE_TYPES: BackgroundJobType[] = [
  'collection_import',
  'collection_import_ai_rescue'
];

export const CATALOG_LANE_TYPES: BackgroundJobType[] = [
  'series_expand',
  'series_enrich_volumes',
  'series_apply_edition_covers',
  'book_enrich'
];

export const RELEASES_LANE_TYPES: BackgroundJobType[] = [
  'releases_check'
];

export interface WorkerLaneConfig {
  name: 'interactive' | 'import' | 'catalog' | 'releases';
  types: BackgroundJobType[];
  maxConcurrency: number;
  /** Si true, au plus 1 job actif à la fois par `user_id` sur cette voie (évite qu'un seul utilisateur monopolise tous les slots). */
  maxOnePerUser: boolean;
}

export const WORKER_LANES: readonly WorkerLaneConfig[] = [
  {
    name: 'interactive',
    types: INTERACTIVE_LANE_TYPES,
    maxConcurrency: 3,
    maxOnePerUser: false
  },
  {
    name: 'import',
    types: IMPORT_LANE_TYPES,
    maxConcurrency: 2,
    maxOnePerUser: true
  },
  {
    name: 'catalog',
    types: CATALOG_LANE_TYPES,
    maxConcurrency: 1,
    maxOnePerUser: false
  },
  {
    name: 'releases',
    types: RELEASES_LANE_TYPES,
    maxConcurrency: 2,
    maxOnePerUser: true
  }
] as const;

interface LaneRuntimeState {
  runningCount: number;
  activeUserIds: Map<string, number>;
  userServeSeq: Map<string, number>;
  serveSeqCounter: number;
}

export class BackgroundWorker {
  private readonly jobRepo: JobRepository;
  private readonly logRepo: LogRepository;
  private readonly handlers = new Map<BackgroundJobType, JobHandler>();
  private readonly afterCompleteListeners = new Map<
    BackgroundJobType,
    Array<(job: BackgroundJobRow) => Promise<void> | void>
  >();
  private readonly emitter = new EventEmitter();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly laneStates = new Map<string, LaneRuntimeState>();
  private readonly pollIntervalMs: number;
  private cancelGeneration = 0;
  private readonly jobCancelRequests = new Map<string, JobCancelMode>();

  constructor(deps: { jobRepo: JobRepository; logRepo: LogRepository; pollIntervalMs?: number }) {
    this.jobRepo = deps.jobRepo;
    this.logRepo = deps.logRepo;
    this.pollIntervalMs = deps.pollIntervalMs ?? 2000;
    this.emitter.setMaxListeners(200);
  }

  private getLaneState(laneName: string): LaneRuntimeState {
    let state = this.laneStates.get(laneName);
    if (!state) {
      state = {
        runningCount: 0,
        activeUserIds: new Map(),
        userServeSeq: new Map(),
        serveSeqCounter: 0
      };
      this.laneStates.set(laneName, state);
    }
    return state;
  }

  /**
   * Signale à tous les jobs en cours d'exécution de s'arrêter coopérativement (ex. lors d'une purge Admin).
   */
  cancelActiveJobs(): void {
    this.cancelGeneration++;
    this.jobCancelRequests.clear();
  }

  /**
   * Demande l'arrêt coopératif d'un job précis :
   * - `discard` : n'enregistre rien et passe le job en `cancelled` ;
   * - `keep_processed` : arrête le traitement et finalise uniquement les éléments déjà traités.
   * Si le job est encore `pending`, l'annulation est immédiate.
   */
  requestCancelJob(jobId: string, mode: JobCancelMode): BackgroundJobRow | null {
    const existing = this.jobRepo.findJobById(jobId);
    if (!existing) return null;
    if (existing.status === 'done' || existing.status === 'error' || existing.status === 'cancelled') {
      return existing;
    }

    if (existing.status === 'pending') {
      const now = new Date().toISOString();
      const cancelled = this.jobRepo.cancelJob(
        existing.id,
        { cancelled: true, cancelMode: mode, stoppedEarly: false },
        existing.progress_done,
        existing.progress_total,
        now
      );
      this.emitRow(cancelled);
      return cancelled;
    }

    this.jobCancelRequests.set(jobId, mode);
    return existing;
  }

  registerHandler(type: BackgroundJobType, handler: JobHandler): void {
    this.handlers.set(type, handler);
  }

  registerAfterComplete(type: BackgroundJobType, listener: (job: BackgroundJobRow) => Promise<void> | void): void {
    const list = this.afterCompleteListeners.get(type) ?? [];
    list.push(listener);
    this.afterCompleteListeners.set(type, list);
  }

  subscribe(listener: (event: JobUpdatedEvent) => void): () => void {
    this.emitter.on('job:updated', listener);
    return () => {
      this.emitter.off('job:updated', listener);
    };
  }

  notifyJobRow(row: BackgroundJobRow | null): void {
    this.emitRow(row);
  }

  private emitRow(row: BackgroundJobRow | null): void {
    if (!row) return;
    this.emitter.emit('job:updated', {
      userId: row.user_id,
      libraryId: row.library_id,
      job: mapJobRowToView(row)
    } satisfies JobUpdatedEvent);
  }

  /**
   * Démarre le worker continu et remet immédiatement en `pending` tout job interrompu en `running`.
   */
  start(): void {
    const recovered = this.jobRepo.resetInterruptedRunningJobs(new Date().toISOString());
    if (recovered > 0) {
      this.logRepo.append({
        traceId: 'worker_boot',
        channel: 'worker',
        stage: 'boot',
        step: 'recover_interrupted',
        status: 'warn',
        summary: `${recovered} job(s) interrompu(s) remis en attente au démarrage.`
      });
    }

    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.drainTick();
    }, this.pollIntervalMs);
    void this.drainTick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Réveille immédiatement le dépileur lorsqu'un nouveau job est inséré.
   */
  nudge(): void {
    if (!this.timer) return;
    void this.drainTick();
  }

  private drainTick(): void {
    for (const lane of WORKER_LANES) {
      this.fillLane(lane);
    }
  }

  /**
   * Remplit les slots disponibles d'une voie en appliquant le parallélisme configuré (`maxConcurrency`),
   * le plafond par utilisateur (`maxOnePerUser`) et le tour de rôle équitable (`userServeSeq`).
   */
  private fillLane(lane: WorkerLaneConfig): void {
    const state = this.getLaneState(lane.name);
    while (state.runningCount < lane.maxConcurrency) {
      const excludeUserIds = lane.maxOnePerUser
        ? Array.from(state.activeUserIds.entries())
            .filter(([, count]) => count > 0)
            .map(([uid]) => uid)
        : undefined;

      const now = new Date().toISOString();
      const job = this.jobRepo.claimNextPendingJob(now, lane.types, {
        userServeSeq: state.userServeSeq,
        excludeUserIds
      });
      if (!job) break;

      const userKey = job.user_id ?? '__system__';
      state.serveSeqCounter++;
      state.userServeSeq.set(userKey, state.serveSeqCounter);
      if (state.userServeSeq.size > 500) {
        const oldestKey = state.userServeSeq.keys().next().value;
        if (oldestKey !== undefined) state.userServeSeq.delete(oldestKey);
      }

      state.runningCount++;
      if (job.user_id) {
        state.activeUserIds.set(job.user_id, (state.activeUserIds.get(job.user_id) ?? 0) + 1);
      }

      void this.executeClaimedJob(job).finally(() => {
        state.runningCount = Math.max(0, state.runningCount - 1);
        if (job.user_id) {
          const remaining = (state.activeUserIds.get(job.user_id) ?? 1) - 1;
          if (remaining <= 0) state.activeUserIds.delete(job.user_id);
          else state.activeUserIds.set(job.user_id, remaining);
        }
        if (this.timer) {
          this.fillLane(lane);
        }
      });
    }
  }

  /**
   * Dépile et exécute exactement un job `pending` (100 % testable de façon synchrone/déterministe).
   */
  async processNextJob(allowedTypes?: BackgroundJobType[]): Promise<boolean> {
    const matchedLane =
      allowedTypes && allowedTypes.length > 0
        ? WORKER_LANES.find((l) => allowedTypes.every((t) => l.types.includes(t)))
        : undefined;
    const state = matchedLane ? this.getLaneState(matchedLane.name) : null;

    const now = new Date().toISOString();
    const job = this.jobRepo.claimNextPendingJob(
      now,
      allowedTypes,
      state ? { userServeSeq: state.userServeSeq } : undefined
    );
    if (!job) return false;

    if (state) {
      state.serveSeqCounter++;
      state.userServeSeq.set(job.user_id ?? '__system__', state.serveSeqCounter);
    }

    await this.executeClaimedJob(job);
    return true;
  }

  private async executeClaimedJob(job: BackgroundJobRow): Promise<void> {
    this.emitRow(job);

    const handler = this.handlers.get(job.type);
    if (!handler) {
      const failed = this.jobRepo.failJob(job.id, `Aucun handler enregistré pour le type "${job.type}".`, new Date().toISOString());
      this.emitRow(failed);
      return;
    }

    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(job.payload_json);
      if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
    } catch {
      payload = {};
    }

    const startedAt = Date.now();
    const startGeneration = this.cancelGeneration;
    const getCancelMode = (): JobCancelMode | null => this.jobCancelRequests.get(job.id) ?? null;
    const isCancelled = (): boolean =>
      this.cancelGeneration !== startGeneration ||
      this.jobCancelRequests.get(job.id) === 'discard' ||
      !this.jobRepo.findJobById(job.id);
    const lanePriority: RequestPriority = INTERACTIVE_LANE_TYPES.includes(job.type) ? 'high' : 'low';
    const baseView = mapJobRowToView(job);
    let lastEmittedResult: unknown = baseView.result;
    let lastReportedDone = job.progress_done;
    try {
      const { result, total, done } = await runWithRequestPriority(lanePriority, () =>
        handler({
          job,
          payload,
          isCancelled,
          getCancelMode,
          reportProgress: (nextDone, nextTotal, partialResult) => {
            if (isCancelled()) return;
            lastReportedDone = nextDone;
            const nowProgress = new Date().toISOString();
            this.jobRepo.updateJobProgress(job.id, nextDone, nextTotal, nowProgress, partialResult);
            if (partialResult !== undefined) {
              if (job.type === 'collection_import') {
                lastEmittedResult = sanitizeCollectionImportResultForView(partialResult);
              } else {
                lastEmittedResult = partialResult;
              }
            }
            this.emitter.emit('job:updated', {
              userId: job.user_id,
              libraryId: job.library_id,
              job: {
                ...baseView,
                status: 'running',
                progressDone: nextDone,
                progressTotal: nextTotal,
                result: lastEmittedResult,
                updatedAt: nowProgress
              }
            } satisfies JobUpdatedEvent);
          }
        })
      );

      const finalCancelMode = getCancelMode();
      this.jobCancelRequests.delete(job.id);

      if (finalCancelMode === 'discard') {
        const finalTotal = total ?? Math.max(1, job.progress_total);
        const cancelled = this.jobRepo.cancelJob(
          job.id,
          result ?? { cancelled: true, cancelMode: 'discard' },
          done ?? lastReportedDone,
          finalTotal,
          new Date().toISOString()
        );
        this.emitRow(cancelled);
        this.logRepo.append({
          traceId: job.id,
          userId: job.user_id,
          channel: 'worker',
          stage: job.type,
          step: 'cancel_discard',
          status: 'ok',
          durationMs: Date.now() - startedAt,
          summary: `Job ${job.type} (${job.id}) annulé sans rien conserver.`
        });
        return;
      }

      if (isCancelled()) {
        return;
      }

      const finalTotal = total ?? Math.max(1, job.progress_total);
      const completed = this.jobRepo.completeJob(
        job.id,
        result,
        finalTotal,
        new Date().toISOString(),
        done
      );
      this.emitRow(completed);

      if (completed && finalCancelMode !== 'keep_processed') {
        const hooks = this.afterCompleteListeners.get(job.type) ?? [];
        for (const hook of hooks) {
          try {
            await hook(completed);
          } catch (hookErr) {
            console.warn(`[BackgroundWorker] afterComplete hook error for ${job.type}/${job.id}:`, hookErr);
          }
        }
      }

      this.logRepo.append({
        traceId: job.id,
        userId: job.user_id,
        channel: 'worker',
        stage: job.type,
        step: finalCancelMode === 'keep_processed' ? 'complete_partial' : 'complete',
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary:
          finalCancelMode === 'keep_processed'
            ? `Job ${job.type} (${job.id}) arrêté et éléments déjà traités conservés.`
            : `Job ${job.type} (${job.id}) terminé.`
      });
    } catch (err) {
      const errCancelMode = getCancelMode();
      this.jobCancelRequests.delete(job.id);
      if (errCancelMode === 'discard') {
        const cancelled = this.jobRepo.cancelJob(
          job.id,
          { cancelled: true, cancelMode: 'discard' },
          lastReportedDone,
          Math.max(1, job.progress_total),
          new Date().toISOString()
        );
        this.emitRow(cancelled);
        return;
      }
      if (isCancelled()) {
        return;
      }
      const message = err instanceof Error ? err.message : 'Erreur interne worker.';
      const failed = this.jobRepo.failJob(job.id, message, new Date().toISOString());
      this.emitRow(failed);

      this.logRepo.append({
        traceId: job.id,
        userId: job.user_id,
        channel: 'worker',
        stage: job.type,
        step: 'error',
        status: 'error',
        durationMs: Date.now() - startedAt,
        summary: `Échec job ${job.type} (${job.id}) : ${message}`
      });
    }
  }
}

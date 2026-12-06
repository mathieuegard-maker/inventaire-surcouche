// src/server/routes/jobs.routes.ts
// Routes Jobs Serveur : GET /api/jobs, GET /api/jobs/stream (SSE), et les 6 endpoints Photo IA 100 % serveur.

import { Hono, type MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  cancelJobSchema,
  commitPhotoJobSchema,
  commitVoiceJobSchema,
  createPhotoJobSchema,
  createVoiceAnalyzeJobSchema,
  retryPhotoItemBnfSchema,
  transcribeVoiceSchema,
  updatePhotoJobItemSchema,
  updateVoiceJobItemSchema
} from '../../shared/schemas';
import type { AppVariables } from '../middleware/auth.middleware';
import { AppError } from '../middleware/error.middleware';
import { createUserRateLimitMiddleware } from '../middleware/rate-limit.middleware';
import { PERSONAL_ACCOUNT_JOB_TYPES, type JobRepository } from '../repositories/job.repo';
import type { PhotoAiService } from '../services/photo-ai.service';
import type { SecurityMonitorService } from '../services/security-monitor.service';
import type { VoiceAiService } from '../services/voice-ai.service';
import { extractClientIp } from '../utils/ssrf-guard.util';
import { mapJobRowToView, type BackgroundWorker } from '../workers/background-worker';

const MAX_SSE_CONNECTIONS_PER_USER = 5;

export function createJobsRoutes(deps: {
  jobRepo: JobRepository;
  worker: BackgroundWorker;
  photoAiService: PhotoAiService;
  voiceAiService: VoiceAiService;
  requireAuth: MiddlewareHandler<{ Variables: AppVariables }>;
  registerSseDisconnector?: (fn: (userId: string) => void) => void;
  rateLimitEnabled?: boolean;
  securityMonitor?: SecurityMonitorService;
}) {
  const router = new Hono<{ Variables: AppVariables }>();
  const activeSseByUser = new Map<string, Set<() => void>>();

  const voiceRateLimit = createUserRateLimitMiddleware({
    scope: 'voice_ai',
    enabled: deps.rateLimitEnabled ?? true,
    windowMs: 15 * 60 * 1000,
    maxRequests: 30,
    securityMonitor: deps.securityMonitor
  });

  // BB-07 : permet de couper immédiatement les flux SSE ouverts lors d'un bannissement ou révocation de sessions
  deps.registerSseDisconnector?.((userId: string) => {
    const userSet = activeSseByUser.get(userId);
    if (!userSet) return;
    for (const closeFn of Array.from(userSet)) {
      closeFn();
    }
    activeSseByUser.delete(userId);
  });

  router.use('*', deps.requireAuth);

  router.get('/', (c) => {
    const auth = c.get('auth')!;
    const rows = deps.jobRepo.listJobsForUser(auth.userId, auth.libraryId, 30);
    return c.json({
      ok: true,
      jobs: rows.map(mapJobRowToView)
    });
  });

  router.get('/stream', (c) => {
    const auth = c.get('auth')!;
    const encoder = new TextEncoder();

    let unsubscribe: (() => void) | null = null;
    let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      if (keepAliveTimer) {
        clearInterval(keepAliveTimer);
        keepAliveTimer = null;
      }
      const userSet = activeSseByUser.get(auth.userId);
      if (userSet) {
        userSet.delete(forceClose);
        if (userSet.size === 0) activeSseByUser.delete(auth.userId);
      }
    };

    const forceClose = () => {
      cleanup();
      try {
        controllerRef?.close();
      } catch {
        // déjà fermé
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller;
        let userSet = activeSseByUser.get(auth.userId);
        if (!userSet) {
          userSet = new Set();
          activeSseByUser.set(auth.userId, userSet);
        }
        // SEC-06 : plafonne à 5 connexions SSE simultanées par utilisateur (ferme la plus ancienne)
        while (userSet.size >= MAX_SSE_CONNECTIONS_PER_USER) {
          const oldest = userSet.values().next().value;
          if (!oldest) break;
          oldest();
        }
        userSet.add(forceClose);

        const sendEvent = (eventName: string, data: unknown) => {
          try {
            controller.enqueue(encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            cleanup();
          }
        };

        const snapshot = deps.jobRepo.listJobsForUser(auth.userId, auth.libraryId, 20).map(mapJobRowToView);
        sendEvent('snapshot', { jobs: snapshot });

        unsubscribe = deps.worker.subscribe((evt) => {
          // Scoping strict :
          // - Jobs personnels (Photo IA, Dictée IA, Import) : strictement `user_id` ET `library_id` du compte
          // - Jobs collectifs foyer (séries, veille nouveautés…) : `library_id` du foyer courant
          const isPersonalJob = PERSONAL_ACCOUNT_JOB_TYPES.has(evt.job.type);
          const matchesScope = isPersonalJob
            ? evt.userId === auth.userId && evt.libraryId === auth.libraryId
            : evt.libraryId
              ? evt.libraryId === auth.libraryId
              : evt.userId === auth.userId;
          if (matchesScope) {
            sendEvent('job', evt.job);
          }
        });

        keepAliveTimer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': ping\n\n'));
          } catch {
            cleanup();
          }
        }, 25000);
      },
      cancel() {
        cleanup();
      }
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      }
    });
  });

  // Annulation unifiée avec choix utilisateur ('discard' | 'keep_processed') — partagée Import & Photo IA
  router.post('/:jobId/cancel', zValidator('json', cancelJobSchema), (c) => {
    const auth = c.get('auth')!;
    const jobId = c.req.param('jobId');
    const body = c.req.valid('json');
    const existing = deps.jobRepo.findJobById(jobId);
    if (!existing) {
      throw new AppError(404, 'JOB_NOT_FOUND', 'Traitement introuvable.');
    }
    const isPersonalJob = PERSONAL_ACCOUNT_JOB_TYPES.has(existing.type);
    const authorized = isPersonalJob
      ? existing.user_id === auth.userId && existing.library_id === auth.libraryId
      : existing.library_id
        ? existing.library_id === auth.libraryId
        : existing.user_id === auth.userId;
    if (!authorized) {
      throw new AppError(403, 'FORBIDDEN', 'Accès refusé à ce traitement.');
    }
    const updated = deps.worker.requestCancelJob(jobId, body.mode);
    if (updated?.status === 'cancelled' && existing.type === 'photo_commit' && body.mode === 'discard') {
      deps.photoAiService.restorePhotoJobAfterDiscardedCommit(existing);
    }
    return c.json({
      ok: true,
      mode: body.mode,
      job: updated ? mapJobRowToView(updated) : null
    });
  });

  // ==================== PHOTO IA 100 % SERVEUR ====================

  router.get('/photo/history', (c) => {
    const auth = c.get('auth')!;
    const jobs = deps.photoAiService.listPhotoHistory({
      userId: auth.userId,
      libraryId: auth.libraryId,
      retentionDays: 30
    });
    return c.json({ ok: true, retentionDays: 30, jobs });
  });

  router.post('/photo', zValidator('json', createPhotoJobSchema), async (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const created = await deps.photoAiService.createPhotoJob({
      userId: auth.userId,
      libraryId: auth.libraryId,
      isAdmin: auth.isAdmin,
      mode: body.mode,
      imageDataUrl: body.imageDataUrl,
      mimeType: body.mimeType,
      notifyOnComplete: body.notifyOnComplete
    });
    deps.worker.nudge();
    return c.json({ ok: true, ...created }, 201);
  });

  router.get('/photo/:jobId/items/:itemId/covers', async (c) => {
    const auth = c.get('auth')!;
    const jobId = c.req.param('jobId');
    const itemId = c.req.param('itemId');
    const isbn13 = c.req.query('isbn13') || undefined;
    const refreshExternal = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    const outcome = await deps.photoAiService.listItemCoverOptions({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId,
      itemId,
      isbn13,
      refreshExternal
    });
    return c.json({ ok: true, ...outcome });
  });

  router.patch('/photo/:jobId/items/:itemId', zValidator('json', updatePhotoJobItemSchema), async (c) => {
    const auth = c.get('auth')!;
    const jobId = c.req.param('jobId');
    const itemId = c.req.param('itemId');
    const patch = c.req.valid('json');
    const job = await deps.photoAiService.updateItemArbitration({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId,
      itemId,
      patch,
      clientIp: extractClientIp((name) => c.req.header(name))
    });
    return c.json({ ok: true, job });
  });

  router.post('/photo/:jobId/items/:itemId/retry-bnf', zValidator('json', retryPhotoItemBnfSchema), async (c) => {
    const auth = c.get('auth')!;
    const jobId = c.req.param('jobId');
    const itemId = c.req.param('itemId');
    const hints = c.req.valid('json');
    const outcome = await deps.photoAiService.retryItemBnf({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId,
      itemId,
      hints
    });
    return c.json({ ok: true, ...outcome });
  });

  router.post('/photo/:jobId/retry-failed', async (c) => {
    const auth = c.get('auth')!;
    const jobId = c.req.param('jobId');
    const job = await deps.photoAiService.retryFailedItems({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId
    });
    return c.json({ ok: true, job });
  });

  router.get('/photo/:jobId/preview', async (c) => {
    const auth = c.get('auth')!;
    const jobId = c.req.param('jobId');
    const binary = await deps.photoAiService.readJobPreviewBinary({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId
    });
    if (!binary) {
      throw new AppError(404, 'PHOTO_PREVIEW_NOT_FOUND', 'Aperçu photo introuvable.');
    }
    return new Response(new Uint8Array(binary.buffer), {
      status: 200,
      headers: {
        'Content-Type': binary.mimeType,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  });

  router.post('/photo/:jobId/retry-ocr', (c) => {
    const auth = c.get('auth')!;
    const jobId = c.req.param('jobId');
    const job = deps.photoAiService.retryOcrJob({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId,
      clientIp: extractClientIp((name) => c.req.header(name))
    });
    deps.worker.nudge();
    return c.json({ ok: true, job });
  });

  router.post('/photo/:jobId/commit', zValidator('json', commitPhotoJobSchema), async (c) => {
    const auth = c.get('auth')!;
    const jobId = c.req.param('jobId');
    const body = c.req.valid('json');
    const outcome = await deps.photoAiService.commitJobItems({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId,
      targetStatus: body.targetStatus,
      itemIds: body.itemIds,
      async: body.async,
      archiveAfterCommit: body.archiveAfterCommit
    });
    if (outcome.queued) {
      deps.worker.nudge();
    }
    return c.json({ ok: true, ...outcome });
  });

  router.post('/photo/:jobId/archive', (c) => {
    const auth = c.get('auth')!;
    const jobId = c.req.param('jobId');
    const job = deps.photoAiService.archivePhotoJob({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId
    });
    return c.json({ ok: true, job });
  });

  router.delete('/photo/:jobId', async (c) => {
    const auth = c.get('auth')!;
    const jobId = c.req.param('jobId');
    await deps.photoAiService.deletePhotoJob({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId
    });
    return c.json({ ok: true });
  });

  // ==================== DICTÉE VOCALE IA 100 % SERVEUR ====================

  router.get('/voice/history', (c) => {
    const auth = c.get('auth')!;
    const jobs = deps.voiceAiService.listVoiceHistory({
      userId: auth.userId,
      libraryId: auth.libraryId,
      retentionDays: 30
    });
    return c.json({ ok: true, retentionDays: 30, jobs });
  });

  router.post('/voice/transcribe', voiceRateLimit, zValidator('json', transcribeVoiceSchema), async (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const accept = (c.req.header('accept') || '').toLowerCase();

    // Streaming SSE mot à mot quand demandé par le client navigateur
    if (accept.includes('text/event-stream')) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const send = (eventName: string, data: unknown) => {
            try {
              controller.enqueue(encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`));
            } catch {
              // flux déjà fermé par le client
            }
          };

          try {
            const outcome = await deps.voiceAiService.transcribeAudio({
              userId: auth.userId,
              libraryId: auth.libraryId,
              isAdmin: auth.isAdmin,
              audioDataUrl: body.audioDataUrl,
              mimeType: body.mimeType,
              sessionToken: body.sessionToken,
              onChunk: (chunkText) => {
                send('chunk', { text: chunkText });
              }
            });
            send('done', {
              ok: true,
              transcript: outcome.transcript,
              sessionToken: outcome.sessionToken,
              quota: outcome.quota
            });
          } catch (err) {
            const code = err instanceof AppError ? err.code : 'VOICE_TRANSCRIBE_FAILED';
            const message = err instanceof Error ? err.message : 'Erreur lors de la transcription vocale.';
            send('error', { code, message });
          } finally {
            try {
              controller.close();
            } catch {
              // déjà fermé
            }
          }
        }
      });

      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        }
      });
    }

    const outcome = await deps.voiceAiService.transcribeAudio({
      userId: auth.userId,
      libraryId: auth.libraryId,
      isAdmin: auth.isAdmin,
      audioDataUrl: body.audioDataUrl,
      mimeType: body.mimeType,
      sessionToken: body.sessionToken
    });
    return c.json({ ok: true, ...outcome });
  });

  router.post('/voice/analyze', voiceRateLimit, zValidator('json', createVoiceAnalyzeJobSchema), (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const created = deps.voiceAiService.createAnalyzeJob({
      userId: auth.userId,
      libraryId: auth.libraryId,
      isAdmin: auth.isAdmin,
      transcript: body.transcript,
      sessionToken: body.sessionToken,
      notifyOnComplete: body.notifyOnComplete
    });
    deps.worker.nudge();
    return c.json({ ok: true, ...created }, 201);
  });

  router.patch('/voice/:jobId/items/:itemId', zValidator('json', updateVoiceJobItemSchema), (c) => {
    const auth = c.get('auth')!;
    const jobId = c.req.param('jobId');
    const itemId = c.req.param('itemId');
    const patch = c.req.valid('json');
    const job = deps.voiceAiService.updateItemArbitration({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId,
      itemId,
      patch
    });
    return c.json({ ok: true, job });
  });

  router.post('/voice/:jobId/commit', zValidator('json', commitVoiceJobSchema), (c) => {
    const auth = c.get('auth')!;
    const jobId = c.req.param('jobId');
    const body = c.req.valid('json');
    const outcome = deps.voiceAiService.commitVoiceJob({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId,
      targetStatus: body.targetStatus,
      archiveAfterCommit: body.archiveAfterCommit
    });
    if (outcome.queued) {
      deps.worker.nudge();
    }
    return c.json({ ok: true, ...outcome });
  });

  router.post('/voice/:jobId/archive', (c) => {
    const auth = c.get('auth')!;
    const jobId = c.req.param('jobId');
    const job = deps.voiceAiService.archiveVoiceJob({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId
    });
    return c.json({ ok: true, job });
  });

  return router;
}

// src/server/routes/covers.routes.ts
// Routes Couvertures WebP : GET /api/covers/preview/:isbn13 (aperçu lazy par ISBN-13 authentifié),
// GET /api/covers/:coverKey (Cache-Control immutable), POST /api/covers/upload et POST /api/covers/import-url.

import { Hono, type MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import { normalizeTextKey } from '../../shared/bibliographic/text-normalize.util';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { JobRepository } from '../repositories/job.repo';
import type { CoverService } from '../services/cover.service';
import type { SecurityMonitorService } from '../services/security-monitor.service';
import type { AppVariables } from '../middleware/auth.middleware';
import { AppError } from '../middleware/error.middleware';
import { createRateLimitMiddleware } from '../middleware/rate-limit.middleware';
import { extractClientIp } from '../utils/ssrf-guard.util';

const uploadCoverSchema = z.object({
  imageDataUrl: z.string().startsWith('data:image/').max(20_000_000)
});

const importCoverUrlSchema = z.object({
  url: z.string().url().max(2048)
});

const PREVIEW_CACHE_TTL_HIT_MS = 7 * 24 * 60 * 60 * 1000;
const PREVIEW_CACHE_TTL_MISS_MS = 24 * 60 * 60 * 1000;
const MAX_CONCURRENT_PREVIEW_FETCHES = 4;
const MAX_ALT_PREVIEW_ISBNS = 3;

interface PreviewCachePayload {
  coverKey: string | null;
  triedTitle?: boolean;
}

interface PreviewTitleQuery {
  searchTerm: string;
  expectedTitle: string;
  cacheKey: string;
}

function parseFallbackIsbns(rawAlt: string | undefined, primaryIsbn: string): string[] {
  if (!rawAlt) return [];
  const out: string[] = [];
  const seen = new Set<string>([primaryIsbn]);
  for (const part of rawAlt.split(',')) {
    const clean = isbnUtil.normalizeToIsbn13(part.trim());
    if (!clean || !isbnUtil.isValidBookBarcode(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_ALT_PREVIEW_ISBNS) break;
  }
  return out;
}

function buildPreviewTitleQuery(
  rawTitle?: string,
  rawSeries?: string,
  rawAuthor?: string
): PreviewTitleQuery | null {
  const title = (rawTitle ?? '').trim().slice(0, 160);
  const series = (rawSeries ?? '').trim().slice(0, 120);
  const author = (rawAuthor ?? '').trim().slice(0, 120);
  const normTitle = normalizeTextKey(title);
  if (normTitle.length < 2) return null;

  const normSeries = normalizeTextKey(series);
  const includeSeries = Boolean(normSeries && !normTitle.includes(normSeries));
  const searchTerm = [includeSeries ? series : '', title, author].filter(Boolean).join(' ').trim();
  const expectedTitle = includeSeries ? `${series} ${title}`.trim() : title;
  const cacheNorm = normalizeTextKey(`${includeSeries ? series : ''} ${title} ${author}`).slice(0, 120);
  if (!searchTerm || !cacheNorm) return null;

  return {
    searchTerm,
    expectedTitle,
    cacheKey: `cover_preview_title:${cacheNorm}`
  };
}

export function createCoversRoutes(deps: {
  coverService: CoverService;
  catalogRepo?: CatalogRepository;
  jobRepo?: JobRepository;
  requireAuth: MiddlewareHandler<{ Variables: AppVariables }>;
  securityMonitor?: SecurityMonitorService;
  rateLimitEnabled?: boolean;
}) {
  const router = new Hono<{ Variables: AppVariables }>();

  // Sémaphore simple + déduplication en vol pour l'aperçu couverture par ISBN-13 / titre (ex. grille Dictée & Recherche)
  const inFlightPreviews = new Map<string, Promise<string | null>>();
  const inFlightTitlePreviews = new Map<string, Promise<string | null>>();
  let activePreviewFetches = 0;
  const previewWaitQueue: Array<() => void> = [];

  const withPreviewSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (activePreviewFetches >= MAX_CONCURRENT_PREVIEW_FETCHES) {
      await new Promise<void>((resolve) => previewWaitQueue.push(resolve));
    }
    activePreviewFetches++;
    try {
      return await fn();
    } finally {
      activePreviewFetches--;
      const next = previewWaitQueue.shift();
      if (next) next();
    }
  };

  const coverWriteLimiter = createRateLimitMiddleware({
    scope: 'covers_write',
    maxRequests: 40,
    windowMs: 15 * 60 * 1000,
    enabled: deps.rateLimitEnabled ?? false,
    keyResolver: (c) => {
      const auth = (c.get as (k: string) => { userId?: string } | undefined)('auth');
      return auth?.userId ? `u:${auth.userId}` : extractClientIp((n) => c.req.header(n));
    },
    onBlocked: (info) => {
      deps.securityMonitor?.recordEvent({
        eventType: 'RESOURCE_RATE_LIMITED',
        severity: 'medium',
        clientIp: info.clientIp,
        route: info.route,
        details: { scope: info.scope, count: info.count }
      });
    }
  });

  const coverPreviewLimiter = createRateLimitMiddleware({
    scope: 'covers_preview',
    maxRequests: 240,
    windowMs: 5 * 60 * 1000,
    enabled: deps.rateLimitEnabled ?? false,
    keyResolver: (c) => {
      const auth = (c.get as (k: string) => { userId?: string } | undefined)('auth');
      return auth?.userId ? `u:${auth.userId}` : extractClientIp((n) => c.req.header(n));
    }
  });

  const servePreviewCoverKey = async (key: string) => {
    const binary = await deps.coverService.readCoverBinary(key);
    if (!binary) return null;
    return new Response(new Uint8Array(binary.buffer), {
      status: 200,
      headers: {
        'Content-Type': binary.mimeType,
        'Cache-Control': 'private, max-age=86400',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  };

  const resolveTitleFallbackCoverKey = async (titleQuery: PreviewTitleQuery): Promise<string | null> => {
    const nowIso = new Date().toISOString();
    const cachedTitle = deps.jobRepo?.getExternalCache<PreviewCachePayload>(titleQuery.cacheKey, nowIso);
    if (cachedTitle) {
      return cachedTitle.coverKey ?? null;
    }

    let pendingTitle = inFlightTitlePreviews.get(titleQuery.cacheKey);
    if (!pendingTitle) {
      pendingTitle = (async () => {
        const stored = await deps.coverService
          .resolveBestCoverFromCascade({
            title: titleQuery.searchTerm,
            expectedTitle: titleQuery.expectedTitle,
            skipTitleFallback: false
          })
          .catch(() => null);
        const resolvedKey = stored?.coverKey ?? null;
        const expiresAt = new Date(
          Date.now() + (resolvedKey ? PREVIEW_CACHE_TTL_HIT_MS : PREVIEW_CACHE_TTL_MISS_MS)
        ).toISOString();
        deps.jobRepo?.setExternalCache(
          titleQuery.cacheKey,
          'cover_preview',
          { coverKey: resolvedKey, triedTitle: true } satisfies PreviewCachePayload,
          expiresAt
        );
        return resolvedKey;
      })().finally(() => {
        inFlightTitlePreviews.delete(titleQuery.cacheKey);
      });
      inFlightTitlePreviews.set(titleQuery.cacheKey, pendingTitle);
    }

    return pendingTitle;
  };

  // Aperçu couverture WebP à la demande par titre/série/auteur (pour les tomes externes sans ISBN, ex. BnF/Wikidata)
  router.get('/preview-by-title', deps.requireAuth, coverPreviewLimiter, async (c) => {
    const titleQuery = buildPreviewTitleQuery(
      c.req.query('title'),
      c.req.query('series'),
      c.req.query('author')
    );
    if (!titleQuery) {
      throw new AppError(400, 'INVALID_PREVIEW_QUERY', 'Titre requis pour l’aperçu couverture.');
    }

    const coverKey = await resolveTitleFallbackCoverKey(titleQuery);
    if (!coverKey) {
      throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
    }
    const resp = await servePreviewCoverKey(coverKey);
    if (!resp) {
      throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
    }
    return resp;
  });

  // Aperçu couverture WebP à la demande pour un ISBN-13 (accepte `?alt=isbn2,isbn3&title=...&series=...&author=...`)
  router.get('/preview/:isbn13', deps.requireAuth, coverPreviewLimiter, async (c) => {
    const rawIsbn = c.req.param('isbn13');
    const isbn13 = isbnUtil.normalizeToIsbn13(rawIsbn);
    if (!isbn13 || !isbnUtil.isValidBookBarcode(isbn13)) {
      throw new AppError(400, 'INVALID_ISBN', 'ISBN-13 invalide.');
    }

    const altIsbns = parseFallbackIsbns(c.req.query('alt'), isbn13);
    const candidateIsbns = [isbn13, ...altIsbns];
    const titleQuery = buildPreviewTitleQuery(
      c.req.query('title'),
      c.req.query('series'),
      c.req.query('author')
    );

    // 1. Voie instantanée Catalogue Central local sur l'ISBN principal puis ses éditions sœurs (0 ms, 0 appel réseau)
    if (deps.catalogRepo) {
      for (const candIsbn of candidateIsbns) {
        const localBook = deps.catalogRepo.findBookByIsbn13(candIsbn);
        if (!localBook) continue;
        const editions = deps.catalogRepo.listEditionsByBookId(localBook.id);
        const exactEd = editions.find((e) => e.isbn13 === candIsbn && e.cover_key);
        const key = exactEd?.cover_key || localBook.cover_key;
        if (key) {
          const resp = await servePreviewCoverKey(key);
          if (resp) return resp;
        }
      }
    }

    // 2. Voie instantanée cache SQLite `external_cache` (hit sur n'importe quel ISBN candidat, ou miss déjà complet)
    const nowIso = new Date().toISOString();
    const uncachedIsbns: string[] = [];
    let primaryCached: PreviewCachePayload | null = null;
    for (const candIsbn of candidateIsbns) {
      const cached = deps.jobRepo?.getExternalCache<PreviewCachePayload>(`cover_preview:${candIsbn}`, nowIso) ?? null;
      if (candIsbn === isbn13) primaryCached = cached;
      if (cached?.coverKey) {
        const resp = await servePreviewCoverKey(cached.coverKey);
        if (resp) return resp;
        uncachedIsbns.push(candIsbn);
      } else if (!cached) {
        uncachedIsbns.push(candIsbn);
      }
    }

    if (uncachedIsbns.length === 0 && (!titleQuery || primaryCached?.triedTitle)) {
      throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
    }

    // 3. Résolution CDN ISBN bornée (max 4 en parallèle, dédupliquée par ISBN-13)
    let coverKey: string | null = null;
    for (const candIsbn of uncachedIsbns) {
      let pending = inFlightPreviews.get(candIsbn);
      if (!pending) {
        pending = withPreviewSlot(async () => {
          const stored = await deps.coverService
            .resolveBestCoverFromCascade({ isbn13: candIsbn, skipTitleFallback: true })
            .catch(() => null);
          const resolvedKey = stored?.coverKey ?? null;
          const expiresAt = new Date(
            Date.now() + (resolvedKey ? PREVIEW_CACHE_TTL_HIT_MS : PREVIEW_CACHE_TTL_MISS_MS)
          ).toISOString();
          deps.jobRepo?.setExternalCache(
            `cover_preview:${candIsbn}`,
            'cover_preview',
            { coverKey: resolvedKey, triedTitle: false } satisfies PreviewCachePayload,
            expiresAt
          );
          return resolvedKey;
        }).finally(() => {
          inFlightPreviews.delete(candIsbn);
        });
        inFlightPreviews.set(candIsbn, pending);
      }

      const foundKey = await pending;
      if (foundKey) {
        coverKey = foundKey;
        if (candIsbn !== isbn13) {
          const hitExp = new Date(Date.now() + PREVIEW_CACHE_TTL_HIT_MS).toISOString();
          deps.jobRepo?.setExternalCache(
            `cover_preview:${isbn13}`,
            'cover_preview',
            { coverKey: foundKey, triedTitle: false } satisfies PreviewCachePayload,
            hitExp
          );
        }
        break;
      }
    }

    // 4. Repli titre/auteur Apple Books FR hors sémaphore CDN (n'entrave jamais les CDN rapides des autres tomes)
    if (!coverKey && titleQuery) {
      coverKey = await resolveTitleFallbackCoverKey(titleQuery);
      const exp = new Date(
        Date.now() + (coverKey ? PREVIEW_CACHE_TTL_HIT_MS : PREVIEW_CACHE_TTL_MISS_MS)
      ).toISOString();
      deps.jobRepo?.setExternalCache(
        `cover_preview:${isbn13}`,
        'cover_preview',
        { coverKey, triedTitle: true } satisfies PreviewCachePayload,
        exp
      );
    }

    if (!coverKey) {
      throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
    }

    const resp = await servePreviewCoverKey(coverKey);
    if (!resp) {
      throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
    }
    return resp;
  });

  router.get('/:coverKey', async (c) => {
    const coverKey = c.req.param('coverKey');
    const binary = await deps.coverService.readCoverBinary(coverKey);
    if (!binary) {
      throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
    }

    return new Response(new Uint8Array(binary.buffer), {
      status: 200,
      headers: {
        'Content-Type': binary.mimeType,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  });

  router.post('/upload', deps.requireAuth, coverWriteLimiter, zValidator('json', uploadCoverSchema), async (c) => {
    const { imageDataUrl } = c.req.valid('json');
    const stored = await deps.coverService.storeDataUrlAsWebp(imageDataUrl);
    return c.json({ ok: true, ...stored }, 201);
  });

  router.post('/import-url', deps.requireAuth, coverWriteLimiter, zValidator('json', importCoverUrlSchema), async (c) => {
    const auth = c.get('auth')!;
    const { url } = c.req.valid('json');
    try {
      const stored = await deps.coverService.ingestFromUserProvidedUrl(url);
      if (!stored) {
        throw new AppError(400, 'COVER_IMPORT_FAILED', "Impossible d'importer cette image.");
      }
      return c.json({ ok: true, ...stored }, 201);
    } catch (err) {
      if (err instanceof AppError && err.code === 'SSRF_BLOCKED_URL') {
        deps.securityMonitor?.recordEvent({
          eventType: 'SSRF_BLOCKED',
          severity: 'critical',
          clientIp: extractClientIp((name) => c.req.header(name)),
          userId: auth.userId,
          route: '/api/covers/import-url',
          details: { targetUrl: url.slice(0, 300), reason: err.message }
        });
      }
      throw err;
    }
  });

  return router;
}

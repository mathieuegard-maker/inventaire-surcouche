// src/server/services/cover-preview.service.ts
// Service métier dédié aux aperçus couvertures lazy (/api/covers/preview/:isbn13 et /api/covers/preview-by-title) :
// déduplication en vol, sémaphore CDN borné, cache SQLite `external_cache` et repli titre/auteur.

import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import { normalizeTextKey } from '../../shared/bibliographic/text-normalize.util';
import { AppError } from '../middleware/error.middleware';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { JobRepository } from '../repositories/job.repo';
import type { CoverService } from './cover.service';

const PREVIEW_CACHE_TTL_HIT_MS = 7 * 24 * 60 * 60 * 1000;
const PREVIEW_CACHE_TTL_MISS_MS = 24 * 60 * 60 * 1000;
const MAX_CONCURRENT_PREVIEW_FETCHES = 4;
const MAX_ALT_PREVIEW_ISBNS = 3;

interface PreviewCachePayload {
  coverKey: string | null;
  triedTitle?: boolean;
}

export interface PreviewTitleQuery {
  searchTerm: string;
  expectedTitle: string;
  cacheKey: string;
}

export interface CoverBinaryPayload {
  buffer: Buffer;
  mimeType: string;
}

export function parseFallbackIsbns(rawAlt: string | undefined, primaryIsbn: string): string[] {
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

export function buildPreviewTitleQuery(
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

export class CoverPreviewService {
  private readonly coverService: CoverService;
  private readonly catalogRepo?: CatalogRepository;
  private readonly jobRepo?: JobRepository;
  private readonly inFlightPreviews = new Map<string, Promise<string | null>>();
  private readonly inFlightTitlePreviews = new Map<string, Promise<string | null>>();
  private activePreviewFetches = 0;
  private readonly previewWaitQueue: Array<() => void> = [];

  constructor(deps: {
    coverService: CoverService;
    catalogRepo?: CatalogRepository;
    jobRepo?: JobRepository;
  }) {
    this.coverService = deps.coverService;
    this.catalogRepo = deps.catalogRepo;
    this.jobRepo = deps.jobRepo;
  }

  private async withPreviewSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activePreviewFetches >= MAX_CONCURRENT_PREVIEW_FETCHES) {
      await new Promise<void>((resolve) => this.previewWaitQueue.push(resolve));
    }
    this.activePreviewFetches++;
    try {
      return await fn();
    } finally {
      this.activePreviewFetches--;
      const next = this.previewWaitQueue.shift();
      if (next) next();
    }
  }

  private async resolveTitleFallbackCoverKey(titleQuery: PreviewTitleQuery): Promise<string | null> {
    const nowIso = new Date().toISOString();
    const cachedTitle = this.jobRepo?.getExternalCache<PreviewCachePayload>(titleQuery.cacheKey, nowIso);
    if (cachedTitle) {
      return cachedTitle.coverKey ?? null;
    }

    let pendingTitle = this.inFlightTitlePreviews.get(titleQuery.cacheKey);
    if (!pendingTitle) {
      pendingTitle = (async () => {
        const stored = await this.coverService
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
        this.jobRepo?.setExternalCache(
          titleQuery.cacheKey,
          'cover_preview',
          { coverKey: resolvedKey, triedTitle: true } satisfies PreviewCachePayload,
          expiresAt
        );
        return resolvedKey;
      })().finally(() => {
        this.inFlightTitlePreviews.delete(titleQuery.cacheKey);
      });
      this.inFlightTitlePreviews.set(titleQuery.cacheKey, pendingTitle);
    }

    return pendingTitle;
  }

  async resolvePreviewByTitle(input: {
    title?: string;
    series?: string;
    author?: string;
  }): Promise<CoverBinaryPayload> {
    const titleQuery = buildPreviewTitleQuery(input.title, input.series, input.author);
    if (!titleQuery) {
      throw new AppError(400, 'INVALID_PREVIEW_QUERY', 'Titre requis pour l’aperçu couverture.');
    }

    const coverKey = await this.resolveTitleFallbackCoverKey(titleQuery);
    if (!coverKey) {
      throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
    }
    const binary = await this.coverService.readCoverBinary(coverKey);
    if (!binary) {
      throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
    }
    return binary;
  }

  async resolvePreviewByIsbn(input: {
    rawIsbn: string;
    alt?: string;
    title?: string;
    series?: string;
    author?: string;
  }): Promise<CoverBinaryPayload> {
    const isbn13 = isbnUtil.normalizeToIsbn13(input.rawIsbn);
    if (!isbn13 || !isbnUtil.isValidBookBarcode(isbn13)) {
      throw new AppError(400, 'INVALID_ISBN', 'ISBN-13 invalide.');
    }

    const altIsbns = parseFallbackIsbns(input.alt, isbn13);
    const candidateIsbns = [isbn13, ...altIsbns];
    const titleQuery = buildPreviewTitleQuery(input.title, input.series, input.author);

    // 1. Voie instantanée Catalogue Central local sur l'ISBN principal puis ses éditions sœurs
    if (this.catalogRepo) {
      for (const candIsbn of candidateIsbns) {
        const localBook = this.catalogRepo.findBookByIsbn13(candIsbn);
        if (!localBook) continue;
        const editions = this.catalogRepo.listEditionsByBookId(localBook.id);
        const exactEd = editions.find((e) => e.isbn13 === candIsbn && e.cover_key);
        const key = exactEd?.cover_key || localBook.cover_key;
        if (key) {
          const binary = await this.coverService.readCoverBinary(key);
          if (binary) return binary;
        }
      }
    }

    // 2. Voie instantanée cache SQLite `external_cache`
    const nowIso = new Date().toISOString();
    const uncachedIsbns: string[] = [];
    let primaryCached: PreviewCachePayload | null = null;
    for (const candIsbn of candidateIsbns) {
      const cached =
        this.jobRepo?.getExternalCache<PreviewCachePayload>(`cover_preview:${candIsbn}`, nowIso) ?? null;
      if (candIsbn === isbn13) primaryCached = cached;
      if (cached?.coverKey) {
        const binary = await this.coverService.readCoverBinary(cached.coverKey);
        if (binary) return binary;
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
      let pending = this.inFlightPreviews.get(candIsbn);
      if (!pending) {
        pending = this.withPreviewSlot(async () => {
          const stored = await this.coverService
            .resolveBestCoverFromCascade({ isbn13: candIsbn, skipTitleFallback: true })
            .catch(() => null);
          const resolvedKey = stored?.coverKey ?? null;
          const expiresAt = new Date(
            Date.now() + (resolvedKey ? PREVIEW_CACHE_TTL_HIT_MS : PREVIEW_CACHE_TTL_MISS_MS)
          ).toISOString();
          this.jobRepo?.setExternalCache(
            `cover_preview:${candIsbn}`,
            'cover_preview',
            { coverKey: resolvedKey, triedTitle: false } satisfies PreviewCachePayload,
            expiresAt
          );
          return resolvedKey;
        }).finally(() => {
          this.inFlightPreviews.delete(candIsbn);
        });
        this.inFlightPreviews.set(candIsbn, pending);
      }

      const foundKey = await pending;
      if (foundKey) {
        coverKey = foundKey;
        if (candIsbn !== isbn13) {
          const hitExp = new Date(Date.now() + PREVIEW_CACHE_TTL_HIT_MS).toISOString();
          this.jobRepo?.setExternalCache(
            `cover_preview:${isbn13}`,
            'cover_preview',
            { coverKey: foundKey, triedTitle: false } satisfies PreviewCachePayload,
            hitExp
          );
        }
        break;
      }
    }

    // 4. Repli titre/auteur Apple Books FR hors sémaphore CDN
    if (!coverKey && titleQuery) {
      coverKey = await this.resolveTitleFallbackCoverKey(titleQuery);
      const exp = new Date(
        Date.now() + (coverKey ? PREVIEW_CACHE_TTL_HIT_MS : PREVIEW_CACHE_TTL_MISS_MS)
      ).toISOString();
      this.jobRepo?.setExternalCache(
        `cover_preview:${isbn13}`,
        'cover_preview',
        { coverKey, triedTitle: true } satisfies PreviewCachePayload,
        exp
      );
    }

    if (!coverKey) {
      throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
    }

    const binary = await this.coverService.readCoverBinary(coverKey);
    if (!binary) {
      throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
    }
    return binary;
  }
}

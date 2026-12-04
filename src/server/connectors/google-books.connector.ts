// src/server/connectors/google-books.connector.ts
// Connecteur Google Books avec circuit-breaker HTTP 429 via HttpClient.

import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import {
  cleanPublishDate,
  cleanPublisher,
  cleanTitle,
  extractAuthorLastNameForQuery,
  isLatinScriptLabel,
  normalizeTextKey
} from '../../shared/bibliographic/text-normalize.util';
import type { HttpClient } from './http-client';
import type { GoogleBooksConnector, SourceCandidateRecord } from './types';

interface GoogleBooksVolumeInfo {
  title?: string;
  subtitle?: string;
  authors?: string[];
  publisher?: string;
  publishedDate?: string;
  description?: string;
  pageCount?: number;
  categories?: string[];
  language?: string;
  industryIdentifiers?: Array<{ type?: string; identifier?: string }>;
  imageLinks?: {
    thumbnail?: string;
    smallThumbnail?: string;
  };
}

interface GoogleBooksResponse {
  items?: Array<{
    volumeInfo?: GoogleBooksVolumeInfo;
  }>;
}

function extractVolumeNumberFromTitle(title: string, subtitle?: string): string | undefined {
  const full = `${title} ${subtitle ?? ''}`.trim();
  if (!full) return undefined;
  // Ne pas extraire de tome unitaire depuis une plage d'intégrale ("Tomes 1 à 3", "Tomes 1-3")
  if (/\b(?:tomes?|vol(?:umes?)?)\s*\d{1,3}\s*(?:[-–—à&]|et)\s*\d{1,3}\b/i.test(full)) {
    return undefined;
  }
  const m = full.match(/\b(?:tome|vol\.?|volume|t\.?)\s*(\d{1,3})\b/i);
  if (!m) return undefined;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 && n <= 200 ? String(n) : undefined;
}

function mapVolumeInfoToCandidate(info: GoogleBooksVolumeInfo, fallbackIsbn13 = ''): SourceCandidateRecord | null {
  if (!info?.title) return null;
  const cleanedTitle = cleanTitle(info.title);
  if (!cleanedTitle || !isLatinScriptLabel(cleanedTitle)) return null;

  const cleanedSubtitle = info.subtitle ? cleanTitle(info.subtitle) : undefined;
  const rawThumb = info.imageLinks?.thumbnail ?? info.imageLinks?.smallThumbnail;
  const coverUrl = rawThumb ? rawThumb.replace(/^http:\/\//i, 'https://').replace('&edge=curl', '') : undefined;

  const rawIsbn =
    info.industryIdentifiers?.find((x) => x.type === 'ISBN_13')?.identifier ??
    info.industryIdentifiers?.find((x) => x.type === 'ISBN_10')?.identifier ??
    '';
  const isbn13 = fallbackIsbn13 || (rawIsbn ? isbnUtil.normalizeToIsbn13(rawIsbn) ?? '' : '');

  const combinedTitle = `${cleanedTitle} ${cleanedSubtitle ?? ''}`;
  const isIntegralHint =
    /\b(?:int[ée]grale|coffret|omnibus|compendium)\b/i.test(combinedTitle) &&
    !/\b(?:texte|version)\s+int[ée]grale?\b/i.test(combinedTitle);

  return {
    source: 'google_books',
    isbn13,
    title: cleanedTitle,
    subtitle: cleanedSubtitle,
    volumeNumber: extractVolumeNumberFromTitle(cleanedTitle, cleanedSubtitle),
    authors: (info.authors ?? []).map((a) => a.trim()).filter(Boolean),
    scriptwriters: [],
    illustrators: [],
    publisher: info.publisher ? cleanPublisher(info.publisher) : undefined,
    publishYear: info.publishedDate ? cleanPublishDate(info.publishedDate) || undefined : undefined,
    pageCount: typeof info.pageCount === 'number' && info.pageCount > 0 ? info.pageCount : undefined,
    description: info.description?.trim() || undefined,
    language: info.language?.toLowerCase() || undefined,
    rawSubjects: info.categories ?? [],
    coverUrl,
    isIntegralHint
  };
}

export function createGoogleBooksConnector(http: HttpClient, apiKey?: string): GoogleBooksConnector {
  const cleanKey = (apiKey ?? '').trim();
  const withKey = (url: string): string => (cleanKey ? `${url}&key=${encodeURIComponent(cleanKey)}` : url);

  return {
    async lookupByIsbn(isbn13: string): Promise<SourceCandidateRecord | null> {
      const url = withKey(`https://www.googleapis.com/books/v1/volumes?q=isbn:${encodeURIComponent(isbn13)}&maxResults=3`);
      const data = await http.fetchJson<GoogleBooksResponse>({
        source: 'google_books',
        url,
        timeoutMs: 4000,
        minIntervalMs: 250,
        cacheKey: `gb:isbn:${isbn13}`,
        cacheTtlSec: 60 * 60 * 24 * 14
      });

      const items = data?.items ?? [];
      const exactMatch = items.find((it) =>
        (it.volumeInfo?.industryIdentifiers ?? []).some(
          (id) => id.identifier && isbnUtil.normalizeToIsbn13(id.identifier) === isbn13
        )
      );
      const info = exactMatch?.volumeInfo ?? items[0]?.volumeInfo;
      return info ? mapVolumeInfoToCandidate(info, isbn13) : null;
    },

    async searchByTitleAndAuthor(title: string, author?: string, maxResults = 5): Promise<SourceCandidateRecord[]> {
      const cleanT = title.replace(/"/g, ' ').trim();
      if (!cleanT) return [];
      const lastName = extractAuthorLastNameForQuery(author);
      const q = lastName ? `intitle:${cleanT} inauthor:${lastName}` : `intitle:${cleanT}`;
      const url = withKey(
        `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&langRestrict=fr&maxResults=${Math.min(10, maxResults)}`
      );
      const data = await http.fetchJson<GoogleBooksResponse>({
        source: 'google_books',
        url,
        timeoutMs: 4000,
        minIntervalMs: 250,
        cacheKey: `gb:search:${normalizeTextKey(q)}:${maxResults}`,
        cacheTtlSec: 60 * 60 * 24 * 7
      });

      const out: SourceCandidateRecord[] = [];
      for (const item of data?.items ?? []) {
        const mapped = item.volumeInfo ? mapVolumeInfoToCandidate(item.volumeInfo) : null;
        if (mapped) out.push(mapped);
      }
      return out;
    },

    async searchByText(query: string, maxResults = 6): Promise<SourceCandidateRecord[]> {
      const cleanQ = query.replace(/"/g, ' ').trim();
      if (!cleanQ) return [];
      const url = withKey(
        `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(cleanQ)}&langRestrict=fr&maxResults=${Math.min(10, maxResults)}`
      );
      const data = await http.fetchJson<GoogleBooksResponse>({
        source: 'google_books',
        url,
        timeoutMs: 4000,
        minIntervalMs: 250,
        cacheKey: `gb:text:${normalizeTextKey(cleanQ)}:${maxResults}`,
        cacheTtlSec: 60 * 60 * 48
      });

      const out: SourceCandidateRecord[] = [];
      for (const item of data?.items ?? []) {
        const mapped = item.volumeInfo ? mapVolumeInfoToCandidate(item.volumeInfo) : null;
        if (mapped && mapped.isbn13) out.push(mapped);
      }
      return out;
    }
  };
}

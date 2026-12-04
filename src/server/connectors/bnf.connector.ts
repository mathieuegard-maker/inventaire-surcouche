// src/server/connectors/bnf.connector.ts
// Connecteur BnF SRU en HTTPS (`https://catalogue.bnf.fr/api/SRU`) via node:https IPv4 forcé + User-Agent navigateur.

import {
  parseMarcRecord,
  splitMarcSruRecords,
  type ParsedMarcRecord
} from '../../shared/bibliographic/intermarc-parser';
import {
  extractIncludedVolumesFromEditorialText,
  extractIncludedVolumesFromTitle
} from '../../shared/bibliographic/integral.util';
import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import {
  allEditionTokensPresent,
  extractAuthorLastNameForQuery,
  extractFranchiseBaseName,
  isCompatibleSeriesName,
  normalizeTextKey,
  tokenOverlapRatio
} from '../../shared/bibliographic/text-normalize.util';
import { isSpinOffSeriesExtension } from '../../shared/bibliographic/candidate-match.util';
import type { HttpClient } from './http-client';
import type {
  BnfConnector,
  BnfSeriesDiscoveryResult,
  CollectionSampleItem,
  GraphSeriesWork,
  SourceCandidateRecord
} from './types';

const BNF_SRU_BASE = 'https://catalogue.bnf.fr/api/SRU';

/**
 * Nettoie un terme de recherche avant injection dans une clause CQL BnF `all "..."` :
 * supprime guillemets et ponctuation isolée (`-`, `:`, `!`, `?`, `…`, `/`, parenthèses) qui cassent
 * la tokenisation SRU BnF (ex. "Pokemon - La Grande Aventure" -> "Pokemon La Grande Aventure").
 */
export function sanitizeBnfCqlTerm(raw: string): string {
  return raw
    .replace(/["«»“”]/g, ' ')
    .replace(/[-–—:;!?/()[\]…,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function toCandidate(parsed: ParsedMarcRecord, fallbackIsbn13: string): SourceCandidateRecord {
  const hasEnsemble = Boolean(parsed.ensembleSeriesName);
  const seriesName = parsed.ensembleSeriesName ?? parsed.collectionName;
  const seriesLinkKind = hasEnsemble
    ? 'marc_ensemble_460'
    : parsed.collectionName
      ? 'marc_collection_225'
      : undefined;

  return {
    source: 'bnf',
    isbn13: parsed.isbn13 || fallbackIsbn13,
    title: parsed.title,
    subtitle: parsed.subtitle,
    seriesName,
    seriesLinkKind,
    volumeNumber: parsed.ensembleVolumeNumber ?? parsed.collectionNumber,
    hasStructuredEnsembleVolume: parsed.hasStructuredEnsembleVolume,
    bnfEnsembleId: parsed.bnfEnsembleId,
    collectionName: parsed.collectionName,
    collectionNumber: parsed.collectionNumber,
    authors: parsed.authors,
    scriptwriters: parsed.scriptwriters,
    illustrators: parsed.illustrators,
    colorists: parsed.colorists,
    publisher: parsed.publisher,
    publishYear: parsed.publishYear,
    pageCount: parsed.pageCount,
    description: parsed.description,
    language: parsed.language,
    originalLanguage: parsed.originalLanguage,
    deweyCode: parsed.deweyCode,
    rawSubjects: parsed.rawSubjects,
    coverUrl: parsed.bnfCoverUrl,
    isNonBook: parsed.isNonBook,
    isIntegralHint: parsed.isIntegralHint,
    integralNotes: parsed.integralNotes,
    includedWorkTitles: parsed.includedWorkTitles,
    contentKind: parsed.contentKind
  };
}

function isPressOrKioskOnlyRecord(rec: ParsedMarcRecord): boolean {
  return Boolean(rec.isbn13 && !isbnUtil.isValidBookBarcode(rec.isbn13));
}

function isUsableCollectionFallbackVolume(rec: ParsedMarcRecord): boolean {
  if (!rec.collectionNumber) return false;
  const colNum = /^\d+$/.test(rec.collectionNumber.trim()) ? parseInt(rec.collectionNumber.trim(), 10) : null;
  // Rejette les numéros de catalogue éditeur (ex. Folio SF #357, Pocket #7113, Exofictions #34581)
  if (colNum !== null && colNum > 150) return false;
  if (
    rec.ensembleSeriesName &&
    rec.collectionName &&
    !isCompatibleSeriesName(rec.collectionName, rec.ensembleSeriesName)
  ) {
    return false;
  }
  return true;
}

function toGraphWork(rec: ParsedMarcRecord): GraphSeriesWork {
  let volStr = rec.ensembleVolumeNumber || (isUsableCollectionFallbackVolume(rec) ? rec.collectionNumber || '' : '');
  if (!volStr) {
    const titleMatch = `${rec.title ?? ''} ${rec.subtitle ?? ''}`.match(
      /\b(?:tome|vol\.?|volume|livre|t\.?)\s*(\d{1,3})\b/i
    );
    if (titleMatch) {
      const n = parseInt(titleMatch[1], 10);
      if (Number.isFinite(n) && n > 0 && n <= 150) volStr = String(n);
    }
  }
  const volNum = /^\d+$/.test(volStr) ? parseInt(volStr, 10) : null;
  const titleAndSub = `${rec.title ?? ''} ${rec.subtitle ?? ''}`;
  const titleRangeVols = extractIncludedVolumesFromTitle(titleAndSub);
  const isIntegral =
    Boolean(rec.isIntegralHint) ||
    /\b(?:int[ée]grale|coffret|omnibus|compendium)\b/i.test(titleAndSub) ||
    (titleRangeVols.length >= 2 && /\b(?:tomes?|actes?|vol\.?|volumes?|livres?|albums?)\b/i.test(titleAndSub));
  const includedVolumes = isIntegral
    ? Array.from(
        new Set([
          ...titleRangeVols,
          ...extractIncludedVolumesFromEditorialText(`${rec.integralNotes ?? ''} ${rec.description ?? ''}`)
        ])
      )
    : undefined;
  return {
    title: rec.title,
    subtitle: rec.subtitle ?? null,
    seriesName: rec.ensembleSeriesName ?? null,
    volumeNumber: volNum,
    volumeLabel: volStr || null,
    hasStructuredEnsembleVolume: rec.hasStructuredEnsembleVolume,
    sortOrder: volNum,
    bnfEnsembleId: rec.bnfEnsembleId ?? null,
    authors: rec.authors,
    scriptwriters: rec.scriptwriters,
    illustrators: rec.illustrators,
    colorists: rec.colorists,
    isbn13s: rec.isbn13 ? [rec.isbn13] : [],
    editionRecords: rec.isbn13
      ? [
          {
            isbn13: rec.isbn13,
            publisher: rec.publisher ?? null,
            collectionName: rec.collectionName ?? null,
            publishYear: rec.publishYear ?? null,
            pageCount: rec.pageCount ?? null,
            coverUrl: rec.bnfCoverUrl ?? null,
            source: 'bnf'
          }
        ]
      : [],
    publisher: rec.publisher ?? null,
    collectionName: rec.collectionName ?? null,
    publishYear: rec.publishYear ?? null,
    pageCount: rec.pageCount ?? null,
    language: rec.language ?? null,
    originalLanguage: rec.originalLanguage ?? null,
    deweyCode: rec.deweyCode ?? null,
    rawSubjects: rec.rawSubjects,
    coverUrl: rec.bnfCoverUrl ?? null,
    isIntegral,
    includedVolumes,
    contentKind: rec.contentKind,
    source: 'bnf'
  };
}

function extractSruTotalRecords(xml: string): number {
  const match = xml.match(/<(?:[\w-]+:)?numberOfRecords>\s*(\d+)\s*<\/(?:[\w-]+:)?numberOfRecords>/i);
  if (!match) return 0;
  const parsed = parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function createBnfConnector(http: HttpClient): BnfConnector {
  async function querySruPage(
    cqlQuery: string,
    maxRecords: number,
    cacheKey?: string,
    startRecord = 1
  ): Promise<{ records: ParsedMarcRecord[]; totalRecords: number; rawRecordCount: number }> {
    const url =
      `${BNF_SRU_BASE}?version=1.2&operation=searchRetrieve&recordSchema=intermarcxchange` +
      `&maximumRecords=${maxRecords}&startRecord=${startRecord}&query=${encodeURIComponent(cqlQuery)}`;
    const xml = await http.fetchText({
      source: 'bnf',
      url,
      forceIpv4: true,
      headers: { Accept: 'application/xml, text/xml' },
      timeoutMs: 15000,
      minIntervalMs: 250,
      cacheKey,
      cacheTtlSec: 60 * 60 * 24 * 7
    });
    if (!xml) return { records: [], totalRecords: 0, rawRecordCount: 0 };

    const rawRecords = splitMarcSruRecords(xml);
    const totalRecords = extractSruTotalRecords(xml);
    const out: ParsedMarcRecord[] = [];
    for (const recXml of rawRecords) {
      const parsed = parseMarcRecord(recXml);
      if (parsed && !parsed.isNonBook) {
        out.push(parsed);
      }
    }
    return { records: out, totalRecords, rawRecordCount: rawRecords.length };
  }

  async function querySru(cqlQuery: string, maxRecords: number, cacheKey?: string): Promise<ParsedMarcRecord[]> {
    const page = await querySruPage(cqlQuery, maxRecords, cacheKey, 1);
    return page.records;
  }

  return {
    async lookupByIsbn(isbn13: string): Promise<SourceCandidateRecord | null> {
      let records = await querySru(`bib.isbn all "${isbn13}"`, 3, `bnf:isbn:${isbn13}`);
      if (records.length === 0) {
        // Les notices BnF antérieures à 2007 (ex. Blacksad T1, UW1 T1, Tardi) ne sont souvent indexées qu'en ISBN-10
        const isbn10 = isbnUtil.toIsbn10(isbn13);
        if (isbn10) {
          records = await querySru(`bib.isbn all "${isbn10}"`, 3, `bnf:isbn10:${isbn10}`);
        }
      }
      if (records.length === 0) {
        records = await querySru(`bib.anywhere all "${isbn13}"`, 3, `bnf:any:${isbn13}`);
      }
      if (records.length === 0) return null;
      const best = records.find((r) => r.isbn13 === isbn13) ?? records[0];
      return toCandidate(best, isbn13);
    },

    async searchByEnsembleId(bnfEnsembleId: string, maxRecords = 250): Promise<GraphSeriesWork[]> {
      const cleanId = bnfEnsembleId.replace(/\D/g, '');
      if (!cleanId) return [];
      const cap = Math.max(1, Math.min(maxRecords, 400));
      const pageSize = Math.min(50, cap);
      const cql = `bib.ens2bib all "${cleanId}"`;

      const collected: ParsedMarcRecord[] = [];
      let startRecord = 1;
      let totalRecords = 0;

      while (startRecord <= cap) {
        const remaining = cap - startRecord + 1;
        const countForPage = Math.min(pageSize, remaining);
        const cacheKey = `bnf:ens:${cleanId}:s${startRecord}:n${countForPage}`;
        const page = await querySruPage(cql, countForPage, cacheKey, startRecord);
        if (page.rawRecordCount === 0) break;
        collected.push(...page.records);
        if (page.totalRecords > totalRecords) {
          totalRecords = page.totalRecords;
        }
        const fetchedUpTo = startRecord - 1 + page.rawRecordCount;
        // Arrêt immédiat si toute la série a été lue ou si le serveur/mock n'annonce pas de pages supplémentaires
        if (totalRecords <= fetchedUpTo || page.rawRecordCount < countForPage) {
          break;
        }
        startRecord += page.rawRecordCount;
      }

      return collected.filter((rec) => !isPressOrKioskOnlyRecord(rec)).map(toGraphWork);
    },

    async searchBySeriesName(
      seriesName: string,
      author?: string,
      maxRecords = 50,
      editionFilter?: string
    ): Promise<BnfSeriesDiscoveryResult> {
      const safeSeries = sanitizeBnfCqlTerm(seriesName);
      if (!safeSeries) return { works: [], discoveredEnsembleIds: [] };

      const normSeries = normalizeTextKey(safeSeries);
      const lastName = extractAuthorLastNameForQuery(author);
      const safeEdition = editionFilter ? sanitizeBnfCqlTerm(editionFilter) : '';
      const normEdition = safeEdition ? normalizeTextKey(safeEdition) : '';

      const parts = [`bib.title all "${safeSeries}"`];
      if (lastName) parts.push(`bib.author all "${lastName}"`);
      if (safeEdition) parts.push(`bib.anywhere all "${safeEdition}"`);
      parts.push('bib.doctype any "a"');
      const cql = parts.join(' and ');

      const records = await querySru(cql, maxRecords, `bnf:sername:${cql.toLowerCase()}:${maxRecords}`);
      const discoveredEnsembleIds = new Set<string>();
      const works: GraphSeriesWork[] = [];

      for (const rec of records) {
        if (isPressOrKioskOnlyRecord(rec)) continue;
        if (rec.ensembleSeriesName && isSpinOffSeriesExtension(seriesName, rec.ensembleSeriesName)) continue;
        const ensembleCompatible = Boolean(
          rec.ensembleSeriesName && isCompatibleSeriesName(rec.ensembleSeriesName, seriesName)
        );
        const recTitleNorm = normalizeTextKey(rec.title || '');
        const titleMatchesExactly =
          !rec.ensembleSeriesName &&
          Boolean(recTitleNorm && (recTitleNorm === normSeries || recTitleNorm.startsWith(`${normSeries} `)));
        const editionMatchesCollection = Boolean(
          normEdition &&
            allEditionTokensPresent(`${rec.collectionName ?? ''} ${rec.publisher ?? ''}`, safeEdition) &&
            recTitleNorm &&
            (recTitleNorm === normSeries || recTitleNorm.startsWith(`${normSeries} `) || recTitleNorm.includes(normSeries))
        );

        if (!ensembleCompatible && !titleMatchesExactly && !editionMatchesCollection) continue;

        if (rec.bnfEnsembleId && (ensembleCompatible || editionMatchesCollection)) {
          discoveredEnsembleIds.add(rec.bnfEnsembleId);
        }
        const graphWork = toGraphWork(rec);
        if (
          ensembleCompatible ||
          (titleMatchesExactly && (graphWork.volumeNumber !== null || Boolean(graphWork.volumeLabel))) ||
          (editionMatchesCollection && (graphWork.volumeNumber !== null || Boolean(graphWork.volumeLabel)))
        ) {
          works.push(graphWork);
        }
      }

      return {
        works,
        discoveredEnsembleIds: Array.from(discoveredEnsembleIds)
      };
    },

    async searchSeriesVolume(
      seriesName: string,
      volumeNumber: number,
      author?: string
    ): Promise<GraphSeriesWork[]> {
      const safeSeries = sanitizeBnfCqlTerm(seriesName);
      if (!safeSeries || !Number.isInteger(volumeNumber) || volumeNumber <= 0) return [];

      const lastName = extractAuthorLastNameForQuery(author);
      const cql = lastName
        ? `bib.title all "${safeSeries} ${volumeNumber}" and bib.author all "${lastName}" and bib.doctype any "a"`
        : `bib.title all "${safeSeries} ${volumeNumber}" and bib.doctype any "a"`;

      const records = await querySru(cql, 10, `bnf:servol:${cql.toLowerCase()}`);
      const targetVol = String(volumeNumber);
      const works: GraphSeriesWork[] = [];

      for (const rec of records) {
        if (isPressOrKioskOnlyRecord(rec)) continue;
        if (rec.ensembleVolumeNumber !== targetVol) continue;
        if (rec.ensembleSeriesName && isSpinOffSeriesExtension(seriesName, rec.ensembleSeriesName)) continue;
        const ensembleCompatible = Boolean(
          rec.ensembleSeriesName && isCompatibleSeriesName(rec.ensembleSeriesName, seriesName)
        );
        const normSeries = normalizeTextKey(safeSeries);
        const recTitleNorm = normalizeTextKey(rec.title || '');
        const titleMatches =
          !rec.ensembleSeriesName &&
          Boolean(recTitleNorm && (recTitleNorm === normSeries || recTitleNorm.startsWith(`${normSeries} `)));
        if (!ensembleCompatible && !titleMatches) continue;
        works.push(toGraphWork(rec));
      }

      return works;
    },

    async searchSeriesIntegrals(seriesName: string, maxRecords = 20): Promise<GraphSeriesWork[]> {
      const safeSeries = sanitizeBnfCqlTerm(seriesName);
      if (!safeSeries) return [];

      const baseKey = extractFranchiseBaseName(safeSeries).normalizedKey;
      const cql = `bib.title all "${safeSeries} intégrale" and bib.doctype any "a"`;
      const records = await querySru(cql, maxRecords, `bnf:serint:${baseKey}:${maxRecords}`);

      // Regrouper les rééditions d'une même intégrale (même n° d'intégrale ou même plage de tomes inclus) en 1 Œuvre abstraite
      const grouped = new Map<string, GraphSeriesWork>();

      for (const rec of records) {
        if (isPressOrKioskOnlyRecord(rec)) continue;
        // Exclut les éditions étrangères explicites (ex. "Marco Polo il Milione. Prima edizione integrale..." en italien)
        const recLang = (rec.language ?? '').trim().toLowerCase();
        if (recLang && recLang !== 'fr' && recLang !== 'fre') continue;

        const fullText = [rec.ensembleSeriesName ?? '', rec.title, rec.subtitle ?? '', rec.description ?? ''].join(' ');
        const hasIntegralWord = rec.isIntegralHint || /\bint[ée]grale\b/i.test(fullText);
        if (!hasIntegralWord) continue;

        const ensBase = rec.ensembleSeriesName ? extractFranchiseBaseName(rec.ensembleSeriesName).normalizedKey : '';
        const isUltraShortSeries = baseKey.length <= 2;
        const isShortSingleWordSeries = baseKey.split(' ').length === 1 && baseKey.length <= 5;
        let belongsToSeries: boolean;
        if (Boolean(ensBase) && ensBase === baseKey) {
          belongsToSeries = true;
        } else if (isUltraShortSeries) {
          // Séries à 1-2 lettres (ex. "X" de CLAMP) : exiger égalité stricte du nom de série ou du titre
          // afin d'éviter toute contamination par des préfixes à tiret ("X-O Manowar", "X-Factor").
          const normTitle = normalizeTextKey(rec.title);
          const normSeries = normalizeTextKey(rec.ensembleSeriesName ?? '');
          const rawTitleHyphenPrefix = new RegExp(`^${baseKey}[-‐–—]`, 'i').test(rec.title.trim());
          belongsToSeries = !rawTitleHyphenPrefix && (normSeries === baseKey || normTitle === baseKey);
        } else if (isShortSingleWordSeries) {
          // Pour les séries d'un seul mot court (ex. "Polo"), exiger que la série ou le titre DÉMARRE par ce mot
          // afin d'éviter les faux positifs partiels ("Marco Polo il Milione").
          const normTitle = normalizeTextKey(rec.title);
          const normSeries = normalizeTextKey(rec.ensembleSeriesName ?? '');
          belongsToSeries =
            normSeries === baseKey ||
            normSeries.startsWith(`${baseKey} `) ||
            normTitle === baseKey ||
            normTitle.startsWith(`${baseKey} `);
        } else {
          belongsToSeries =
            tokenOverlapRatio(safeSeries, `${rec.ensembleSeriesName ?? ''} ${rec.title} ${rec.subtitle ?? ''}`) >= 0.7;
        }
        if (!belongsToSeries) continue;

        const titleVols = extractIncludedVolumesFromTitle([rec.title, rec.subtitle ?? ''].join(' '));
        const notesVols = extractIncludedVolumesFromEditorialText(
          [rec.integralNotes ?? '', rec.description ?? ''].filter(Boolean).join(' ; ')
        );
        const parsedVols = notesVols.length > titleVols.length ? notesVols : titleVols;
        // Numéro d'intégrale (ex. "Intégrale 1", "Tome 2")
        const rawVol = rec.ensembleVolumeNumber;
        const volFromTitle = fullText.match(/\bint[ée]grale\s*(?:t\.?|tome|vol\.?|volume|n°|#)?\s*(\d{1,2})\b/i)?.[1];
        const volStr = rawVol && /^\d+$/.test(rawVol) ? rawVol : volFromTitle ?? null;
        const volNum = volStr ? parseInt(volStr, 10) : null;

        const dedupKey =
          parsedVols.length >= 2
            ? `range:${parsedVols.join(',')}`
            : volNum !== null
              ? `num:${volNum}`
              : `title:${normalizeTextKey(rec.title)}`;

        const existing = grouped.get(dedupKey);
        if (!existing) {
          grouped.set(dedupKey, {
            title: rec.title,
            volumeNumber: volNum,
            volumeLabel: volNum ? `Int. ${volNum}` : 'Intégrale',
            sortOrder: volNum ? 10000 + volNum : 10999,
            bnfEnsembleId: rec.bnfEnsembleId ?? null,
            authors: rec.authors,
            scriptwriters: rec.scriptwriters,
            illustrators: rec.illustrators,
            colorists: rec.colorists,
            isbn13s: rec.isbn13 ? [rec.isbn13] : [],
            editionRecords: rec.isbn13
              ? [
                  {
                    isbn13: rec.isbn13,
                    publisher: rec.publisher ?? null,
                    collectionName: rec.collectionName ?? null,
                    publishYear: rec.publishYear ?? null,
                    pageCount: rec.pageCount ?? null,
                    coverUrl: rec.bnfCoverUrl ?? null,
                    source: 'bnf'
                  }
                ]
              : [],
            publisher: rec.publisher ?? null,
            collectionName: rec.collectionName ?? null,
            publishYear: rec.publishYear ?? null,
            pageCount: rec.pageCount ?? null,
            language: rec.language ?? null,
            originalLanguage: rec.originalLanguage ?? null,
            deweyCode: rec.deweyCode ?? null,
            rawSubjects: rec.rawSubjects,
            coverUrl: rec.bnfCoverUrl ?? null,
            isHorsSerie: false,
            isIntegral: true,
            includedVolumes: parsedVols.length >= 2 ? parsedVols : [],
            contentKind: rec.contentKind,
            source: 'bnf'
          });
        } else {
          if (rec.isbn13 && !existing.isbn13s.includes(rec.isbn13)) existing.isbn13s.push(rec.isbn13);
          if (rec.isbn13) {
            existing.editionRecords ??= [];
            if (!existing.editionRecords.some((er) => er.isbn13 === rec.isbn13)) {
              existing.editionRecords.push({
                isbn13: rec.isbn13,
                publisher: rec.publisher ?? null,
                collectionName: rec.collectionName ?? null,
                publishYear: rec.publishYear ?? null,
                pageCount: rec.pageCount ?? null,
                coverUrl: rec.bnfCoverUrl ?? null,
                source: 'bnf'
              });
            }
          }
          if (!existing.coverUrl && rec.bnfCoverUrl) existing.coverUrl = rec.bnfCoverUrl;
          if ((!existing.includedVolumes || existing.includedVolumes.length === 0) && parsedVols.length >= 2) {
            existing.includedVolumes = parsedVols;
          }
        }
      }

      return Array.from(grouped.values()).slice(0, 15);
    },

    async sampleByCollectionName(collectionName: string, maxRecords = 10): Promise<CollectionSampleItem[]> {
      const safe = sanitizeBnfCqlTerm(collectionName);
      if (!safe) return [];
      const records = await querySru(
        `bib.title all "${safe}"`,
        maxRecords,
        `bnf:colsample:${safe.toLowerCase()}:${maxRecords}`
      );
      return records.map((rec) => ({
        title: rec.title,
        authors: rec.authors,
        volumeNumber: rec.collectionNumber ?? rec.ensembleVolumeNumber
      }));
    },

    async searchByTitleAndAuthor(title: string, author?: string, maxRecords = 10): Promise<SourceCandidateRecord[]> {
      const safeTitle = sanitizeBnfCqlTerm(title);
      const lastName = extractAuthorLastNameForQuery(author);
      if (!safeTitle && !lastName) return [];

      let cql: string;
      if (safeTitle && lastName) {
        cql = `bib.title all "${safeTitle}" and bib.author all "${lastName}" and bib.doctype any "a"`;
      } else if (safeTitle) {
        cql = `bib.title all "${safeTitle}" and bib.doctype any "a"`;
      } else {
        cql = `bib.author all "${lastName}" and bib.doctype any "a"`;
      }
      const records = await querySru(cql, maxRecords, `bnf:search:${cql.toLowerCase()}:${maxRecords}`);
      return records.filter((r) => !isPressOrKioskOnlyRecord(r)).map((r) => toCandidate(r, r.isbn13));
    },

    async searchAnywhere(query: string, maxRecords = 12): Promise<SourceCandidateRecord[]> {
      const safeQuery = sanitizeBnfCqlTerm(query);
      if (!safeQuery) return [];
      const cql = `bib.anywhere all "${safeQuery}" and bib.doctype any "a"`;
      const records = await querySru(cql, maxRecords, `bnf:anywhere:${safeQuery.toLowerCase()}:${maxRecords}`);
      return records.filter((r) => !isPressOrKioskOnlyRecord(r)).map((r) => toCandidate(r, r.isbn13));
    }
  };
}

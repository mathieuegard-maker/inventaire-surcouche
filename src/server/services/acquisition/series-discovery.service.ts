// src/server/services/acquisition/series-discovery.service.ts
// Étage 1B UNIFIÉ (« Tableau Comparatif inversé » pour les séries) :
// 1. Collecte locale SQLite d'abord (avec vraies `collection_name` et paginations des tomes & éditions),
// 2. Court-circuit local uniquement si correspondance exacte (média + collection/éditeur demandé si précisé),
// 3. Sinon collecte parallèle multi-sources en lecture seule (Wikidata + BnF multi-dossiers + BnF ciblée collection),
// 4. Clustering algorithmique par `(Média × Découpage éditorial × Unitaires vs Intégrales)` en réutilisant
//    `assessSeriesCutCompatibility` & `computeMedianPageCount` de l'Étage 3 (zéro liste d'éditeurs en dur),
// 5. Retourne des options riches + verdict explicite (`unambiguous` | `ambiguous_editions` | `unresolved`) pour arbitrage UX.

import { classifyBookMetadata } from '../../../shared/bibliographic/category-classifier';
import {
  allEditionTokensPresent,
  cleanTitle,
  extractFranchiseBaseName,
  isCompatibleSeriesName,
  isGenericVolumeTitle,
  matchesAuthorName,
  normalizeSeriesNumber,
  normalizeTextKey,
  seriesTokenOverlapRatio,
  tokenOverlapRatio
} from '../../../shared/bibliographic/text-normalize.util';
import type {
  BookMainCategory,
  OwnershipStatus,
  VoiceSeriesOption,
  VoiceSeriesVolumeOption
} from '../../../shared/types/domain.types';
import type { BibliographicConnectors, GraphSeriesWork, SourceCandidateRecord } from '../../connectors/types';
import type { BookRow, CatalogRepository, SeriesRow } from '../../repositories/catalog.repo';
import type { LibraryRepository } from '../../repositories/library.repo';
import { assessSeriesCutCompatibility, computeMedianPageCount } from './series-graph.service';

export interface SeriesDiscoveryQuery {
  seriesName: string;
  author?: string;
  publisher?: string;
  collection?: string;
  mediaFamily?: 'graphic' | 'prose' | 'neutral';
  wantsIntegral?: boolean;
  libraryId?: string;
  /** Si true, force l'exploration multi-sources même si une série locale existe déjà. */
  exploreAlternatives?: boolean;
  /** Plafond d'options retournées (défaut : 6). */
  limit?: number;
  /** Usage interne anti-boucle : autorise 1 rattrapage orthographique flou via Inventaire.io. */
  allowFuzzySpellingRetry?: boolean;
}

export interface SeriesDiscoveryResult {
  options: VoiceSeriesOption[];
  verdict: 'unambiguous' | 'ambiguous_editions' | 'unresolved';
  skippedExternalNetwork: boolean;
  warningMessage: string | null;
}

const NON_BOOK_VOLUME_RE =
  /\b(?:audiobook|audio\s*book|livre\s+audio|soundtrack|bande\s+originale|video\s+game|jeu\s+vid[ée]o|tv\s+series|television\s+series|film\s+series|podcast|box\s*set)\b/i;

const EXPLICIT_RECUT_TAG_RE =
  /\b(?:full\s*color|perfect(?:\s+[ée]dition)?|deluxe|kanzenban|nomad|urban\s+nomad|edition\s+double|double|prestige|collector|ultimate|absolute|compendium|bunko)\b/i;

const CLUB_PUBLISHER_RE =
  /\b(?:france\s+loisirs|le\s+grand\s+livre\s+du\s+mois|s[ée]lection\s+du\s+reader|books\s+on\s+demand|bod\b)\b/i;

const CYCLE_PREFIX_RE = /^(?:le\s+|la\s+|les\s+)?(?:cycle|s[ée]rie|saga|trilogie|chroniques?)\s+(?:de\s+la\s+|de\s+l['’]|des\s+|du\s+|d['’]|de\s+)/i;

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function classifyCategoryFamily(cat?: BookMainCategory | null): 'graphic' | 'prose' | 'neutral' {
  if (!cat || cat === 'Autre' || cat === 'Jeunesse') return 'neutral';
  if (cat === 'BD' || cat === 'Manga' || cat === 'Comics') return 'graphic';
  if (cat === 'Roman' || cat === 'Essai' || cat === 'Poésie / Théâtre') return 'prose';
  return 'neutral';
}

function normalizeVolumeKey(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const norm = normalizeSeriesNumber(String(raw));
  if (norm) return norm;
  return String(raw).trim().toLowerCase();
}

function sortVolumes(volumes: VoiceSeriesVolumeOption[]): VoiceSeriesVolumeOption[] {
  return [...volumes].sort((a, b) => {
    if (Boolean(a.isHorsSerie) !== Boolean(b.isHorsSerie)) return a.isHorsSerie ? 1 : -1;
    const na = a.volumeNumber ?? 999_999;
    const nb = b.volumeNumber ?? 999_999;
    if (na !== nb) return na - nb;
    return a.volumeLabel.localeCompare(b.volumeLabel, 'fr', { numeric: true });
  });
}

function stripCyclePrefix(raw: string): string {
  return raw.trim().replace(CYCLE_PREFIX_RE, '').trim();
}

function hasExplicitMediaSignal(w: GraphSeriesWork): boolean {
  return Boolean(
    w.contentKind ||
      w.publisher?.trim() ||
      w.collectionName?.trim() ||
      w.deweyCode?.trim() ||
      (w.rawSubjects && w.rawSubjects.length > 0) ||
      w.originalLanguage?.trim().toLowerCase() === 'ja'
  );
}

function ownershipStatusPriority(status: OwnershipStatus): number {
  if (status === 'owned') return 3;
  if (status === 'wish') return 2;
  return 1;
}

function extractPublishYearNum(raw: string | null | undefined): number {
  if (!raw) return 0;
  const m = String(raw).match(/\b(19\d{2}|20\d{2})\b/);
  return m ? parseInt(m[1], 10) : 0;
}

function mergeFallbackIsbnList(
  primary: string | null | undefined,
  ...candidates: Array<string | null | undefined | readonly string[]>
): string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  if (primary) seen.add(primary);
  for (const item of candidates) {
    if (!item) continue;
    const list = Array.isArray(item) ? item : [item];
    for (const raw of list) {
      if (!raw || seen.has(raw)) continue;
      seen.add(raw);
      out.push(raw);
      if (out.length >= 3) return out;
    }
  }
  return out.length > 0 ? out : undefined;
}

function inferWorksMediaFamily(
  works: GraphSeriesWork[],
  fallback: 'graphic' | 'prose' | 'neutral'
): 'graphic' | 'prose' | 'neutral' {
  let graphic = 0;
  let prose = 0;
  for (const w of works) {
    if (w.contentKind === 'illustrated') {
      graphic += 2;
      continue;
    }
    if (w.contentKind === 'text_only') {
      prose += 2;
      continue;
    }
    // Ne pas classifier un squelette Wikidata sans éditeur/collection/Dewey/sujets (sinon fallback 'Roman' erroné)
    if (!hasExplicitMediaSignal(w)) continue;
    const cls = classifyBookMetadata({
      title: w.title,
      publisher: w.publisher ?? undefined,
      collection: w.collectionName ?? undefined,
      deweyCode: w.deweyCode ?? undefined,
      rawSubjects: w.rawSubjects,
      originalLanguage: w.originalLanguage ?? undefined
    });
    const fam = classifyCategoryFamily(cls.mainCategory);
    if (fam === 'graphic') graphic++;
    else if (fam === 'prose') prose++;
  }
  if (graphic > prose) return 'graphic';
  if (prose > graphic) return 'prose';
  return fallback;
}

function inferWorksMediaLabel(works: GraphSeriesWork[], family: 'graphic' | 'prose' | 'neutral'): string | null {
  const counts = new Map<string, number>();
  for (const w of works) {
    if (!hasExplicitMediaSignal(w)) continue;
    const cls = classifyBookMetadata({
      title: w.title,
      publisher: w.publisher ?? undefined,
      collection: w.collectionName ?? undefined,
      deweyCode: w.deweyCode ?? undefined,
      rawSubjects: w.rawSubjects,
      contentKind: w.contentKind,
      originalLanguage: w.originalLanguage ?? undefined
    });
    if (cls.mainCategory && cls.mainCategory !== 'Autre') {
      counts.set(cls.mainCategory, (counts.get(cls.mainCategory) ?? 0) + 1);
    }
  }
  const top = Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0];
  if (top) return top;
  if (family === 'prose') return 'Roman';
  if (family === 'graphic') return 'BD / Comics / Manga';
  return null;
}

function extractDistinctCollection(collectionName: string | null | undefined, seriesName: string): string | null {
  const trimmed = collectionName?.trim() || '';
  if (!trimmed) return null;
  if (isCompatibleSeriesName(trimmed, seriesName)) return null;
  return trimmed;
}

function extractRecutTagsFromStrings(values: Array<string | null | undefined>): Set<string> {
  const tags = new Set<string>();
  for (const v of values) {
    if (!v) continue;
    const matches = v.match(new RegExp(EXPLICIT_RECUT_TAG_RE.source, 'gi'));
    if (matches) {
      for (const m of matches) tags.add(normalizeTextKey(m));
    }
  }
  return tags;
}

/**
 * Règle logique stricte de compatibilité d'édition / collection :
 * - Si une COLLECTION précise est demandée (ex. "Urban Nomad"), le candidat DOIT porter cette collection
 *   (un match sur le seul éditeur "Urban Comics" ne suffit PAS !).
 * - Si seul un ÉDITEUR est demandé (ex. "Pocket"), un match sur éditeur ou collection suffit.
 */
export function matchesSeriesEditionConstraint(
  meta: {
    publisher?: string | null;
    collectionName?: string | null;
    collectionNames?: string[];
    editionSignature?: string | null;
    canonicalName?: string | null;
  },
  requestedPublisher?: string,
  requestedCollection?: string
): boolean {
  const normPub = normalizeTextKey(requestedPublisher || '');
  const normCol = normalizeTextKey(requestedCollection || '');
  const effectivePub = normPub.length >= 2 && normPub !== 'poche' ? normPub : '';
  const effectiveCol = normCol.length >= 2 && normCol !== 'poche' ? normCol : '';

  if (!effectivePub && !effectiveCol) return true;

  const baseCols = [meta.collectionName || '', ...(meta.collectionNames ?? [])]
    .map((s) => s.trim())
    .filter(Boolean);
  const pubRaw = meta.publisher?.trim() || '';
  const pubNorm = normalizeTextKey(pubRaw);
  const colCandidates = [
    ...baseCols,
    // Permet à "Urban Nomad" de matcher publisher="Urban comics" + collectionName="Nomad"
    // sans jamais matcher publisher="Urban comics" + collectionName=null ou "Vertigo essentiels"
    ...(pubRaw ? baseCols.map((c) => `${pubRaw} ${c}`) : []),
    meta.editionSignature || '',
    meta.canonicalName || ''
  ].filter(Boolean);

  if (effectiveCol && requestedCollection) {
    // Exigence stricte tous-jetons sur la collection demandée (ex. "Urban Nomad" -> "Urban comics nomad")
    return colCandidates.some((item) => allEditionTokensPresent(item, requestedCollection));
  }

  // Seul l'éditeur est précisé : peut figurer dans publisher, collectionName ou editionSignature
  return (
    (Boolean(pubNorm) &&
      (allEditionTokensPresent(pubRaw, requestedPublisher!) ||
        (pubNorm.length >= 4 && effectivePub.includes(pubNorm)))) ||
    colCandidates.some((item) => allEditionTokensPresent(item, requestedPublisher!))
  );
}

function extractVolumeNumberFromCandidate(rec: SourceCandidateRecord): { volNum: number | null; volLabel: string | null } {
  let raw = '';
  if (rec.hasStructuredEnsembleVolume && rec.volumeNumber) {
    raw = rec.volumeNumber;
  } else if (rec.volumeNumber && rec.volumeNumber !== rec.collectionNumber) {
    raw = rec.volumeNumber;
  } else {
    const candColNum = rec.collectionNumber || rec.volumeNumber || '';
    const numOnly = /^\d+$/.test(candColNum.trim()) ? parseInt(candColNum.trim(), 10) : null;
    const incompatibleCol = Boolean(
      rec.seriesName && rec.collectionName && !isCompatibleSeriesName(rec.collectionName, rec.seriesName)
    );
    if (candColNum && (numOnly === null || numOnly <= 150) && !incompatibleCol) {
      raw = candColNum;
    }
  }
  const norm = normalizeSeriesNumber(raw);
  if (norm && /^\d+$/.test(norm)) {
    return { volNum: parseInt(norm, 10), volLabel: norm };
  }
  const titleMatch = `${rec.title ?? ''} ${rec.subtitle ?? ''}`.match(
    /\b(?:tome|vol\.?|volume|livre|t\.?)\s*(\d{1,3})\b/i
  );
  if (titleMatch) {
    const n = parseInt(titleMatch[1], 10);
    if (Number.isFinite(n) && n > 0 && n <= 300) {
      return { volNum: n, volLabel: String(n) };
    }
  }
  return { volNum: null, volLabel: norm || null };
}

function candidateToGraphWork(rec: SourceCandidateRecord): GraphSeriesWork {
  const { volNum, volLabel } = extractVolumeNumberFromCandidate(rec);
  const isIntegral =
    Boolean(rec.isIntegralHint) || /\b(?:int[ée]grale|coffret|omnibus|compendium)\b/i.test(`${rec.title ?? ''} ${rec.subtitle ?? ''}`);
  return {
    title: rec.title ?? '',
    volumeNumber: volNum,
    volumeLabel: volLabel,
    hasStructuredEnsembleVolume: rec.hasStructuredEnsembleVolume,
    sortOrder: volNum,
    bnfEnsembleId: rec.bnfEnsembleId ?? null,
    authors: rec.authors,
    scriptwriters: rec.scriptwriters,
    illustrators: rec.illustrators,
    colorists: rec.colorists,
    isbn13s: rec.isbn13 ? [rec.isbn13] : [],
    publisher: rec.publisher ?? null,
    collectionName: rec.collectionName ?? null,
    publishYear: rec.publishYear ?? null,
    pageCount: rec.pageCount ?? null,
    language: rec.language ?? null,
    originalLanguage: rec.originalLanguage ?? null,
    deweyCode: rec.deweyCode ?? null,
    rawSubjects: rec.rawSubjects,
    coverUrl: rec.coverUrl ?? null,
    isIntegral,
    contentKind: rec.contentKind,
    source: rec.source
  };
}

function buildSampleTitles(volumes: VoiceSeriesVolumeOption[], seriesName: string): string[] {
  const out: string[] = [];
  for (const v of volumes) {
    if (v.isHorsSerie) continue;
    const ct = cleanTitle(v.title);
    if (!ct || isGenericVolumeTitle(ct, seriesName)) continue;
    const label = v.volumeLabel ? `${v.volumeLabel} · ${ct}` : ct;
    if (!out.includes(label)) out.push(label);
    if (out.length >= 3) break;
  }
  return out;
}

interface ExternalCluster {
  id: string;
  canonicalName: string;
  mediaFamily: 'graphic' | 'prose' | 'neutral';
  isIntegralGroup: boolean;
  wikidataQid: string | null;
  source: 'wikidata' | 'bnf';
  works: GraphSeriesWork[];
  publishers: Set<string>;
  collections: Set<string>;
  recutTags: Set<string>;
}

export class SeriesDiscoveryService {
  private readonly connectors: BibliographicConnectors;
  private readonly catalogRepo: CatalogRepository;
  private readonly libraryRepo?: LibraryRepository;

  constructor(deps: {
    connectors: BibliographicConnectors;
    catalogRepo: CatalogRepository;
    libraryRepo?: LibraryRepository;
  }) {
    this.connectors = deps.connectors;
    this.catalogRepo = deps.catalogRepo;
    this.libraryRepo = deps.libraryRepo;
  }

  private lookupHouseholdStatus(libraryId?: string, bookId?: string | null, isbn13?: string | null): OwnershipStatus {
    if (!libraryId || !this.libraryRepo) return 'none';
    if (bookId) {
      const lib = this.libraryRepo.findLibraryBook(libraryId, bookId);
      if (lib && !lib.deleted_at) return lib.status;
    }
    if (isbn13) {
      const book = this.catalogRepo.findBookByIsbn13(isbn13);
      if (book) {
        const lib = this.libraryRepo.findLibraryBook(libraryId, book.id);
        if (lib && !lib.deleted_at) return lib.status;
      }
    }
    return 'none';
  }

  private buildLocalSeriesOptions(
    sRow: SeriesRow,
    seriesQueryName: string,
    libraryId?: string,
    requestedPub?: string,
    requestedCol?: string
  ): { unitaryOption: VoiceSeriesOption | null; integralOption: VoiceSeriesOption | null } {
    const books = this.catalogRepo.listBooksBySeriesId(sRow.id, libraryId);
    const unitary = books.filter((b) => b.is_integral === 0);
    const integrals = books.filter((b) => b.is_integral === 1);

    const buildFromBooks = (subset: BookRow[], isIntegralGroup: boolean): VoiceSeriesOption | null => {
      if (subset.length === 0) return null;

      const volumesByKey = new Map<string, VoiceSeriesVolumeOption>();
      const collectionSet = new Set<string>();
      const publisherCounts = new Map<string, number>();
      const authorCounts = new Map<string, number>();
      const categoryCounts = new Map<BookMainCategory, number>();
      const pageItems: Array<{ pageCount: number | null; isIntegral: boolean; isHorsSerie: boolean }> = [];

      for (const b of subset) {
        for (const a of parseJsonStringArray(b.authors_json)) {
          const trimmed = a.trim();
          if (trimmed) authorCounts.set(trimmed, (authorCounts.get(trimmed) ?? 0) + 1);
        }
        const eds = this.catalogRepo.listEditionsByBookId(b.id);
        const sortedEdIsbns = [...eds]
          .sort((a, c) => extractPublishYearNum(c.publish_year) - extractPublishYearNum(a.publish_year))
          .map((e) => e.isbn13)
          .filter(Boolean);
        const primaryIsbn = sortedEdIsbns[0] ?? null;
        const volNum = b.volume_number;
        const volLabel = (b.volume_label || (volNum !== null ? String(volNum) : b.title)).trim();
        const dedupeKey = `${isIntegralGroup ? 'int' : b.is_hors_serie ? 'hs' : 'u'}:${normalizeVolumeKey(volNum ?? volLabel)}:${isIntegralGroup ? normalizeTextKey(b.title) : ''}`;

        const colBook = extractDistinctCollection(b.collection_name, sRow.canonical_name);
        if (colBook) collectionSet.add(colBook);
        for (const ed of eds) {
          const colEd = extractDistinctCollection(ed.collection_name, sRow.canonical_name);
          if (colEd) collectionSet.add(colEd);
          if (ed.publisher) publisherCounts.set(ed.publisher, (publisherCounts.get(ed.publisher) ?? 0) + 1);
        }
        if (b.publisher) publisherCounts.set(b.publisher, (publisherCounts.get(b.publisher) ?? 0) + 2);
        if (b.main_category && b.main_category !== 'Autre') {
          categoryCounts.set(b.main_category, (categoryCounts.get(b.main_category) ?? 0) + 1);
        }
        pageItems.push({
          pageCount: b.page_count,
          isIntegral: b.is_integral === 1,
          isHorsSerie: b.is_hors_serie === 1
        });

        const candStatus = this.lookupHouseholdStatus(libraryId, b.id, primaryIsbn);
        const candCoverUrl = b.cover_key ? `/api/covers/${b.cover_key}` : null;
        const candFallbacks = mergeFallbackIsbnList(primaryIsbn, sortedEdIsbns.slice(1));
        const candVol: VoiceSeriesVolumeOption = {
          volumeNumber: volNum,
          volumeLabel: volLabel,
          title: b.title,
          bookId: b.id,
          isbn13: primaryIsbn,
          ...(candFallbacks ? { fallbackIsbns: candFallbacks } : {}),
          coverUrl: candCoverUrl,
          alreadyStatus: candStatus,
          isHorsSerie: b.is_hors_serie === 1,
          isIntegral: b.is_integral === 1,
          includedVolumes: b.is_integral === 1 ? parseJsonStringArray(b.included_volumes_json) : undefined,
          source: 'local'
        };

        const existing = volumesByKey.get(dedupeKey);
        if (!existing) {
          volumesByKey.set(dedupeKey, candVol);
          continue;
        }

        // En cas de doublon local sur le même numéro de tome (ex. T.1 générique non possédé + T.1 distinctif possédé),
        // prioriser strictement : statut foyer (owned > wish > none), puis titre distinctif, puis présence de couverture.
        const existingPrio = ownershipStatusPriority(existing.alreadyStatus);
        const candPrio = ownershipStatusPriority(candVol.alreadyStatus);
        const existingDistinct = !isGenericVolumeTitle(existing.title, sRow.canonical_name);
        const candDistinct = !isGenericVolumeTitle(candVol.title, sRow.canonical_name);
        const candWins =
          candPrio > existingPrio ||
          (candPrio === existingPrio && candDistinct && !existingDistinct) ||
          (candPrio === existingPrio && candDistinct === existingDistinct && Boolean(candVol.coverUrl) && !existing.coverUrl);

        if (candWins) {
          const mergedIsbn = candVol.isbn13 ?? existing.isbn13 ?? null;
          const mergedFallbacks = mergeFallbackIsbnList(
            mergedIsbn,
            candVol.fallbackIsbns,
            existing.isbn13,
            existing.fallbackIsbns
          );
          volumesByKey.set(dedupeKey, {
            ...candVol,
            isbn13: mergedIsbn,
            ...(mergedFallbacks ? { fallbackIsbns: mergedFallbacks } : {}),
            coverUrl: candVol.coverUrl ?? existing.coverUrl ?? null
          });
        } else {
          if (!existing.isbn13 && candVol.isbn13) existing.isbn13 = candVol.isbn13;
          if (!existing.coverUrl && candVol.coverUrl) existing.coverUrl = candVol.coverUrl;
          if (!existingDistinct && candDistinct) existing.title = candVol.title;
          const mergedFallbacks = mergeFallbackIsbnList(
            existing.isbn13,
            existing.fallbackIsbns,
            candVol.isbn13,
            candVol.fallbackIsbns
          );
          if (mergedFallbacks) existing.fallbackIsbns = mergedFallbacks;
        }
      }

      const sorted = sortVolumes(Array.from(volumesByKey.values()));
      const coverVol = sorted.find((v) => !v.isHorsSerie && v.coverUrl) ?? sorted.find((v) => v.coverUrl);
      const dominantPub =
        Array.from(publisherCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      const collectionNames = Array.from(collectionSet);
      const primaryCol = collectionNames[0] ?? (sRow.edition_signature || null);
      const dominantCat = Array.from(categoryCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      const mediaFamily = dominantCat ? classifyCategoryFamily(dominantCat) : 'neutral';
      const medianPageCount = computeMedianPageCount(pageItems);

      const matchesRequestedEdition = matchesSeriesEditionConstraint(
        {
          publisher: dominantPub,
          collectionName: primaryCol,
          collectionNames,
          editionSignature: sRow.edition_signature || null,
          canonicalName: sRow.canonical_name
        },
        requestedPub,
        requestedCol
      );

      const rankedAuthors =
        authorCounts.size > 0
          ? Array.from(authorCounts.entries())
              .sort((a, b) => b[1] - a[1])
              .map(([name]) => name)
              .slice(0, 8)
          : parseJsonStringArray(sRow.primary_authors_json).slice(0, 8);

      return {
        id: isIntegralGroup ? `local-int:${sRow.id}` : `local:${sRow.id}`,
        seriesId: sRow.id,
        canonicalName: sRow.canonical_name,
        editionSignature: isIntegralGroup
          ? `Intégrales${dominantPub ? ` · ${dominantPub}` : ''}`
          : sRow.edition_signature || primaryCol || null,
        mediaFamily,
        mediaLabel: dominantCat ?? (mediaFamily === 'prose' ? 'Roman' : mediaFamily === 'graphic' ? 'BD / Comics' : null),
        authors: rankedAuthors,
        publisher: dominantPub,
        collectionName: primaryCol,
        collectionNames,
        medianPageCount,
        isIntegralGroup,
        sampleTitles: buildSampleTitles(sorted, sRow.canonical_name || seriesQueryName),
        matchesRequestedEdition,
        wikidataQid: sRow.wikidata_qid,
        coverUrl: coverVol?.coverUrl ?? null,
        volumes: sorted,
        source: 'local'
      };
    };

    return {
      unitaryOption: buildFromBooks(unitary, false),
      integralOption: integrals.length > 0 ? buildFromBooks(integrals, true) : null
    };
  }

  private clusterToVoiceOption(
    cluster: ExternalCluster,
    seriesQueryName: string,
    libraryId?: string,
    requestedPub?: string,
    requestedCol?: string,
    hasExplicitEditionPref = false
  ): VoiceSeriesOption | null {
    const byVolKey = new Map<string, VoiceSeriesVolumeOption>();
    const isbnYearsByKey = new Map<string, Map<string, number>>();
    const authorsSet = new Set<string>();
    const normSeries = normalizeTextKey(cluster.canonicalName);

    const recordWorkIsbns = (key: string, isbns: string[] | undefined, publishYear: string | null | undefined) => {
      if (!isbns || isbns.length === 0) return;
      let yearMap = isbnYearsByKey.get(key);
      if (!yearMap) {
        yearMap = new Map<string, number>();
        isbnYearsByKey.set(key, yearMap);
      }
      const yr = extractPublishYearNum(publishYear);
      for (const isbn of isbns) {
        const clean = isbn.trim();
        if (!clean) continue;
        const prev = yearMap.get(clean) ?? -1;
        if (yr > prev) yearMap.set(clean, yr);
      }
    };

    for (const w of cluster.works) {
      for (const a of w.authors ?? []) {
        if (a.trim()) authorsSet.add(a.trim());
      }
      const volNum = typeof w.volumeNumber === 'number' && Number.isFinite(w.volumeNumber) ? w.volumeNumber : null;
      const cleanT = cleanTitle(w.title);
      if (!cleanT || NON_BOOK_VOLUME_RE.test(cleanT)) continue;
      const volLabel = (w.volumeLabel || (volNum !== null ? String(volNum) : cleanT)).trim();
      const key = cluster.isIntegralGroup
        ? `int:${normalizeVolumeKey(volNum ?? volLabel)}:${normalizeTextKey(cleanT)}`
        : `${w.isHorsSerie ? 'hs' : 'u'}:${normalizeVolumeKey(volNum ?? volLabel)}`;
      if (!key) continue;

      recordWorkIsbns(key, w.isbn13s, w.publishYear);
      const primaryIsbn = w.isbn13s?.[0] ?? null;
      let localMatch: BookRow | null = null;
      for (const candIsbn of w.isbn13s ?? []) {
        const hit = this.catalogRepo.findBookByIsbn13(candIsbn);
        if (hit) {
          localMatch = hit;
          break;
        }
      }

      // Rapprochement local par titre si aucun éditeur/collection distinct n'est exigé
      if (!localMatch && !hasExplicitEditionPref && !cluster.isIntegralGroup) {
        const localCandidates = this.catalogRepo.searchLocalCatalog({
          titleNorm: normalizeTextKey(cleanT),
          seriesNorm: normSeries,
          volumeNumber: volNum,
          viewerLibraryId: libraryId,
          limit: 5
        });
        localMatch =
          localCandidates.books.find((b) => {
            if (b.is_integral === 1) return false;
            if (volNum !== null && b.volume_number !== null && b.volume_number !== volNum) return false;
            const fam = classifyCategoryFamily(b.main_category);
            if (cluster.mediaFamily !== 'neutral' && fam !== 'neutral' && fam !== cluster.mediaFamily) return false;
            return (
              normalizeTextKey(cleanTitle(b.title)) === normalizeTextKey(cleanT) ||
              tokenOverlapRatio(b.title, cleanT) >= 0.75
            );
          }) ?? null;
      }

      const candStatus = this.lookupHouseholdStatus(libraryId, localMatch?.id ?? null, primaryIsbn);
      const existing = byVolKey.get(key);
      if (existing) {
        if (!existing.isbn13 && primaryIsbn) existing.isbn13 = primaryIsbn;
        if (ownershipStatusPriority(candStatus) > ownershipStatusPriority(existing.alreadyStatus)) {
          existing.alreadyStatus = candStatus;
          if (localMatch) existing.bookId = localMatch.id;
        } else if (!existing.bookId && localMatch) {
          existing.bookId = localMatch.id;
        }
        if (localMatch?.cover_key && !existing.coverUrl?.startsWith('/api/covers/')) {
          existing.coverUrl = `/api/covers/${localMatch.cover_key}`;
        } else if (!existing.coverUrl && w.coverUrl) {
          existing.coverUrl = w.coverUrl;
        }
        // Préférer un titre distinctif à un titre générique ("Fables" -> "Légendes en exil")
        if (isGenericVolumeTitle(existing.title, cluster.canonicalName) && !isGenericVolumeTitle(cleanT, cluster.canonicalName)) {
          existing.title = cleanT;
        }
        continue;
      }

      byVolKey.set(key, {
        volumeNumber: volNum,
        volumeLabel: volLabel,
        title: cleanT,
        bookId: localMatch?.id ?? null,
        isbn13: primaryIsbn,
        coverUrl: localMatch?.cover_key ? `/api/covers/${localMatch.cover_key}` : (w.coverUrl ?? null),
        alreadyStatus: candStatus,
        isHorsSerie: Boolean(w.isHorsSerie),
        isIntegral: cluster.isIntegralGroup || Boolean(w.isIntegral),
        includedVolumes: w.includedVolumes && w.includedVolumes.length > 0 ? w.includedVolumes : undefined,
        source: localMatch ? 'local' : cluster.source
      });
    }

    // Prioriser l'ISBN de l'édition la plus récente (meilleure disponibilité des couvertures CDN)
    // et conserver jusqu'à 3 ISBNs de repli pour le chargement progressif des aperçus.
    for (const [key, vol] of byVolKey.entries()) {
      const yearMap = isbnYearsByKey.get(key);
      if (!yearMap || yearMap.size === 0) continue;
      const rankedIsbns = Array.from(yearMap.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([isbn]) => isbn);
      vol.isbn13 = rankedIsbns[0] ?? vol.isbn13 ?? null;
      const fallbacks = mergeFallbackIsbnList(vol.isbn13, rankedIsbns.slice(1));
      if (fallbacks) vol.fallbackIsbns = fallbacks;
    }

    const sorted = sortVolumes(Array.from(byVolKey.values()));
    if (sorted.length === 0) return null;

    const coverVol = sorted.find((v) => !v.isHorsSerie && v.coverUrl) ?? sorted.find((v) => v.coverUrl);
    const publishers = Array.from(cluster.publishers);
    const collectionNames = Array.from(cluster.collections);
    const primaryPub = publishers[0] ?? null;
    const primaryCol = collectionNames[0] ?? null;
    const medianPageCount = computeMedianPageCount(cluster.works);
    const mediaLabel = inferWorksMediaLabel(cluster.works, cluster.mediaFamily);
    const editionSignature = cluster.isIntegralGroup
      ? `Intégrales${primaryCol ? ` · ${primaryCol}` : primaryPub ? ` · ${primaryPub}` : ''}`
      : primaryCol || (publishers.length === 1 ? primaryPub : null);

    const matchesRequestedEdition = matchesSeriesEditionConstraint(
      {
        publisher: primaryPub,
        collectionName: primaryCol,
        collectionNames,
        editionSignature,
        canonicalName: cluster.canonicalName
      },
      requestedPub,
      requestedCol
    );

    return {
      id: cluster.id,
      seriesId: null,
      canonicalName: cluster.canonicalName,
      editionSignature,
      mediaFamily: cluster.mediaFamily,
      mediaLabel,
      authors: Array.from(authorsSet).slice(0, 4),
      publisher: primaryPub,
      collectionName: primaryCol,
      collectionNames,
      medianPageCount,
      isIntegralGroup: cluster.isIntegralGroup,
      sampleTitles: buildSampleTitles(sorted, cluster.canonicalName || seriesQueryName),
      matchesRequestedEdition,
      wikidataQid: cluster.wikidataQid,
      coverUrl: coverVol?.coverUrl ?? null,
      volumes: sorted,
      source: cluster.source
    };
  }

  /**
   * Découvre tous les découpages / éditions / médias pertinents d'une série (lecture seule, zéro écriture DB)
   * afin que l'utilisateur puisse arbitrer clairement dans les cas multi-éditions.
   */
  async discoverSeries(query: SeriesDiscoveryQuery): Promise<SeriesDiscoveryResult> {
    const cleanSeriesName =
      extractFranchiseBaseName(stripCyclePrefix(query.seriesName)).baseName || query.seriesName.trim();
    const normSeries = normalizeTextKey(cleanSeriesName);
    if (!normSeries) {
      return { options: [], verdict: 'unresolved', skippedExternalNetwork: true, warningMessage: null };
    }

    const requestedFamily = query.mediaFamily ?? 'neutral';
    const requestedPub = query.publisher?.trim() || undefined;
    const requestedCol = query.collection?.trim() || undefined;
    const normReqPub = normalizeTextKey(requestedPub || '');
    const normReqCol = normalizeTextKey(requestedCol || '');
    const hasExplicitPub = normReqPub.length >= 2 && normReqPub !== 'poche';
    const hasExplicitCol = normReqCol.length >= 2 && normReqCol !== 'poche';
    const hasExplicitEditionPref = hasExplicitPub || hasExplicitCol;
    const wantsIntegral = Boolean(query.wantsIntegral);
    const maxLimit = Math.max(1, Math.min(8, query.limit ?? 6));

    // =========================================================================
    // 1. COLLECTE LOCALE SQLITE (0 ms) — tous les découpages déjà connus en base
    // =========================================================================
    const localSearch = this.catalogRepo.searchLocalCatalog({
      seriesNorm: normSeries,
      viewerLibraryId: query.libraryId,
      limit: 25
    });
    const byAlias = this.catalogRepo.findSeriesByAliasOrName(normSeries);
    const seenLocalIds = new Set<string>();
    const allLocalSeriesRows: SeriesRow[] = [];
    for (const s of [...localSearch.series, ...byAlias]) {
      if (seenLocalIds.has(s.id)) continue;
      seenLocalIds.add(s.id);
      const sBase = extractFranchiseBaseName(stripCyclePrefix(s.canonical_name)).normalizedKey;
      const sRaw = extractFranchiseBaseName(s.canonical_name).normalizedKey;
      if (
        sBase === normSeries ||
        sRaw === normSeries ||
        isCompatibleSeriesName(cleanSeriesName, s.canonical_name) ||
        seriesTokenOverlapRatio(cleanSeriesName, s.canonical_name) >= 0.7
      ) {
        allLocalSeriesRows.push(s);
      }
    }

    const localUnitaryOptions: VoiceSeriesOption[] = [];
    const localIntegralOptions: VoiceSeriesOption[] = [];
    const localExpandedIds = new Set<string>();

    for (const sRow of allLocalSeriesRows) {
      const built = this.buildLocalSeriesOptions(sRow, cleanSeriesName, query.libraryId, requestedPub, requestedCol);
      if (built.unitaryOption) {
        if (sRow.is_complete_expanded === 1) localExpandedIds.add(built.unitaryOption.id);
        localUnitaryOptions.push(built.unitaryOption);
      }
      if (built.integralOption) {
        localIntegralOptions.push(built.integralOption);
      }
    }

    const matchingLocalUnitary = localUnitaryOptions.filter(
      (opt) =>
        (requestedFamily === 'neutral' || opt.mediaFamily === 'neutral' || opt.mediaFamily === requestedFamily) &&
        (!hasExplicitEditionPref || Boolean(opt.matchesRequestedEdition)) &&
        (localExpandedIds.has(opt.id) || opt.volumes.length >= 4)
    );

    const matchingLocalIntegral = wantsIntegral
      ? localIntegralOptions.filter(
          (opt) =>
            (requestedFamily === 'neutral' || opt.mediaFamily === 'neutral' || opt.mediaFamily === requestedFamily) &&
            (!hasExplicitEditionPref || Boolean(opt.matchesRequestedEdition))
        )
      : [];

    // Court-circuit local si la base couvre déjà proprement la demande (0 appel réseau !)
    const canShortCircuitLocal =
      !query.exploreAlternatives &&
      ((wantsIntegral && matchingLocalIntegral.length > 0) || (!wantsIntegral && matchingLocalUnitary.length > 0));

    if (canShortCircuitLocal) {
      const localPool = [...localUnitaryOptions, ...(wantsIntegral ? localIntegralOptions : [])];
      localPool.sort((a, b) => {
        if (hasExplicitEditionPref) {
          const ea = a.matchesRequestedEdition ? 1 : 0;
          const eb = b.matchesRequestedEdition ? 1 : 0;
          if (ea !== eb) return eb - ea;
        }
        if (Boolean(a.isIntegralGroup) !== Boolean(b.isIntegralGroup)) {
          return wantsIntegral ? (a.isIntegralGroup ? -1 : 1) : a.isIntegralGroup ? 1 : -1;
        }
        const famScore = (o: VoiceSeriesOption) =>
          requestedFamily === 'neutral' ? 0 : o.mediaFamily === requestedFamily ? 2 : o.mediaFamily === 'neutral' ? 1 : 0;
        const fd = famScore(b) - famScore(a);
        if (fd !== 0) return fd;
        return b.volumes.length - a.volumes.length;
      });
      const top = localPool.slice(0, maxLimit);
      return {
        options: top,
        verdict: top.length > 1 ? 'ambiguous_editions' : 'unambiguous',
        skippedExternalNetwork: true,
        warningMessage: null
      };
    }

    // =========================================================================
    // 2. COLLECTE PARALLÈLE MULTI-SOURCES (Tableau Comparatif inversé — lecture seule)
    // =========================================================================
    const targetedEditionFilter = hasExplicitCol ? requestedCol : hasExplicitPub ? requestedPub : undefined;

    const [wdSettled, bnfGenSettled, bnfTargetedSettled] = await Promise.allSettled([
      // Source A : Graphe Wikidata (jusqu'à 2 Q-IDs, ou 3 si média neutre pour capter Roman + BD)
      (async (): Promise<Array<{ qid: string; works: GraphSeriesWork[] }>> => {
        const qids = this.connectors.wikidata.searchSeriesQids
          ? await this.connectors.wikidata.searchSeriesQids(cleanSeriesName, requestedFamily, query.author)
          : this.connectors.wikidata.searchSeriesQid
            ? [await this.connectors.wikidata.searchSeriesQid(cleanSeriesName)].filter((x): x is string => Boolean(x))
            : [];
        const limitQids = requestedFamily === 'neutral' ? 3 : 2;
        const fetched = await Promise.allSettled(
          qids.slice(0, limitQids).map(async (qid) => ({
            qid,
            works: await this.connectors.wikidata.fetchSeriesWorksByQid(qid)
          }))
        );
        return fetched
          .filter((r): r is PromiseFulfilledResult<{ qid: string; works: GraphSeriesWork[] }> => r.status === 'fulfilled')
          .map((r) => r.value)
          .filter((entry) => entry.works.length > 0);
      })(),

      // Source B : Découverte BnF générale (multi-dossiers 460$3 + notices unitaires & intégrales)
      (async (): Promise<GraphSeriesWork[]> => {
        if (!this.connectors.bnf.searchBySeriesName) return [];
        const res = await this.connectors.bnf.searchBySeriesName(cleanSeriesName, query.author, 80);
        const all: GraphSeriesWork[] = [...(res.works ?? [])];
        const ensIds = (res.discoveredEnsembleIds ?? []).slice(0, 3);
        if (ensIds.length > 0) {
          const ensSettled = await Promise.allSettled(
            ensIds.map((id) => this.connectors.bnf.searchByEnsembleId(id, 80))
          );
          for (const s of ensSettled) {
            if (s.status === 'fulfilled') all.push(...s.value);
          }
        }
        return all;
      })(),

      // Source C : Découverte BnF ciblée collection / éditeur (uniquement si explicitement demandé)
      (async (): Promise<GraphSeriesWork[]> => {
        if (!targetedEditionFilter) return [];
        const collected: GraphSeriesWork[] = [];
        const openedEnsIds = new Set<string>();
        if (this.connectors.bnf.searchBySeriesName) {
          const res = await this.connectors.bnf
            .searchBySeriesName(cleanSeriesName, query.author, 60, targetedEditionFilter)
            .catch(() => ({ works: [], discoveredEnsembleIds: [] }));
          collected.push(...(res.works ?? []));
          const ensIds = (res.discoveredEnsembleIds ?? []).slice(0, 2);
          for (const id of ensIds) openedEnsIds.add(id);
          if (ensIds.length > 0) {
            const ensSettled = await Promise.allSettled(
              ensIds.map((id) => this.connectors.bnf.searchByEnsembleId(id, 80))
            );
            for (const s of ensSettled) {
              if (s.status === 'fulfilled') collected.push(...s.value);
            }
          }
        }
        // Si la requête titre+anywhere n'a pas ramené >= 2 tomes numérotés de la collection visée,
        // tenter 1 requête plein texte `bib.anywhere` ciblée sur `Série + Collection`
        const matchingTargeted = collected.filter(
          (w) =>
            !w.isIntegral &&
            typeof w.volumeNumber === 'number' &&
            w.volumeNumber > 0 &&
            matchesSeriesEditionConstraint(
              { publisher: w.publisher, collectionName: w.collectionName, canonicalName: w.title },
              requestedPub,
              requestedCol
            )
        );
        if (matchingTargeted.length < 2 && this.connectors.bnf.searchAnywhere) {
          const anyRecs = await this.connectors.bnf
            .searchAnywhere(`${cleanSeriesName} ${targetedEditionFilter}`, 30)
            .catch(() => []);
          const extraEnsIds = new Set<string>();
          for (const rec of anyRecs) {
            if (rec.isNonBook || !rec.title) continue;
            // Exclure les éditions étrangères explicites (ex. manuel suisse en anglais sur "Monster Deluxe")
            const recLang = (rec.language ?? '').trim().toLowerCase();
            if (
              recLang &&
              recLang !== 'fr' &&
              recLang !== 'fre' &&
              recLang !== 'fra' &&
              !rec.isbn13?.startsWith('9782') &&
              !rec.isbn13?.startsWith('97910')
            ) {
              continue;
            }
            if (query.author?.trim() && rec.authors.length > 0) {
              if (!rec.authors.some((a) => matchesAuthorName(a, query.author!))) {
                continue;
              }
            }
            const titleCompat =
              (rec.seriesName && isCompatibleSeriesName(rec.seriesName, cleanSeriesName)) ||
              normalizeTextKey(rec.title) === normSeries ||
              normalizeTextKey(rec.title).startsWith(`${normSeries} `) ||
              tokenOverlapRatio(cleanSeriesName, `${rec.seriesName ?? ''} ${rec.title}`) >= 0.65;
            if (!titleCompat) continue;
            if (
              !matchesSeriesEditionConstraint(
                {
                  publisher: rec.publisher,
                  collectionName: rec.collectionName,
                  canonicalName: `${rec.seriesName ?? ''} ${rec.title} ${rec.subtitle ?? ''}`
                },
                requestedPub,
                requestedCol
              )
            ) {
              continue;
            }
            if (rec.bnfEnsembleId && !openedEnsIds.has(rec.bnfEnsembleId)) {
              extraEnsIds.add(rec.bnfEnsembleId);
            }
            const work = candidateToGraphWork(rec);
            if (!work.collectionName && hasExplicitCol) {
              work.collectionName = requestedCol;
            }
            collected.push(work);
          }
          // Ouvrir jusqu'à 2 dossiers 460$3 nouvellement découverts pour récupérer tous les tomes du découpage visé
          const toOpen = Array.from(extraEnsIds).slice(0, 2);
          if (toOpen.length > 0) {
            const ensSettled = await Promise.allSettled(
              toOpen.map((id) => this.connectors.bnf.searchByEnsembleId(id, 80))
            );
            for (const s of ensSettled) {
              if (s.status === 'fulfilled') collected.push(...s.value);
            }
          }
        }
        return collected;
      })()
    ]);

    const wdEntries = wdSettled.status === 'fulfilled' ? wdSettled.value : [];
    const bnfAllRaw: GraphSeriesWork[] = [
      ...(bnfGenSettled.status === 'fulfilled' ? bnfGenSettled.value : []),
      ...(bnfTargetedSettled.status === 'fulfilled' ? bnfTargetedSettled.value : [])
    ];

    const isCompatibleRequestedMedia = (w: GraphSeriesWork): boolean => {
      if (requestedFamily === 'graphic' && w.contentKind === 'text_only') return false;
      if (requestedFamily === 'prose' && w.contentKind === 'illustrated') return false;
      return true;
    };

    const bnfValidRaw = bnfAllRaw.filter(
      (w) => Boolean(w.title?.trim()) && !NON_BOOK_VOLUME_RE.test(w.title)
    );
    const bnfByMedia = bnfValidRaw.filter((w) => isCompatibleRequestedMedia(w));
    // Garde-fou anti-squelette vide : si un `mediaHint` trop restrictif a écarté 100 % des notices BnF
    // alors que BnF a ramené de vrais tomes unitaires numérotés et que Wikidata n'apporte ni numéros ni ISBN
    // (ex. BD jeunesse mal classée en prose), conserver les notices BnF plutôt que renvoyer un squelette à 0 ISBN.
    const wdHasNumberedOrIsbn = wdEntries.some((e) =>
      e.works.some((w) => (w.isbn13s?.length ?? 0) > 0 || (typeof w.volumeNumber === 'number' && w.volumeNumber > 0))
    );
    const bnfHasNumberedUnitary = bnfValidRaw.some(
      (w) => !w.isIntegral && typeof w.volumeNumber === 'number' && w.volumeNumber > 0
    );
    const bnfClean =
      bnfByMedia.length > 0
        ? bnfByMedia
        : requestedFamily !== 'neutral' && bnfHasNumberedUnitary && !wdHasNumberedOrIsbn
          ? bnfValidRaw
          : bnfByMedia;
    const bnfUnitary = bnfClean.filter((w) => !w.isIntegral);
    const bnfIntegrals = bnfClean.filter((w) => Boolean(w.isIntegral));

    // =========================================================================
    // 3. CLUSTERING ALGORITHMIQUE MULTI-DÉCOUPAGES (Zéro liste en dur !)
    // =========================================================================

    // 3A. Partition initiale des notices BnF unitaires par signature candidate
    const bnfBuckets = new Map<string, ExternalCluster>();
    for (const w of bnfUnitary) {
      const fam = inferWorksMediaFamily([w], requestedFamily);
      const distinctCol = extractDistinctCollection(w.collectionName, cleanSeriesName);
      const colKey = distinctCol ? normalizeTextKey(distinctCol) : '';
      const pubKey = normalizeTextKey(w.publisher || '');
      const bucketKey = [
        fam,
        colKey ? `col:${colKey}` : w.bnfEnsembleId ? `ens:${w.bnfEnsembleId}` : `pub:${pubKey || 'unknown'}`
      ].join('|');

      let bucket = bnfBuckets.get(bucketKey);
      if (!bucket) {
        bucket = {
          id: `bnf:${normSeries}:${bnfBuckets.size + 1}`,
          canonicalName: cleanSeriesName,
          mediaFamily: fam,
          isIntegralGroup: false,
          wikidataQid: null,
          source: 'bnf',
          works: [],
          publishers: new Set<string>(),
          collections: new Set<string>(),
          recutTags: new Set<string>()
        };
        bnfBuckets.set(bucketKey, bucket);
      }
      bucket.works.push(w);
      if (w.publisher?.trim()) bucket.publishers.add(w.publisher.trim());
      if (distinctCol) bucket.collections.add(distinctCol);
      for (const tag of extractRecutTagsFromStrings([w.title, w.collectionName])) {
        bucket.recutTags.add(tag);
      }
    }

    // 3B. Fusion des micro-buckets BnF appartenant au MÊME découpage (ex. Astérix Dargaud + Hachette -> 1 seule option),
    //     tout en conservant séparés les redécoupages distincts (ex. Fables Urban Nomad vs Vertigo, Dune Pocket vs Laffont, Dragon Ball Perfect vs Standard).
    const sortedBnfBuckets = Array.from(bnfBuckets.values()).sort((a, b) => b.works.length - a.works.length);
    const mergedBnfClusters: ExternalCluster[] = [];

    const clustersCanMerge = (a: ExternalCluster, b: ExternalCluster): boolean => {
      if (a.mediaFamily !== 'neutral' && b.mediaFamily !== 'neutral' && a.mediaFamily !== b.mediaFamily) {
        return false;
      }
      // Si l'un des clusters porte un tag explicite de redécoupage différent de l'autre (ex. Urban Nomad, Perfect, Deluxe, Double, Full Color) -> ne jamais fusionner !
      const aHasUniqueTag = Array.from(a.recutTags).some((t) => !b.recutTags.has(t));
      const bHasUniqueTag = Array.from(b.recutTags).some((t) => !a.recutTags.has(t));
      if (aHasUniqueTag || bHasUniqueTag) {
        return false;
      }
      // Si l'utilisateur a demandé explicitement une collection et qu'un seul des 2 clusters la matche -> garder séparés !
      if (hasExplicitCol) {
        const aMatch = matchesSeriesEditionConstraint(
          { collectionNames: Array.from(a.collections), publisher: Array.from(a.publishers)[0] },
          requestedPub,
          requestedCol
        );
        const bMatch = matchesSeriesEditionConstraint(
          { collectionNames: Array.from(b.collections), publisher: Array.from(b.publishers)[0] },
          requestedPub,
          requestedCol
        );
        if (aMatch !== bMatch) return false;
      }
      const effFamily = a.mediaFamily !== 'neutral' ? a.mediaFamily : b.mediaFamily;
      const cutCheck = assessSeriesCutCompatibility(a.works, b.works, {
        seriesName: cleanSeriesName,
        mediaFamily: effFamily
      });
      return cutCheck.compatible;
    };

    for (const bucket of sortedBnfBuckets) {
      const target = mergedBnfClusters.find((existing) => clustersCanMerge(existing, bucket));
      if (target) {
        target.works.push(...bucket.works);
        for (const p of bucket.publishers) target.publishers.add(p);
        for (const c of bucket.collections) target.collections.add(c);
        for (const t of bucket.recutTags) target.recutTags.add(t);
        if (target.mediaFamily === 'neutral' && bucket.mediaFamily !== 'neutral') {
          target.mediaFamily = bucket.mediaFamily;
        }
      } else {
        mergedBnfClusters.push(bucket);
      }
    }

    // 3C. Clusters Wikidata + enrichissement croisé avec les clusters BnF compatibles
    const externalClusters: ExternalCluster[] = [];
    const consumedBnfClusterIds = new Set<string>();

    for (const wd of wdEntries) {
      const cleanWdWorks = wd.works.filter(
        (w) => !w.isIntegral && !NON_BOOK_VOLUME_RE.test(w.title || '') && isCompatibleRequestedMedia(w)
      );
      if (cleanWdWorks.length === 0) continue;
      // Éviter de dupliquer un Q-ID déjà présent en local
      if (localUnitaryOptions.some((lo) => lo.wikidataQid && lo.wikidataQid.toUpperCase() === wd.qid.toUpperCase())) {
        continue;
      }
      const wdFam = inferWorksMediaFamily(cleanWdWorks, requestedFamily);
      const wdCluster: ExternalCluster = {
        id: `wd:${wd.qid}`,
        canonicalName: cleanSeriesName,
        mediaFamily: wdFam,
        isIntegralGroup: false,
        wikidataQid: wd.qid,
        source: 'wikidata',
        works: [...cleanWdWorks],
        publishers: new Set<string>(),
        collections: new Set<string>(),
        recutTags: new Set<string>()
      };

      // Si un cluster BnF unitaire appartient au MÊME découpage (compatible, sans tag de redécoupage distinct et même structure),
      // fusionner ses ISBNs/éditeurs/couvertures dans le cluster Wikidata (évite de dupliquer la même édition 2 fois).
      // En revanche, ne jamais laisser un squelette Wikidata non numéroté et sans ISBN (ex. Mortelle Adèle Q3324557)
      // absorber une vraie série BnF numérotée.
      const wdHasStructuredVolumes = wdCluster.works.some(
        (w) => (typeof w.volumeNumber === 'number' && w.volumeNumber > 0) || (w.isbn13s?.length ?? 0) > 0
      );
      for (const bnfCl of mergedBnfClusters) {
        if (!wdHasStructuredVolumes) break;
        if (consumedBnfClusterIds.has(bnfCl.id)) continue;
        if (bnfCl.recutTags.size > 0) continue;
        if (wdCluster.mediaFamily !== 'neutral' && bnfCl.mediaFamily !== 'neutral' && wdCluster.mediaFamily !== bnfCl.mediaFamily) continue;
        const cutCheck = assessSeriesCutCompatibility(wdCluster.works, bnfCl.works, {
          seriesName: cleanSeriesName,
          mediaFamily: wdCluster.mediaFamily !== 'neutral' ? wdCluster.mediaFamily : bnfCl.mediaFamily
        });
        if (!cutCheck.compatible) continue;
        // Vérifier que le découpage BnF n'ajoute pas un nombre de tomes incompatible dû à une scission poche (ex. Pocket 7 vs 6)
        const wdMaxVol = Math.max(0, ...wdCluster.works.map((w) => w.volumeNumber ?? 0));
        const bnfMaxVol = Math.max(0, ...bnfCl.works.map((w) => w.volumeNumber ?? 0));
        const hasDistinctEditionSplit =
          hasExplicitEditionPref &&
          matchesSeriesEditionConstraint(
            { collectionNames: Array.from(bnfCl.collections), publisher: Array.from(bnfCl.publishers)[0] },
            requestedPub,
            requestedCol
          ) &&
          wdMaxVol > 0 &&
          bnfMaxVol > wdMaxVol;
        if (hasDistinctEditionSplit) continue;

        wdCluster.works.push(...bnfCl.works);
        if (wdCluster.mediaFamily === 'neutral' && bnfCl.mediaFamily !== 'neutral') {
          wdCluster.mediaFamily = bnfCl.mediaFamily;
        }
        for (const p of bnfCl.publishers) wdCluster.publishers.add(p);
        for (const c of bnfCl.collections) wdCluster.collections.add(c);
        consumedBnfClusterIds.add(bnfCl.id);
      }

      externalClusters.push(wdCluster);
    }

    // Ajouter les clusters BnF unitaires non consommés (= découpages distincts ou séries absentes de Wikidata)
    for (const bnfCl of mergedBnfClusters) {
      if (consumedBnfClusterIds.has(bnfCl.id)) continue;
      // Écarter les micro-bruits BnF isolés (1 seul tome) s'il existe déjà des options riches, sauf si c'est l'édition explicitement demandée
      const uniqueVolCount = new Set(
        bnfCl.works.map((w) => normalizeVolumeKey(w.volumeNumber ?? w.volumeLabel ?? w.title))
      ).size;
      const hasNumberedVolume = bnfCl.works.some((w) => typeof w.volumeNumber === 'number' && w.volumeNumber > 0);
      const matchesRequested =
        hasExplicitEditionPref &&
        matchesSeriesEditionConstraint(
          { collectionNames: Array.from(bnfCl.collections), publisher: Array.from(bnfCl.publishers)[0] },
          requestedPub,
          requestedCol
        );
      if (
        uniqueVolCount < 2 &&
        !(matchesRequested && hasNumberedVolume) &&
        (externalClusters.length > 0 || localUnitaryOptions.length > 0)
      ) {
        continue;
      }
      externalClusters.push(bnfCl);
    }

    // 3D. Clusters Intégrales / Coffrets (séparés strictement des unitaires !)
    const integralBuckets = new Map<string, ExternalCluster>();
    for (const w of bnfIntegrals) {
      if (w.isbn13s.length === 0) continue;
      const fam = inferWorksMediaFamily([w], requestedFamily);
      const distinctCol = extractDistinctCollection(w.collectionName, cleanSeriesName);
      const key = `${fam}|${normalizeTextKey(distinctCol || w.publisher || 'integral')}`;
      let cl = integralBuckets.get(key);
      if (!cl) {
        cl = {
          id: `bnf-int:${normSeries}:${integralBuckets.size + 1}`,
          canonicalName: cleanSeriesName,
          mediaFamily: fam,
          isIntegralGroup: true,
          wikidataQid: null,
          source: 'bnf',
          works: [],
          publishers: new Set<string>(),
          collections: new Set<string>(),
          recutTags: new Set<string>()
        };
        integralBuckets.set(key, cl);
      }
      cl.works.push(w);
      if (w.publisher?.trim()) cl.publishers.add(w.publisher.trim());
      if (distinctCol) cl.collections.add(distinctCol);
    }
    for (const intCl of integralBuckets.values()) {
      externalClusters.push(intCl);
    }

    // =========================================================================
    // 4. ASSEMBLAGE FINAL, CLASSEMENT & VERDICT EXPLICITE
    // =========================================================================
    const finalOptions: VoiceSeriesOption[] = [];
    const seenOptionIds = new Set<string>();
    const pushFinal = (opt: VoiceSeriesOption | null) => {
      if (!opt || opt.volumes.length === 0 || seenOptionIds.has(opt.id)) return;
      seenOptionIds.add(opt.id);
      finalOptions.push(opt);
    };

    for (const lo of localUnitaryOptions) pushFinal(lo);
    for (const loInt of localIntegralOptions) pushFinal(loInt);
    for (const cl of externalClusters) {
      pushFinal(
        this.clusterToVoiceOption(
          cl,
          cleanSeriesName,
          query.libraryId,
          requestedPub,
          requestedCol,
          hasExplicitEditionPref
        )
      );
    }

    // Dédupliquer si une option externe unitaire est strictement redondante avec une option locale déjà présente (même nb tomes, même collection)
    const dedupedOptions = finalOptions.filter((opt, idx) => {
      if (opt.source === 'local') return true;
      const redundantLocal = finalOptions.find(
        (other, otherIdx) =>
          otherIdx !== idx &&
          other.source === 'local' &&
          Boolean(other.isIntegralGroup) === Boolean(opt.isIntegralGroup) &&
          other.mediaFamily === opt.mediaFamily &&
          other.volumes.length >= opt.volumes.length &&
          (!hasExplicitEditionPref || Boolean(other.matchesRequestedEdition) === Boolean(opt.matchesRequestedEdition)) &&
          (!opt.collectionName ||
            (other.collectionNames ?? []).some(
              (c) => normalizeTextKey(c) === normalizeTextKey(opt.collectionName || '')
            ))
      );
      if (redundantLocal) {
        for (const cv of opt.volumes) {
          const match = redundantLocal.volumes.find(
            (kv) =>
              Boolean(kv.isHorsSerie) === Boolean(cv.isHorsSerie) &&
              normalizeVolumeKey(kv.volumeNumber ?? kv.volumeLabel) ===
                normalizeVolumeKey(cv.volumeNumber ?? cv.volumeLabel)
          );
          if (match) {
            if (!match.isbn13 && cv.isbn13) match.isbn13 = cv.isbn13;
            const mergedFallbacks = mergeFallbackIsbnList(
              match.isbn13,
              match.fallbackIsbns,
              cv.isbn13,
              cv.fallbackIsbns
            );
            if (mergedFallbacks) match.fallbackIsbns = mergedFallbacks;
            if (!match.coverUrl && cv.coverUrl) match.coverUrl = cv.coverUrl;
            if (ownershipStatusPriority(cv.alreadyStatus) > ownershipStatusPriority(match.alreadyStatus)) {
              match.alreadyStatus = cv.alreadyStatus;
            }
          }
        }
        return false;
      }
      return true;
    });

    const requestedClub = Boolean(
      (requestedPub && CLUB_PUBLISHER_RE.test(requestedPub)) ||
        (requestedCol && CLUB_PUBLISHER_RE.test(requestedCol))
    );

    dedupedOptions.sort((a, b) => {
      // 0. Ne jamais classer un micro-cluster unitaire isolé (1 seul tome) devant de vraies séries multi-tomes (>= 2)
      const isUnitaryStub = (o: VoiceSeriesOption): boolean => !o.isIntegralGroup && o.volumes.length < 2;
      if (isUnitaryStub(a) !== isUnitaryStub(b)) {
        return isUnitaryStub(a) ? 1 : -1;
      }
      // 0-bis. Reléguer les rééditions club (ex. France Loisirs) sauf si explicitement demandées
      if (!requestedClub) {
        const aClub = Boolean(a.publisher && CLUB_PUBLISHER_RE.test(a.publisher));
        const bClub = Boolean(b.publisher && CLUB_PUBLISHER_RE.test(b.publisher));
        if (aClub !== bClub) return aClub ? 1 : -1;
      }
      // 1. Respect strict de l'édition / collection demandée
      if (hasExplicitEditionPref) {
        const ea = a.matchesRequestedEdition ? 1 : 0;
        const eb = b.matchesRequestedEdition ? 1 : 0;
        if (ea !== eb) return eb - ea;
      }
      // 2. Unitaires avant intégrales (sauf demande explicite d'intégrale)
      if (Boolean(a.isIntegralGroup) !== Boolean(b.isIntegralGroup)) {
        return wantsIntegral ? (a.isIntegralGroup ? -1 : 1) : a.isIntegralGroup ? 1 : -1;
      }
      // 3. Média demandé
      const famScore = (o: VoiceSeriesOption): number => {
        if (requestedFamily === 'neutral') return 0;
        if (o.mediaFamily === requestedFamily) return 2;
        if (o.mediaFamily === 'neutral') return 1;
        return 0;
      };
      const diffFam = famScore(b) - famScore(a);
      if (diffFam !== 0) return diffFam;
      // 4. Local complet avant externe équivalent
      if (a.source === 'local' && b.source !== 'local' && a.volumes.length >= b.volumes.length) return -1;
      if (b.source === 'local' && a.source !== 'local' && b.volumes.length >= a.volumes.length) return 1;
      // 5. Richesse (nombre de tomes)
      return b.volumes.length - a.volumes.length;
    });

    // 4B. Collapse algorithmique des doublons de MÊME découpage éditorial lorsque aucun éditeur/collection précis
    // n'est demandé (ex. réédition club France Loisirs ou tirage secondaire au découpage strictement identique).
    // Conserve systématiquement les vrais redécoupages (tags Nomad/Perfect/Deluxe, pagination divergente, médias distincts, intégrales).
    const collapsedOptions: VoiceSeriesOption[] = [];
    for (const candidate of dedupedOptions) {
      if (hasExplicitEditionPref || candidate.isIntegralGroup) {
        collapsedOptions.push(candidate);
        continue;
      }

      const candTags = extractRecutTagsFromStrings([
        candidate.canonicalName,
        candidate.collectionName,
        candidate.editionSignature,
        ...(candidate.collectionNames ?? [])
      ]);
      const candWorksForCut: GraphSeriesWork[] = candidate.volumes.map((v) => ({
        title: v.title,
        volumeNumber: v.volumeNumber,
        volumeLabel: v.volumeLabel,
        authors: candidate.authors,
        isbn13s: v.isbn13 ? [v.isbn13] : [],
        pageCount: candidate.medianPageCount ?? null,
        isIntegral: Boolean(v.isIntegral),
        isHorsSerie: Boolean(v.isHorsSerie),
        source: candidate.source === 'wikidata' ? 'wikidata' : 'bnf'
      }));

      const equivalentExisting = collapsedOptions.find((kept) => {
        if (kept.isIntegralGroup) return false;
        if (kept.mediaFamily !== 'neutral' && candidate.mediaFamily !== 'neutral' && kept.mediaFamily !== candidate.mediaFamily) {
          return false;
        }
        // Séries à noms canoniques distincts (ex. "Alix" vs "Alix Senator") : jamais fusionnées
        if (
          extractFranchiseBaseName(kept.canonicalName).normalizedKey !==
          extractFranchiseBaseName(candidate.canonicalName).normalizedKey
        ) {
          return false;
        }
        const keptTags = extractRecutTagsFromStrings([
          kept.canonicalName,
          kept.collectionName,
          kept.editionSignature,
          ...(kept.collectionNames ?? [])
        ]);
        const hasDiffTag =
          Array.from(candTags).some((t) => !keptTags.has(t)) ||
          Array.from(keptTags).some((t) => !candTags.has(t));
        if (hasDiffTag) return false;

        // Écart fort de pagination médiane (>= 35 %) -> vrai redécoupage (ex. 256 p. vs 416 p. Urban Nomad)
        if (
          kept.medianPageCount &&
          candidate.medianPageCount &&
          kept.medianPageCount > 0 &&
          candidate.medianPageCount > 0
        ) {
          const ratio =
            Math.max(kept.medianPageCount, candidate.medianPageCount) /
            Math.min(kept.medianPageCount, candidate.medianPageCount);
          if (ratio >= 1.35) return false;
        }

        const keptWorksForCut: GraphSeriesWork[] = kept.volumes.map((v) => ({
          title: v.title,
          volumeNumber: v.volumeNumber,
          volumeLabel: v.volumeLabel,
          authors: kept.authors,
          isbn13s: v.isbn13 ? [v.isbn13] : [],
          pageCount: kept.medianPageCount ?? null,
          isIntegral: Boolean(v.isIntegral),
          isHorsSerie: Boolean(v.isHorsSerie),
          source: kept.source === 'wikidata' ? 'wikidata' : 'bnf'
        }));

        const cutCheck = assessSeriesCutCompatibility(keptWorksForCut, candWorksForCut, {
          seriesName: cleanSeriesName,
          mediaFamily: kept.mediaFamily !== 'neutral' ? kept.mediaFamily : candidate.mediaFamily
        });
        if (!cutCheck.compatible) return false;

        // Si le candidat couvre plus de tomes numérotés que l'option déjà retenue (ex. 7 vs 6), garder séparé
        const keptMax = Math.max(0, ...kept.volumes.map((v) => v.volumeNumber ?? 0));
        const candMax = Math.max(0, ...candidate.volumes.map((v) => v.volumeNumber ?? 0));
        if (candMax > keptMax && keptMax > 0) return false;

        return true;
      });

      if (equivalentExisting) {
        // Récupère les ISBN/couvertures manquants des tomes équivalents sans dupliquer le découpage
        for (const cv of candidate.volumes) {
          const match = equivalentExisting.volumes.find(
            (kv) =>
              Boolean(kv.isHorsSerie) === Boolean(cv.isHorsSerie) &&
              normalizeVolumeKey(kv.volumeNumber ?? kv.volumeLabel) ===
                normalizeVolumeKey(cv.volumeNumber ?? cv.volumeLabel)
          );
          if (match) {
            if (!match.isbn13 && cv.isbn13) match.isbn13 = cv.isbn13;
            const mergedFallbacks = mergeFallbackIsbnList(
              match.isbn13,
              match.fallbackIsbns,
              cv.isbn13,
              cv.fallbackIsbns
            );
            if (mergedFallbacks) match.fallbackIsbns = mergedFallbacks;
            if (!match.coverUrl && cv.coverUrl) match.coverUrl = cv.coverUrl;
            if (ownershipStatusPriority(cv.alreadyStatus) > ownershipStatusPriority(match.alreadyStatus)) {
              match.alreadyStatus = cv.alreadyStatus;
            }
          }
        }
        continue;
      }

      collapsedOptions.push(candidate);
    }

    const top = collapsedOptions.slice(0, maxLimit);
    const bestTopVolumesCount = Math.max(0, ...top.map((o) => o.volumes.length));

    // Rattrapage orthographique/flou via Inventaire.io (ElasticSearch) lorsqu'une faute phonétique ou d'accord
    // (ex. « Mortel Adèle » -> « Mortelle Adèle ») a mis Wikidata et BnF SRU à sec (0 option ou 1 tome isolé sans graphe).
    if (
      query.allowFuzzySpellingRetry !== false &&
      (top.length === 0 || (wdEntries.length === 0 && bestTopVolumesCount <= 1)) &&
      this.connectors.inventaire.searchSeriesUri
    ) {
      const invMatch = await this.connectors.inventaire.searchSeriesUri(cleanSeriesName).catch(() => null);
      const correctedLabel = invMatch?.label?.trim() || '';
      const correctedBase = correctedLabel
        ? extractFranchiseBaseName(stripCyclePrefix(correctedLabel)).baseName || correctedLabel
        : '';
      const correctedNorm = correctedBase ? normalizeTextKey(correctedBase) : '';
      if (correctedLabel && correctedNorm && correctedNorm !== normSeries) {
        const retried = await this.discoverSeries({
          ...query,
          seriesName: correctedLabel,
          allowFuzzySpellingRetry: false
        });
        const retriedBestCount = Math.max(0, ...retried.options.map((o) => o.volumes.length));
        if (retried.options.length > 0 && (top.length === 0 || retriedBestCount > bestTopVolumesCount)) {
          return retried;
        }
      }
    }

    if (top.length === 0) {
      return {
        options: [],
        verdict: 'unresolved',
        skippedExternalNetwork: false,
        warningMessage: null
      };
    }

    let warningMessage: string | null = null;
    const requestedEditionMatched = !hasExplicitEditionPref || top.some((o) => o.matchesRequestedEdition);
    if (hasExplicitEditionPref && !requestedEditionMatched) {
      const targetLabel = requestedCol || requestedPub || '';
      warningMessage = `L’édition/collection « ${targetLabel} » n’a pas pu être confirmée dans les catalogues. Vérifiez parmi les éditions proposées ou scannez 1 tome pour verrouiller cette édition.`;
    }

    const verdict: SeriesDiscoveryResult['verdict'] =
      top.length > 1 || Boolean(warningMessage) ? 'ambiguous_editions' : 'unambiguous';

    return {
      options: top,
      verdict,
      skippedExternalNetwork: false,
      warningMessage
    };
  }
}

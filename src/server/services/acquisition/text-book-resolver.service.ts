// src/server/services/acquisition/text-book-resolver.service.ts
// Étage 1A UNIFIÉ (Texte -> Œuvres abstraites & ISBN-13 vérifiés) :
// Point d'entrée unique et DRY partagé par Recherche manuelle, Photo IA, Import CSV/Excel,
// Dictée Vocale IA et POST /api/books/lookup.
//
// Principe « Étage 2 à l'envers » :
// 1. Pré-nettoyage d'intention unique (`parseSearchIntent`),
// 2. Court-circuit Catalogue Central SQLite local d'abord (0 ms, 0 appel réseau si correspondance exacte compatible),
// 3. Collecte multi-sources normalisée (Wikidata+BookIdentifier Série->Tome, BnF Intégrales, BnF SRU progressif,
//    Inventaire.io, puis entonnoir de secours conditionnel `bib.anywhere` / split titre-auteur / Google Books / Open Library),
// 4. Regroupement par Œuvre abstraite (séparation stricte Média & Unitaires vs Intégrales),
// 5. Scoring déterministe + verdict explicite (`unambiguous` | `ambiguous` | `unresolved`) pour arbitrage utilisateur.

import { extractPartHint, isSpinOffSeriesExtension } from '../../../shared/bibliographic/candidate-match.util';
import { classifyBookMetadata } from '../../../shared/bibliographic/category-classifier';
import { hammingDistanceHex } from '../../../shared/bibliographic/cover-dhash.util';
import { extractIncludedVolumesFromTitle } from '../../../shared/bibliographic/integral.util';
import { isbnUtil } from '../../../shared/bibliographic/isbn.util';
import {
  buildOmniboxSplitCandidates,
  parseSearchIntent,
  stripGenericRelevanceWords,
  type RequestedMediaHint
} from '../../../shared/bibliographic/search-query.util';
import {
  allEditionTokensPresent,
  cleanTitle,
  extractAuthorLastNameForQuery,
  extractFranchiseBaseName,
  getLevenshteinDistance,
  isGenericVolumeTitle,
  isLatinScriptLabel,
  matchesAuthorName,
  normalizeSeriesNumber,
  normalizeTextKey,
  tokenOverlapRatio
} from '../../../shared/bibliographic/text-normalize.util';
import type { BookMainCategory } from '../../../shared/types/domain.types';
import type { BibliographicConnectors, SourceCandidateRecord } from '../../connectors/types';
import type { BookRow, CatalogRepository } from '../../repositories/catalog.repo';
import type { CoverService } from '../cover.service';
import { BookIdentifierService } from './book-identifier.service';

export interface ResolvedBookCoverOption {
  coverKey: string | null;
  coverUrl: string;
  label: string;
  isbn13?: string | null;
}

export interface ResolvedBookCandidate {
  bookId?: string | null;
  isbn13: string;
  siblingIsbns?: string[];
  editionCount?: number;
  title: string;
  subtitle?: string | null;
  seriesName: string | null;
  volumeNumber: string | null;
  authors: string[];
  publisher: string | null;
  collectionName?: string | null;
  publishYear: string | null;
  coverUrl: string | null;
  coverOptions?: ResolvedBookCoverOption[];
  isIntegral?: boolean;
  includedVolumes?: string[];
  mainCategory?: BookMainCategory;
  mainCategoryConfidence?: 'explicit' | 'fallback';
  pageCount?: number | null;
  language?: string | null;
  source: string;
}

export interface TextBookQuery {
  title?: string;
  series?: string;
  volumeNumber?: string;
  author?: string;
  publisher?: string;
  collection?: string;
  isbn?: string;
  rawText?: string;
  isIntegral?: boolean;
  mediaHint?: BookMainCategory | null;
  /** 'fast' privilégie la vitesse (ex. Import CSV sans hydration couverture) ; 'interactive' expose les alternatives + couvertures WebP. */
  mode?: 'fast' | 'interactive';
  /** Plafond d'options retournées (défaut : 6). */
  limit?: number;
  /** Exclut la recherche locale SQLite (utile quand l'appelant l'a déjà exécutée séparément, ex. SearchService). */
  skipLocal?: boolean;
  /** Exclut des ISBN-13 déjà présents côté appelant (ex. résultats locaux déjà affichés dans SearchService). */
  excludeIsbns?: Set<string>;
  /** Ajoute aussi les intégrales couvrant le tome N demandé (utile en Recherche manuelle). */
  includeCoveringIntegrals?: boolean;
  /** Saute le téléchargement / déduplication dHash des couvertures WebP (ex. Import CSV ou recherche externe légère). */
  skipCoverHydration?: boolean;
  /** Autorise l'appel Google Books en dernier recours (défaut : true ; false pour les passes CRON nocturnes afin d'économiser le quota). */
  allowGoogleBooks?: boolean;
  /** Ignore les fiches créées manuellement (`source_origin === 'manual'`) lors du court-circuit local SQLite. */
  excludeManualBooks?: boolean;
}

export interface TextBookResolutionResult {
  options: ResolvedBookCandidate[];
  verdict: 'unambiguous' | 'ambiguous' | 'unresolved';
  skippedExternalNetwork: boolean;
  approximateMatch: boolean;
}

const DERIVATIVE_GUIDE_RE =
  /^(?:les\s+mondes\s+(?:magiques\s+)?d[e'’]|guide\s+(?:officiel|complet|de\s+lecture|pratique)?\s*d[e'’]|analyse\s+d[e'’]|commentaire\s+d[e'’]|autour\s+d[e'’]|dossier\s+|fiche\s+de\s+lecture|r[ée]sum[ée]\s+(?:complet\s+)?d[e'’]|profil\s+d['’]une\s+œuvre)/i;

const CLUB_OR_ABRIDGED_PUBLISHER_RE =
  /\b(france\s+loisirs|le\s+grand\s+livre\s+du\s+mois|s[ée]lection\s+du\s+reader|lire\s+c['’]est\s+partir|books\s+on\s+demand|bod\b|[ée]dilivre|edilivre|createspace|independently\s+published|hachette\s+bnf)\b/i;

const EXPLICIT_INTEGRAL_TITLE_RE = /\b(?:int[ée]grale|coffret|omnibus|compendium)\b/i;

const NON_BOOK_CANONICAL_TITLE_RE =
  /\b(?:season\s*\d+|saison\s*\d+|tv\s+series|television\s+series|soundtrack|video\s+game|audiobook)\b/i;

function stripSeriesTokensFromTitle(title: string, series: string): string {
  const sig = stripGenericRelevanceWords(title);
  if (!series || !sig) return sig;
  const seriesTokens = new Set(normalizeTextKey(series).split(' ').filter((tok) => tok.length >= 2));
  const remaining = sig.split(' ').filter((tok) => tok.length >= 2 && !seriesTokens.has(tok));
  return remaining.length > 0 ? remaining.join(' ') : sig;
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function getBookOptionMediaBucket(cat?: BookMainCategory): RequestedMediaHint | null {
  if (!cat || cat === 'Autre') return null;
  if (cat === 'BD' || cat === 'Manga' || cat === 'Comics') return cat;
  if (cat === 'Roman' || cat === 'Jeunesse' || cat === 'Poésie / Théâtre' || cat === 'Essai') return 'Roman';
  return null;
}

function mapMediaHintToRequested(hint?: TextBookQuery['mediaHint']): RequestedMediaHint | null {
  if (!hint || hint === 'Autre' || hint === 'Pratique' || hint === 'Jeunesse') return null;
  if (hint === 'BD' || hint === 'Manga' || hint === 'Comics') return hint;
  if (hint === 'Roman' || hint === 'Essai' || hint === 'Poésie / Théâtre') return 'Roman';
  return null;
}

function matchesRequestedMediaExact(cat: BookMainCategory | undefined, requested: RequestedMediaHint): boolean {
  const bucket = getBookOptionMediaBucket(cat);
  if (!bucket) return false;
  return bucket === requested;
}

function isFrancophoneIsbn(isbn13: string): boolean {
  return isbn13.startsWith('9782') || isbn13.startsWith('97910');
}

function isFrenchCandidate(opt: Pick<ResolvedBookCandidate, 'language' | 'isbn13'>): boolean {
  const lang = (opt.language ?? '').trim().toLowerCase();
  if (lang === 'fr' || lang === 'fre' || lang === 'fra') return true;
  if (!lang && isFrancophoneIsbn(opt.isbn13)) return true;
  return false;
}

function isExplicitNonFrenchCandidate(opt: Pick<ResolvedBookCandidate, 'language' | 'isbn13'>): boolean {
  const lang = (opt.language ?? '').trim().toLowerCase();
  if (!lang) return false;
  if (lang === 'fr' || lang === 'fre' || lang === 'fra') return false;
  if (isFrancophoneIsbn(opt.isbn13)) return false;
  return true;
}

function toResolvedCandidate(rec: SourceCandidateRecord): ResolvedBookCandidate | null {
  if (!rec.isbn13 || !rec.title) return null;
  if (rec.isNonBook) return null;
  if (!isbnUtil.isValidBookBarcode(rec.isbn13)) return null;
  if (!isLatinScriptLabel(rec.title)) return null;

  const titleAndSub = `${rec.title} ${rec.subtitle ?? ''}`;
  const titleVols = extractIncludedVolumesFromTitle(titleAndSub);
  const isIntegral =
    Boolean(rec.isIntegralHint) ||
    EXPLICIT_INTEGRAL_TITLE_RE.test(titleAndSub) ||
    (titleVols.length >= 2 && /\b(?:tomes?|actes?|vol\.?|volumes?|livres?|albums?)\b/i.test(titleAndSub));
  const incVols = isIntegral ? titleVols : [];
  const edLabel = [rec.publisher, rec.publishYear ? `(${rec.publishYear})` : ''].filter(Boolean).join(' ').trim();
  const coverOptions: ResolvedBookCoverOption[] = rec.coverUrl
    ? [
        {
          coverKey: rec.coverUrl.startsWith('/api/covers/') ? rec.coverUrl.slice('/api/covers/'.length) : null,
          coverUrl: rec.coverUrl,
          label: edLabel || `Édition ${rec.isbn13}`,
          isbn13: rec.isbn13
        }
      ]
    : [];

  const classified = classifyBookMetadata({
    title: rec.title,
    subtitle: rec.subtitle,
    series: rec.seriesName,
    publisher: rec.publisher,
    collection: rec.collectionName,
    deweyCode: rec.deweyCode,
    rawSubjects: rec.rawSubjects,
    description: rec.description,
    contentKind: rec.contentKind,
    originalLanguage: rec.originalLanguage
  });

  return {
    bookId: null,
    isbn13: rec.isbn13,
    siblingIsbns: [rec.isbn13],
    editionCount: 1,
    title: rec.title,
    subtitle: rec.subtitle ?? null,
    seriesName: rec.seriesName ?? null,
    volumeNumber: rec.volumeNumber ?? null,
    authors: rec.authors,
    publisher: rec.publisher ?? null,
    collectionName: rec.collectionName ?? null,
    publishYear: rec.publishYear ?? null,
    coverUrl: rec.coverUrl ?? null,
    coverOptions,
    isIntegral,
    includedVolumes: incVols,
    mainCategory: classified.mainCategory,
    mainCategoryConfidence: classified.confidence,
    pageCount: rec.pageCount ?? null,
    language: rec.language ?? null,
    source: rec.source
  };
}

export function isSameAbstractWorkCandidate(a: ResolvedBookCandidate, b: ResolvedBookCandidate): boolean {
  if (Boolean(a.isIntegral) !== Boolean(b.isIntegral)) return false;
  if (a.bookId && b.bookId) return a.bookId === b.bookId;

  // Un roman et son adaptation BD/Manga/Comics ne sont JAMAIS la même œuvre abstraite
  const bucketA = getBookOptionMediaBucket(a.mainCategory);
  const bucketB = getBookOptionMediaBucket(b.mainCategory);
  if (bucketA && bucketB && bucketA !== bucketB) return false;

  const seriesA = extractFranchiseBaseName(a.seriesName || '').normalizedKey;
  const seriesB = extractFranchiseBaseName(b.seriesName || '').normalizedKey;
  const volA = normalizeSeriesNumber(a.volumeNumber);
  const volB = normalizeSeriesNumber(b.volumeNumber);
  const titleA = normalizeTextKey(cleanTitle(a.title));
  const titleB = normalizeTextKey(cleanTitle(b.title));

  // Intégrales : même série + même plage de tomes ou même titre normalisé
  if (a.isIntegral && b.isIntegral) {
    if (seriesA && seriesB && seriesA !== seriesB) return false;
    const volsA = (a.includedVolumes ?? []).join(',');
    const volsB = (b.includedVolumes ?? []).join(',');
    if (volsA && volsB && volsA === volsB) return true;
    return titleA === titleB && Boolean(titleA);
  }

  // Tomes d'une même série avec le même numéro de tome
  if (seriesA && seriesB && seriesA === seriesB && volA && volB) {
    if (volA !== volB) return false;
    if (titleA === titleB) return true;
    if (
      isGenericVolumeTitle(a.title, a.seriesName ?? '') ||
      isGenericVolumeTitle(b.title, b.seriesName ?? '')
    ) {
      return true;
    }
    return (
      tokenOverlapRatio(cleanTitle(a.title), cleanTitle(b.title)) >= 0.35 ||
      titleA.includes(titleB) ||
      titleB.includes(titleA)
    );
  }

  // Même titre exact (et pas de contradiction sur le tome ni la série)
  if (titleA && titleA === titleB) {
    if (volA && volB && volA !== volB) return false;
    if (seriesA && seriesB && seriesA !== seriesB) return false;
    return true;
  }

  return false;
}

export class TextBookResolverService {
  private readonly connectors: BibliographicConnectors;
  private readonly catalogRepo: CatalogRepository;
  private readonly coverService?: CoverService;
  private readonly bookIdentifier: BookIdentifierService;

  constructor(deps: {
    connectors: BibliographicConnectors;
    catalogRepo: CatalogRepository;
    coverService?: CoverService;
    bookIdentifier?: BookIdentifierService;
  }) {
    this.connectors = deps.connectors;
    this.catalogRepo = deps.catalogRepo;
    this.coverService = deps.coverService;
    this.bookIdentifier = deps.bookIdentifier ?? new BookIdentifierService({ connectors: deps.connectors });
  }

  /**
   * Raccourci pratique retournant directement la liste classée d'Œuvres abstraites candidates.
   */
  async searchCandidates(query: TextBookQuery): Promise<ResolvedBookCandidate[]> {
    const res = await this.resolve(query);
    return res.options;
  }

  /**
   * Construit une option « Œuvre abstraite » depuis le Catalogue Central SQLite avec toutes ses éditions & couvertures locales (0 ms).
   */
  buildLocalAbstractOption(b: BookRow): ResolvedBookCandidate | null {
    const rawEds = this.catalogRepo.listEditionsByBookId(b.id);
    if (rawEds.length === 0) return null;
    // Priorité FR-first : toujours choisir un ISBN francophone (9782*/97910*) en tête avant une édition étrangère
    // (évite qu'un ISBN anglais DC Comics ne masque l'édition française pourtant présente en base).
    const eds = [...rawEds].sort((a, bEd) => {
      const aFr = isFrancophoneIsbn(a.isbn13) ? 1 : 0;
      const bFr = isFrancophoneIsbn(bEd.isbn13) ? 1 : 0;
      if (aFr !== bFr) return bFr - aFr;
      const aCov = a.cover_key ? 1 : 0;
      const bCov = bEd.cover_key ? 1 : 0;
      if (aCov !== bCov) return bCov - aCov;
      const aPub = a.publisher?.trim() ? 1 : 0;
      const bPub = bEd.publisher?.trim() ? 1 : 0;
      return bPub - aPub;
    });
    const primaryIsbn = eds[0]?.isbn13;
    if (!primaryIsbn) return null;

    const coverOptions: ResolvedBookCoverOption[] = [];
    const seenCoverKeys = new Set<string>();
    const pushLocalCov = (coverKey: string | null | undefined, label: string, isbn13?: string | null) => {
      if (!coverKey || seenCoverKeys.has(coverKey)) return;
      seenCoverKeys.add(coverKey);
      coverOptions.push({
        coverKey,
        coverUrl: `/api/covers/${coverKey}`,
        label,
        isbn13: isbn13 ?? null
      });
    };

    pushLocalCov(b.cover_key, 'Couverture principale (Catalogue)', primaryIsbn);
    for (const ed of eds) {
      const lbl = [ed.publisher || `Édition ${ed.isbn13}`, ed.publish_year ? `(${ed.publish_year})` : '']
        .filter(Boolean)
        .join(' ');
      pushLocalCov(ed.cover_key, lbl, ed.isbn13);
    }

    return {
      bookId: b.id,
      isbn13: primaryIsbn,
      siblingIsbns: eds.map((e) => e.isbn13),
      editionCount: Math.max(1, eds.length),
      title: b.title,
      seriesName: b.series_id ? (this.catalogRepo.findSeriesById(b.series_id)?.canonical_name ?? null) : null,
      volumeNumber: b.volume_label ?? (b.volume_number !== null ? String(b.volume_number) : null),
      authors: parseJsonStringArray(b.authors_json),
      publisher: b.publisher,
      collectionName: b.collection_name,
      publishYear: b.publish_year,
      coverUrl: b.cover_key ? `/api/covers/${b.cover_key}` : (coverOptions[0]?.coverUrl ?? null),
      coverOptions,
      isIntegral: b.is_integral === 1,
      includedVolumes: parseJsonStringArray(b.included_volumes_json),
      mainCategory: b.main_category,
      pageCount: b.page_count ?? null,
      language: b.language ?? 'fr',
      source: 'local'
    };
  }

  /**
   * Fusionne les éditions d'une même Œuvre abstraite dans la liste d'options au lieu d'exposer N rééditions redondantes.
   */
  private mergeOptionIntoAbstractList(
    list: ResolvedBookCandidate[],
    incoming: ResolvedBookCandidate | null,
    pref?: { normPub?: string; normCol?: string; editionHintTokens?: string[]; queryAsksForClub?: boolean },
    excludeIsbns?: Set<string>
  ): void {
    if (!incoming || !incoming.isbn13) return;
    if (excludeIsbns?.has(incoming.isbn13)) return;

    const existing = list.find(
      (opt) =>
        opt.isbn13 === incoming.isbn13 ||
        (opt.siblingIsbns ?? []).includes(incoming.isbn13) ||
        isSameAbstractWorkCandidate(opt, incoming)
    );

    if (!existing) {
      const siblings = Array.from(new Set([incoming.isbn13, ...(incoming.siblingIsbns ?? [])]));
      list.push({
        ...incoming,
        siblingIsbns: siblings,
        editionCount: Math.max(incoming.editionCount ?? 1, siblings.length),
        coverOptions: [...(incoming.coverOptions ?? [])]
      });
      return;
    }

    const mergedSiblings = Array.from(
      new Set([existing.isbn13, ...(existing.siblingIsbns ?? []), incoming.isbn13, ...(incoming.siblingIsbns ?? [])])
    );
    existing.siblingIsbns = mergedSiblings;
    existing.editionCount = Math.max(existing.editionCount ?? 1, mergedSiblings.length);

    const editionPrefScore = (opt: ResolvedBookCandidate): number => {
      let s = 0;
      const meta = normalizeTextKey(
        `${opt.title} ${opt.seriesName ?? ''} ${opt.publisher ?? ''} ${opt.collectionName ?? ''}`
      );
      if (
        pref?.normCol &&
        opt.collectionName &&
        allEditionTokensPresent(`${opt.publisher ?? ''} ${opt.collectionName}`, pref.normCol)
      ) {
        s += 30;
      }
      if (pref?.normPub && opt.publisher && normalizeTextKey(opt.publisher).includes(pref.normPub)) {
        s += 25;
      }
      if (pref?.editionHintTokens && pref.editionHintTokens.length > 0) {
        for (const tok of pref.editionHintTokens) {
          if (meta.includes(tok)) s += 15;
        }
      }
      if (!pref?.queryAsksForClub && opt.publisher && CLUB_OR_ABRIDGED_PUBLISHER_RE.test(opt.publisher)) {
        s -= 12;
      }
      if (isFrenchCandidate(opt)) s += 20;
      if (isFrancophoneIsbn(opt.isbn13)) s += 10;
      if (isExplicitNonFrenchCandidate(opt)) s -= 25;
      if (opt.bookId) s += 4;
      return s;
    };

    if (editionPrefScore(incoming) > editionPrefScore(existing)) {
      existing.isbn13 = incoming.isbn13;
      if (incoming.title) existing.title = incoming.title;
      if (incoming.publisher) existing.publisher = incoming.publisher;
      if (incoming.collectionName) existing.collectionName = incoming.collectionName;
      if (incoming.publishYear) existing.publishYear = incoming.publishYear;
      if (incoming.coverUrl) existing.coverUrl = incoming.coverUrl;
    }

    if (!existing.bookId && incoming.bookId) existing.bookId = incoming.bookId;
    if (!existing.coverUrl && incoming.coverUrl) existing.coverUrl = incoming.coverUrl;
    if (!existing.seriesName && incoming.seriesName) existing.seriesName = incoming.seriesName;
    if (!existing.volumeNumber && incoming.volumeNumber) existing.volumeNumber = incoming.volumeNumber;
    if (!existing.publisher && incoming.publisher) existing.publisher = incoming.publisher;
    if (!existing.collectionName && incoming.collectionName) existing.collectionName = incoming.collectionName;
    if (!existing.publishYear && incoming.publishYear) existing.publishYear = incoming.publishYear;
    if (!existing.language && incoming.language) existing.language = incoming.language;
    if (
      incoming.mainCategory &&
      incoming.mainCategory !== 'Autre' &&
      (!existing.mainCategory ||
        existing.mainCategory === 'Autre' ||
        (existing.mainCategoryConfidence === 'fallback' && incoming.mainCategoryConfidence === 'explicit'))
    ) {
      existing.mainCategory = incoming.mainCategory;
      existing.mainCategoryConfidence = incoming.mainCategoryConfidence;
    }
    if (existing.authors.length === 0 && incoming.authors.length > 0) existing.authors = [...incoming.authors];

    const existingCovs = existing.coverOptions ?? [];
    const seenUrls = new Set(existingCovs.map((c) => c.coverUrl));
    const incomingCovs: ResolvedBookCoverOption[] =
      incoming.coverOptions && incoming.coverOptions.length > 0
        ? incoming.coverOptions
        : incoming.coverUrl
          ? [
              {
                coverKey: incoming.coverUrl.startsWith('/api/covers/')
                  ? incoming.coverUrl.slice('/api/covers/'.length)
                  : null,
                coverUrl: incoming.coverUrl,
                label:
                  [incoming.publisher, incoming.publishYear ? `(${incoming.publishYear})` : '']
                    .filter(Boolean)
                    .join(' ') || `Édition ${incoming.isbn13}`,
                isbn13: incoming.isbn13
              }
            ]
          : [];
    for (const cov of incomingCovs) {
      if (!cov.coverUrl || seenUrls.has(cov.coverUrl)) continue;
      if (existingCovs.length >= 6) break;
      seenUrls.add(cov.coverUrl);
      existingCovs.push(cov);
    }
    existing.coverOptions = existingCovs;
  }

  /**
   * Résout en lecture seule le VRAI tome N d'une série via le graphe canonique (Wikidata + BookIdentifierService)
   * puis BnF `searchSeriesVolume` en filet de sécurité.
   */
  async resolveCanonicalSeriesVolumeOption(
    seriesName: string,
    volumeNumber: number,
    authorHint?: string,
    mediaFamily: 'graphic' | 'prose' | 'neutral' = 'neutral'
  ): Promise<ResolvedBookCandidate | null> {
    const cleanSeries = extractFranchiseBaseName(seriesName).baseName;
    let canonicalTitle: string | null = null;
    let canonicalAuthors: string[] = authorHint ? [authorHint] : [];
    let canonicalCover: string | null = null;

    try {
      const qids = this.connectors.wikidata.searchSeriesQids
        ? await this.connectors.wikidata.searchSeriesQids(cleanSeries, mediaFamily, authorHint)
        : this.connectors.wikidata.searchSeriesQid
          ? [await this.connectors.wikidata.searchSeriesQid(cleanSeries)].filter((x): x is string => Boolean(x))
          : [];

      for (const qid of qids.slice(0, 2)) {
        const works = await this.connectors.wikidata.fetchSeriesWorksByQid(qid);
        const match = works.find(
          (w) =>
            !w.isIntegral &&
            !w.isHorsSerie &&
            w.volumeNumber === volumeNumber &&
            !NON_BOOK_CANONICAL_TITLE_RE.test(w.title || '')
        );
        if (match) {
          canonicalTitle = cleanTitle(match.title);
          if (match.authors.length > 0) canonicalAuthors = match.authors;
          canonicalCover = match.coverUrl ?? null;
          break;
        }
      }
    } catch {
      // continue vers BnF
    }

    if (canonicalTitle) {
      const isbns = await this.bookIdentifier.findRankedIsbnsForSeriesVolume(
        {
          seriesName: cleanSeries,
          title: canonicalTitle,
          volumeNumber,
          authors: canonicalAuthors,
          mediaFamily,
          isIntegral: false
        },
        4
      );
      if (isbns.length > 0) {
        return {
          bookId: null,
          isbn13: isbns[0],
          siblingIsbns: isbns,
          editionCount: isbns.length,
          title: canonicalTitle,
          seriesName: cleanSeries,
          volumeNumber: String(volumeNumber),
          authors: canonicalAuthors,
          publisher: null,
          collectionName: null,
          publishYear: null,
          coverUrl: canonicalCover,
          coverOptions: canonicalCover
            ? [
                {
                  coverKey: canonicalCover.startsWith('/api/covers/')
                    ? canonicalCover.slice('/api/covers/'.length)
                    : null,
                  coverUrl: canonicalCover,
                  label: `Édition ${isbns[0]}`,
                  isbn13: isbns[0]
                }
              ]
            : [],
          isIntegral: false,
          includedVolumes: [],
          source: 'wikidata'
        };
      }
    }

    if (this.connectors.bnf.searchSeriesVolume) {
      const bnfExact = await this.connectors.bnf
        .searchSeriesVolume(cleanSeries, volumeNumber, authorHint)
        .catch(() => []);
      const valid = bnfExact.find((w) => !w.isIntegral && w.isbn13s.length > 0);
      if (valid) {
        return {
          bookId: null,
          isbn13: valid.isbn13s[0],
          siblingIsbns: valid.isbn13s,
          editionCount: Math.max(1, valid.isbn13s.length),
          title: valid.title,
          seriesName: cleanSeries,
          volumeNumber: String(volumeNumber),
          authors: valid.authors,
          publisher: valid.publisher ?? null,
          collectionName: valid.collectionName ?? null,
          publishYear: valid.publishYear ?? null,
          coverUrl: valid.coverUrl ?? null,
          coverOptions: valid.coverUrl
            ? [{ coverKey: null, coverUrl: valid.coverUrl, label: valid.publisher || 'BnF', isbn13: valid.isbn13s[0] }]
            : [],
          isIntegral: false,
          includedVolumes: [],
          source: 'bnf'
        };
      }
    }

    return null;
  }

  /**
   * Moteur unifié Étage 1A : résout une requête texte libre ou structurée en liste d'Œuvres abstraites vérifiées (ISBN-13)
   * avec statut d'ambiguïté explicite pour l'arbitrage utilisateur.
   */
  async resolve(query: TextBookQuery): Promise<TextBookResolutionResult> {
    const options: ResolvedBookCandidate[] = [];
    const maxLimit = Math.max(1, Math.min(25, query.limit ?? 6));
    const skipCovers = Boolean(query.skipCoverHydration || query.mode === 'fast' || !this.coverService);
    const allowGoogleBooks = query.allowGoogleBooks !== false;
    const excludeManualBooks = Boolean(query.excludeManualBooks);

    // 1. Pré-nettoyage d'intention unique : extrait (BD)/(manga)/(comics), "Tome N"/"t2"/"Tome II", intégrales et éditions
    const intent = parseSearchIntent({
      title: query.title,
      series: query.series,
      volumeNumber: query.volumeNumber,
      author: query.author,
      publisher: query.publisher,
      isIntegral: query.isIntegral
    });

    const explicitMedia = mapMediaHintToRequested(query.mediaHint);
    const requestedMedia: RequestedMediaHint | null = intent.requestedMedia ?? explicitMedia;
    const normPub = intent.effectivePublisher ? normalizeTextKey(intent.effectivePublisher) : '';
    const rawCol = query.collection?.trim() || '';
    const normCol = rawCol && normalizeTextKey(rawCol) !== 'poche' ? normalizeTextKey(rawCol) : '';
    const queryAsksForClub = Boolean(
      intent.effectivePublisher && CLUB_OR_ABRIDGED_PUBLISHER_RE.test(intent.effectivePublisher)
    );
    const mergePref = {
      normPub,
      normCol,
      editionHintTokens: intent.editionHintTokens,
      queryAsksForClub
    };
    const pushOpt = (opt: ResolvedBookCandidate | null) =>
      this.mergeOptionIntoAbstractList(options, opt, mergePref, query.excludeIsbns);

    // 1A. Si ISBN fourni directement -> Catalogue Central local d'abord, puis cycle complet multi-sources (BnF, SUDOC, Inventaire, Google Books, Open Library)
    let matchedByExplicitIsbn = false;
    if (query.isbn) {
      const cleanIsbn = isbnUtil.normalizeToIsbn13(query.isbn);
      if (cleanIsbn) {
        if (!query.skipLocal) {
          const localBook = this.catalogRepo.findBookByIsbn13(cleanIsbn);
          if (localBook && (!excludeManualBooks || localBook.source_origin !== 'manual')) {
            const localOpt = this.buildLocalAbstractOption(localBook);
            if (localOpt) {
              pushOpt(localOpt);
              return {
                options: options.slice(0, maxLimit),
                verdict: options.length > 0 ? 'unambiguous' : 'unresolved',
                skippedExternalNetwork: true,
                approximateMatch: false
              };
            }
          }
        }
        // Sources gratuites/illimitées d'abord (BnF, SUDOC, Inventaire, Open Library) ;
        // Google Books (quota journalier 1 000 req/j) uniquement en dernier recours si autorisé et si aucune des 4 n'a trouvé l'ISBN.
        const [bnfRes, sudocRes, invRes, olRes] = await Promise.allSettled([
          this.connectors.bnf.lookupByIsbn(cleanIsbn),
          this.connectors.sudoc.lookupByIsbn(cleanIsbn),
          this.connectors.inventaire.lookupByIsbn(cleanIsbn),
          this.connectors.openLibrary.lookupByIsbn(cleanIsbn)
        ]);
        for (const res of [bnfRes, sudocRes, invRes, olRes]) {
          if (res.status === 'fulfilled' && res.value) {
            pushOpt(toResolvedCandidate(res.value));
          }
        }
        if (options.length === 0 && allowGoogleBooks) {
          try {
            const gbRec = await this.connectors.googleBooks.lookupByIsbn(cleanIsbn);
            if (gbRec) pushOpt(toResolvedCandidate(gbRec));
          } catch {
            // Google Books optionnel
          }
        }
        if (options.length > 0) {
          matchedByExplicitIsbn = true;
        }
      }
    }

    const hasTextHints = Boolean(
      intent.cleanTitle || intent.cleanSeries || intent.cleanAuthor || query.rawText?.trim()
    );
    if (query.isbn && !matchedByExplicitIsbn && !hasTextHints) {
      return {
        options: [],
        verdict: 'unresolved',
        skippedExternalNetwork: false,
        approximateMatch: false
      };
    }

    const cleanSeries = intent.cleanSeries;
    const cleanTitleIn = intent.cleanTitle;
    const relaxedSeries = intent.relaxedSeries;
    const relaxedTitle = intent.relaxedTitle;
    const cleanAuthor = intent.cleanAuthor;
    const normSeries = normalizeTextKey(cleanSeries);
    const normTitle = normalizeTextKey(cleanTitleIn);
    const volNumStr = intent.volumeNumber ?? '';
    const volNum = intent.volumeNumeric;
    const wantsIntegral = intent.wantsIntegral;
    const mediaFamily: 'graphic' | 'prose' | 'neutral' =
      requestedMedia === 'Roman' ? 'prose' : requestedMedia ? 'graphic' : 'neutral';

    const matchesEditionHints = (opt: ResolvedBookCandidate): boolean => {
      const meta = `${opt.title} ${opt.seriesName ?? ''} ${opt.publisher ?? ''} ${opt.collectionName ?? ''}`;
      const normMeta = normalizeTextKey(meta);
      if (normCol && !allEditionTokensPresent(meta, rawCol || normCol)) return false;
      if (intent.editionHintTokens.length === 0) return true;
      return intent.editionHintTokens.some((tok) => normMeta.includes(tok));
    };

    const matchesAuthorParts = (opt: ResolvedBookCandidate): boolean => {
      if (intent.allAuthorParts.length === 0) return true;
      if (opt.authors.length === 0) return false;
      return opt.authors.some((a) => intent.allAuthorParts.some((p) => matchesAuthorName(a, p)));
    };

    const sigSeriesQuery = stripGenericRelevanceWords(relaxedSeries || cleanSeries);
    const sigTitleQuery = stripGenericRelevanceWords(relaxedTitle || cleanTitleIn);
    const distinctiveTitleCore = stripSeriesTokensFromTitle(relaxedTitle || cleanTitleIn, relaxedSeries || cleanSeries);
    const hasDistinctiveTitle = Boolean(
      (cleanSeries || relaxedSeries) &&
        cleanTitleIn &&
        distinctiveTitleCore.length >= 4 &&
        !isGenericVolumeTitle(cleanTitleIn, cleanSeries || relaxedSeries)
    );
    const hasStrongDistinctiveTitleMatch = (opt: ResolvedBookCandidate): boolean => {
      if (!hasDistinctiveTitle || distinctiveTitleCore.length < 5) return false;
      const optTitleFull = `${opt.title} ${opt.subtitle ?? ''}`.trim();
      const tOverlap = tokenOverlapRatio(distinctiveTitleCore, optTitleFull);
      if (tOverlap < 0.7) return false;
      if (intent.allAuthorParts.length > 0) {
        if (opt.authors.length > 0) {
          return matchesAuthorParts(opt);
        }
        // Si la source externe (ex. fiche œuvre Inventaire.io) omet totalement le champ auteur
        // mais que le titre distinctif long (>= 10 car.) concorde quasiment à l'identique sur une édition FR,
        // laisser passer afin que l'Étage 2 (SUDOC/BnF/Inventaire par ISBN) valide et complète les auteurs.
        return tOverlap >= 0.85 && distinctiveTitleCore.length >= 10 && isFrenchCandidate(opt);
      }
      return true;
    };

    // 2. Recherche Catalogue Central local d'abord (0 appel réseau si l'Œuvre abstraite est déjà en base et compatible)
    if (!matchedByExplicitIsbn && !query.skipLocal && (cleanTitleIn || cleanSeries)) {
      const local = this.catalogRepo.searchLocalCatalog({
        titleNorm: relaxedTitle ? normalizeTextKey(relaxedTitle) : cleanTitleIn ? normTitle : undefined,
        seriesNorm: relaxedSeries ? normalizeTextKey(relaxedSeries) : cleanSeries ? normSeries : undefined,
        volumeNumber: volNum,
        authorNorm: cleanAuthor ? normalizeTextKey(cleanAuthor) : undefined,
        collectionNorm: normCol || undefined,
        publisherNorm: intent.effectivePublisher ? normalizeTextKey(intent.effectivePublisher) : undefined,
        limit: 8
      });
      for (const b of local.books) {
        if (excludeManualBooks && b.source_origin === 'manual') continue;
        pushOpt(this.buildLocalAbstractOption(b));
      }

      const localCompatible = (o: ResolvedBookCandidate): boolean => {
        if (o.source !== 'local') return false;
        if (requestedMedia && !matchesRequestedMediaExact(o.mainCategory, requestedMedia)) return false;
        if (intent.allAuthorParts.length > 0 && o.authors.length > 0 && !matchesAuthorParts(o)) return false;
        if ((intent.editionHintTokens.length > 0 || Boolean(normCol)) && !matchesEditionHints(o)) return false;
        if (wantsIntegral && !o.isIntegral) return false;
        return true;
      };

      const hintSeriesKey = extractFranchiseBaseName(relaxedSeries || cleanSeries || relaxedTitle || cleanTitleIn).normalizedKey;
      const isLocalExactVolumeMatch = (o: ResolvedBookCandidate): boolean => {
        if (!localCompatible(o) || o.isIntegral) return false;
        const optVol = normalizeSeriesNumber(o.volumeNumber);
        if (optVol !== volNumStr) return false;
        if (hasDistinctiveTitle) {
          const optTitleFull = `${o.title} ${o.subtitle ?? ''}`.trim();
          const tOv = tokenOverlapRatio(distinctiveTitleCore, optTitleFull);
          if (tOv < 0.45 && !normalizeTextKey(optTitleFull).includes(distinctiveTitleCore)) {
            return false;
          }
        }
        if (!hintSeriesKey) return true;
        const optSeriesKey = extractFranchiseBaseName(o.seriesName || '').normalizedKey;
        return (
          optSeriesKey === hintSeriesKey ||
          tokenOverlapRatio(relaxedSeries || cleanSeries || relaxedTitle || cleanTitleIn, `${o.seriesName ?? ''} ${o.title}`) >= 0.65
        );
      };
      const hasLocalExactVolume =
        volNumStr.length > 0 && !wantsIntegral && options.some(isLocalExactVolumeMatch);
      const isLocalExactSeriesTitleMatch = (o: ResolvedBookCandidate): boolean => {
        if (!localCompatible(o)) return false;
        const optSeriesKey = extractFranchiseBaseName(o.seriesName || '').normalizedKey;
        const optTitleFull = `${o.title} ${o.subtitle ?? ''}`.trim();
        return (
          optSeriesKey === extractFranchiseBaseName(cleanSeries).normalizedKey &&
          tokenOverlapRatio(cleanTitleIn, optTitleFull) >= 0.85
        );
      };
      const hasLocalExactSeriesTitle =
        Boolean(cleanSeries && cleanTitleIn) &&
        !isGenericVolumeTitle(cleanTitleIn, cleanSeries) &&
        options.some(isLocalExactSeriesTitleMatch);
      const hasLocalExactStandaloneTitle =
        Boolean(cleanTitleIn) &&
        !cleanSeries &&
        !volNumStr &&
        normTitle.length >= 5 &&
        options.some((o) => localCompatible(o) && normalizeTextKey(o.title) === normTitle);

      if (hasLocalExactVolume || hasLocalExactSeriesTitle || hasLocalExactStandaloneTitle) {
        const localMatchRank = (o: ResolvedBookCandidate): number => {
          let r = 0;
          if (hasLocalExactVolume && isLocalExactVolumeMatch(o)) r += 100;
          if (hasLocalExactSeriesTitle && isLocalExactSeriesTitleMatch(o)) r += 80;
          if (hasLocalExactStandaloneTitle && localCompatible(o) && normalizeTextKey(o.title) === normTitle) r += 90;
          if (Boolean(o.isIntegral) === wantsIntegral) r += 20;
          return r;
        };
        options.sort((a, b) => {
          const rankDiff = localMatchRank(b) - localMatchRank(a);
          if (rankDiff !== 0) return rankDiff;
          return (b.editionCount ?? 1) - (a.editionCount ?? 1);
        });
        const sliced = options.slice(0, maxLimit);
        return {
          options: sliced,
          verdict: sliced.length === 1 ? 'unambiguous' : sliced.length > 1 ? 'ambiguous' : 'unresolved',
          skippedExternalNetwork: true,
          approximateMatch: false
        };
      }
    }

    // 3A. Si Série + N° de tome demandé non encore en base -> résolution canonique Série->Tome (Wikidata + BookIdentifier)
    const seriesHint = relaxedSeries || cleanSeries || (volNum !== null ? (relaxedTitle || cleanTitleIn) : '');
    if (!matchedByExplicitIsbn && seriesHint && volNum !== null && !wantsIntegral) {
      const canonicalOpt = await this.resolveCanonicalSeriesVolumeOption(seriesHint, volNum, cleanAuthor, mediaFamily);
      if (canonicalOpt) {
        // Si un titre distinctif d'album est aussi fourni (ex. OCR dos de livre "ASTÉRIX ET LA TRANSITALIQUE #41"),
        // ne pas retenir un tome canonique dont le titre contredit totalement le titre lu (numéro mal lu ou spin-off)
        const canonicalMatchesDistinctiveTitle =
          !hasDistinctiveTitle ||
          tokenOverlapRatio(distinctiveTitleCore, canonicalOpt.title) >= 0.3 ||
          normalizeTextKey(canonicalOpt.title).includes(distinctiveTitleCore);
        if (canonicalMatchesDistinctiveTitle) {
          pushOpt(canonicalOpt);
        }
      }

      if (query.includeCoveringIntegrals && this.connectors.bnf.searchSeriesIntegrals) {
        const integrals = await this.connectors.bnf.searchSeriesIntegrals(seriesHint, 15).catch(() => []);
        const covering = integrals.filter((it) => (it.includedVolumes ?? []).includes(String(volNum)));
        for (const it of covering.slice(0, 2)) {
          if (!it.isbn13s[0]) continue;
          pushOpt({
            bookId: null,
            isbn13: it.isbn13s[0],
            siblingIsbns: it.isbn13s,
            editionCount: Math.max(1, it.isbn13s.length),
            title: it.title,
            seriesName: extractFranchiseBaseName(seriesHint).baseName,
            volumeNumber: it.volumeLabel ?? 'Intégrale',
            authors: it.authors,
            publisher: it.publisher ?? null,
            collectionName: it.collectionName ?? null,
            publishYear: it.publishYear ?? null,
            coverUrl: it.coverUrl ?? null,
            coverOptions: it.coverUrl
              ? [{ coverKey: null, coverUrl: it.coverUrl, label: it.publisher || 'Intégrale BnF', isbn13: it.isbn13s[0] }]
              : [],
            isIntegral: true,
            includedVolumes: it.includedVolumes ?? [],
            source: 'bnf'
          });
        }
      }
    }

    // 3A-bis. Si une intégrale/coffret est demandée -> recherche dédiée BnF Intégrales
    const integralQueryBase = intent.integralSeriesBase || seriesHint;
    if (!matchedByExplicitIsbn && wantsIntegral && integralQueryBase && this.connectors.bnf.searchSeriesIntegrals) {
      const integrals = await this.connectors.bnf.searchSeriesIntegrals(integralQueryBase, 15).catch(() => []);
      const filteredIntegrals =
        intent.integralRange.length >= 2
          ? integrals
              .filter((x) => {
                const inc = x.includedVolumes ?? [];
                return inc.length === 0 || intent.integralRange.some((v) => inc.includes(v));
              })
              .sort((a, b) => {
                const aMatches = intent.integralRange.filter((v) => (a.includedVolumes ?? []).includes(v)).length;
                const bMatches = intent.integralRange.filter((v) => (b.includedVolumes ?? []).includes(v)).length;
                return bMatches - aMatches;
              })
          : volNum !== null
            ? integrals.filter(
                (x) => (x.includedVolumes ?? []).includes(String(volNum)) || x.volumeNumber === volNum
              )
            : integrals;

      for (const it of (filteredIntegrals.length > 0 ? filteredIntegrals : integrals).slice(0, 4)) {
        if (!it.isbn13s[0]) continue;
        pushOpt({
          bookId: null,
          isbn13: it.isbn13s[0],
          siblingIsbns: it.isbn13s,
          editionCount: Math.max(1, it.isbn13s.length),
          title: it.title,
          seriesName: extractFranchiseBaseName(integralQueryBase).baseName,
          volumeNumber: it.volumeLabel ?? 'Intégrale',
          authors: it.authors,
          publisher: it.publisher ?? null,
          collectionName: it.collectionName ?? null,
          publishYear: it.publishYear ?? null,
          coverUrl: it.coverUrl ?? null,
          coverOptions: it.coverUrl
            ? [{ coverKey: null, coverUrl: it.coverUrl, label: it.publisher || 'Intégrale BnF', isbn13: it.isbn13s[0] }]
            : [],
          isIntegral: true,
          includedVolumes: it.includedVolumes ?? [],
          mainCategory: classifyBookMetadata({
            title: it.title,
            series: integralQueryBase,
            publisher: it.publisher ?? undefined,
            collection: it.collectionName ?? undefined,
            deweyCode: it.deweyCode ?? undefined,
            rawSubjects: it.rawSubjects,
            contentKind: it.contentKind,
            originalLanguage: it.originalLanguage ?? undefined
          }).mainCategory,
          source: 'bnf'
        });
      }
    }

    // 3B. Cascade externe progressive (BnF SRU + Inventaire.io) agrégée par Œuvre abstraite
    const runExternalPass = async (titleQuery: string, authorQuery?: string, bnfLimit = 10) => {
      if (!titleQuery && !authorQuery) return;
      const bnfHits = await this.connectors.bnf
        .searchByTitleAndAuthor(titleQuery, authorQuery, bnfLimit)
        .catch(() => []);
      for (const hit of bnfHits) {
        pushOpt(toResolvedCandidate(hit));
      }

      const bnfMatchedTargetVol = Boolean(
        volNumStr && bnfHits.some((h) => normalizeSeriesNumber(h.volumeNumber) === volNumStr)
      );
      const needsInventaireFallback =
        Boolean(titleQuery && this.connectors.inventaire.searchByText) &&
        (bnfHits.length === 0 || (Boolean(volNumStr) && !bnfMatchedTargetVol && bnfHits.length < 2));

      if (needsInventaireFallback && this.connectors.inventaire.searchByText) {
        const rawInvHits = await this.connectors.inventaire.searchByText(titleQuery, 4).catch(() => []);
        const invHits = rawInvHits.filter((hit) => {
          const candidateText = `${hit.seriesName ?? ''} ${hit.title ?? ''}`.trim();
          return tokenOverlapRatio(titleQuery, candidateText) >= 0.4;
        });
        for (const hit of invHits) {
          pushOpt(toResolvedCandidate(hit));
        }
      }
    };

    const hasTargetVolumeMatch = () =>
      Boolean(
        volNumStr &&
          options.some(
            (o) =>
              !o.isIntegral &&
              normalizeSeriesNumber(o.volumeNumber) === volNumStr &&
              (!requestedMedia || matchesRequestedMediaExact(o.mainCategory, requestedMedia))
          )
      );

    const hasRequestedMediaMatch = () =>
      !requestedMedia || options.some((o) => matchesRequestedMediaExact(o.mainCategory, requestedMedia));

    const combinedTitle =
      cleanSeries && cleanTitleIn && !normTitle.includes(normSeries)
        ? `${cleanSeries} ${cleanTitleIn}`
        : cleanTitleIn || cleanSeries;

    const normRelaxedTitle = normalizeTextKey(relaxedTitle);
    const normRelaxedSeries = normalizeTextKey(relaxedSeries);
    const relaxedCombined =
      relaxedSeries && relaxedTitle && !normRelaxedTitle.includes(normRelaxedSeries)
        ? `${relaxedSeries} ${relaxedTitle}`
        : relaxedTitle || relaxedSeries;

    const hasHighConfidenceMatch = () =>
      options.some((o) => {
        if (!isFrenchCandidate(o)) return false;
        if (requestedMedia && !matchesRequestedMediaExact(o.mainCategory, requestedMedia)) return false;
        if (wantsIntegral && !o.isIntegral) return false;
        if (volNumStr && !wantsIntegral && normalizeSeriesNumber(o.volumeNumber) !== volNumStr) return false;
        if (intent.allAuthorParts.length > 0 && o.authors.length > 0 && !matchesAuthorParts(o)) return false;
        if (normCol && !matchesEditionHints(o)) return false;
        if (
          !hasDistinctiveTitle &&
          (relaxedSeries || cleanSeries) &&
          o.seriesName &&
          isSpinOffSeriesExtension(relaxedSeries || cleanSeries, o.seriesName)
        ) {
          return false;
        }
        if (hasDistinctiveTitle) {
          const optTitleFull = `${o.title} ${o.subtitle ?? ''}`.trim();
          return tokenOverlapRatio(distinctiveTitleCore, optTitleFull) >= 0.65;
        }
        const candText = `${o.seriesName ?? ''} ${o.title}`;
        const sigTarget = stripGenericRelevanceWords(relaxedTitle || cleanTitleIn || relaxedSeries || cleanSeries);
        return sigTarget.length >= 3 && tokenOverlapRatio(sigTarget, candText) >= 0.65;
      });

    // Passe A : requête stricte nettoyée
    if (!matchedByExplicitIsbn) {
      if (combinedTitle) {
        await runExternalPass(combinedTitle, cleanAuthor, requestedMedia ? 15 : 12);
      } else if (cleanAuthor) {
        await runExternalPass('', cleanAuthor, 20);
      }
    }

    // Passe A-collection : si une collection précise (ex. Urban Nomad) est demandée et pas encore vue -> BnF plein texte ciblé
    if (!matchedByExplicitIsbn && normCol && !options.some((o) => matchesEditionHints(o)) && combinedTitle && this.connectors.bnf.searchAnywhere) {
      const colHits = await this.connectors.bnf
        .searchAnywhere(`${relaxedCombined || combinedTitle} ${rawCol}`, 12)
        .catch(() => []);
      for (const hit of colHits) {
        pushOpt(toResolvedCandidate(hit));
      }
    }

    // Passe A-media : si un média explicite (BD/Manga/Comics) était demandé et aucun résultat ne matche encore ce média
    if (!matchedByExplicitIsbn && requestedMedia && requestedMedia !== 'Roman' && !hasRequestedMediaMatch()) {
      const mediaBase = relaxedCombined || combinedTitle;
      const mediaKeyword =
        requestedMedia === 'Manga' ? 'manga' : requestedMedia === 'Comics' ? 'comics' : 'bande dessinée';
      if (mediaBase) {
        const mediaQuery = volNumStr && !wantsIntegral ? `${mediaBase} ${volNumStr}` : `${mediaBase} ${mediaKeyword}`;
        await runExternalPass(mediaQuery, cleanAuthor, 15);
        if (!hasRequestedMediaMatch() && mediaQuery !== `${mediaBase} ${mediaKeyword}`) {
          await runExternalPass(`${mediaBase} ${mediaKeyword}`, cleanAuthor, 15);
        }
      }
    }

    // Passe B : recherche ciblée du tome N de la série
    if (!matchedByExplicitIsbn && !hasHighConfidenceMatch()) {
      if (volNumStr && !wantsIntegral && !hasTargetVolumeMatch()) {
        const volBase = relaxedSeries || cleanSeries || relaxedTitle || cleanTitleIn;
        if (volBase) {
          await runExternalPass(`${volBase} ${volNumStr}`, cleanAuthor, 15);
        }
        if (!hasTargetVolumeMatch() && cleanSeries) {
          await runExternalPass(cleanSeries, cleanAuthor, 25);
        }
      } else if (options.length < 2 && cleanSeries) {
        await runExternalPass(cleanSeries, cleanAuthor, 25);
      }
    }

    // Passe C1 : titre distinctif seul (ex. méta-série BD Gest "Monde d'Aquilon (Le)" -> BnF "Elfes",
    //            spin-off "La Jeunesse de Blueberry", faute de frappe préfixe "A stérix chez Rahazade" ou tome décalé)
    if (
      !matchedByExplicitIsbn &&
      cleanTitleIn &&
      hasDistinctiveTitle &&
      !hasHighConfidenceMatch() &&
      !options.some((o) => hasStrongDistinctiveTitleMatch(o))
    ) {
      if (cleanTitleIn !== combinedTitle) {
        await runExternalPass(cleanTitleIn, cleanAuthor, 12);
      }
      // Récupération d'une faute d'espace dans un mot du titre (ex. "A stérix chez Rahazade" -> "Astérix chez Rahazade")
      const collapsedSpaceTitle = cleanTitleIn
        .replace(/(?:^|\s)([a-zà-ÿ])\s+([a-zà-ÿ]{3,})/gi, (m, a: string, b: string) => {
          const joined = `${a}${b}`;
          if (normSeries && normalizeTextKey(joined) === normSeries) {
            return m.startsWith(' ') ? ` ${joined}` : joined;
          }
          return m;
        })
        .trim();
      if (
        collapsedSpaceTitle &&
        normalizeTextKey(collapsedSpaceTitle) !== normalizeTextKey(cleanTitleIn) &&
        !options.some((o) => hasStrongDistinctiveTitleMatch(o))
      ) {
        await runExternalPass(collapsedSpaceTitle, cleanAuthor, 12);
      }
      // Requête ciblée Série + mots distinctifs hors série (ex. "Astérix Rahazade") si aucun titre fort trouvé
      if (cleanSeries && !options.some((o) => hasStrongDistinctiveTitleMatch(o))) {
        const distinctOnly = distinctiveTitleCore
          .split(' ')
          .filter((w) => w.length >= 4 && !normSeries.includes(w))
          .slice(0, 3)
          .join(' ');
        if (distinctOnly.length >= 4) {
          await runExternalPass(`${cleanSeries} ${distinctOnly}`, cleanAuthor, 12);
        }
      }
      if (
        !options.some((o) => hasStrongDistinctiveTitleMatch(o)) &&
        intent.allAuthorParts.length >= 2
      ) {
        const secondAuthor = intent.allAuthorParts[1];
        if (secondAuthor) {
          await runExternalPass(cleanTitleIn, secondAuthor, 10);
        }
      }
      if (
        !options.some((o) => hasStrongDistinctiveTitleMatch(o)) &&
        cleanAuthor &&
        distinctiveTitleCore.length >= 6
      ) {
        await runExternalPass(cleanTitleIn, undefined, 10);
      }
    }

    // Passe C2 : secours relâché sans qualificatifs d'édition/éditeur
    if (
      !matchedByExplicitIsbn &&
      !hasHighConfidenceMatch() &&
      (options.length === 0 || (volNumStr && !wantsIntegral && !hasTargetVolumeMatch())) &&
      relaxedCombined &&
      normalizeTextKey(relaxedCombined) !== normalizeTextKey(combinedTitle)
    ) {
      await runExternalPass(
        volNumStr && !wantsIntegral ? `${relaxedCombined} ${volNumStr}` : relaxedCombined,
        cleanAuthor,
        15
      );
      if (options.length === 0) {
        await runExternalPass(relaxedCombined, cleanAuthor, 15);
      }
    }

    // Passe C2-bis : intégrale / coffret sans résultat avec libellé complet
    if (
      !matchedByExplicitIsbn &&
      wantsIntegral &&
      options.length === 0 &&
      integralQueryBase &&
      normalizeTextKey(integralQueryBase).length >= 3
    ) {
      await runExternalPass(`${integralQueryBase} intégrale`, cleanAuthor, 12);
      if (options.length === 0) {
        await runExternalPass(integralQueryBase, cleanAuthor, 15);
      }
      if (options.length === 0 && cleanAuthor) {
        await runExternalPass(`${integralQueryBase} intégrale`, undefined, 12);
      }
    }

    // Passe C3 : bascule '&' -> 'et'
    if (
      !matchedByExplicitIsbn &&
      options.length === 0 &&
      (combinedTitle.includes('&') || relaxedCombined.includes('&'))
    ) {
      const etQuery = (relaxedCombined || combinedTitle).replace(/\s*&\s*/g, ' et ').replace(/\s+/g, ' ').trim();
      if (etQuery && etQuery !== combinedTitle) {
        await runExternalPass(etQuery, cleanAuthor, 12);
      }
    }

    // Passe D : secours pseudonyme / co-auteur absent de BnF
    const titleFallbackQuery = relaxedTitle || cleanTitleIn || relaxedSeries || cleanSeries;
    if (
      !matchedByExplicitIsbn &&
      options.length === 0 &&
      cleanAuthor &&
      titleFallbackQuery &&
      stripGenericRelevanceWords(titleFallbackQuery).length >= 5 &&
      !isGenericVolumeTitle(titleFallbackQuery, cleanSeries)
    ) {
      await runExternalPass(
        volNumStr && !wantsIntegral ? `${titleFallbackQuery} ${volNumStr}` : titleFallbackQuery,
        undefined,
        10
      );
      if (options.length === 0 && volNumStr && !wantsIntegral) {
        await runExternalPass(titleFallbackQuery, undefined, 10);
      }
    }

    // Garde-fou anti-hors-sujet
    const primaryQueryText = relaxedCombined || combinedTitle;
    const sigPrimaryQuery = stripGenericRelevanceWords(primaryQueryText) || normalizeTextKey(primaryQueryText);

    const computeRelevanceOverlap = (opt: ResolvedBookCandidate, queryOverride?: string): number => {
      const candText = `${opt.seriesName ?? ''} ${opt.title} ${opt.subtitle ?? ''}`.trim();
      const target = queryOverride
        ? stripGenericRelevanceWords(queryOverride) || normalizeTextKey(queryOverride)
        : sigPrimaryQuery;
      const scores = [target ? tokenOverlapRatio(target, candText) : 0];
      if (!queryOverride) {
        if (sigTitleQuery) scores.push(tokenOverlapRatio(sigTitleQuery, candText));
        if (sigSeriesQuery) scores.push(tokenOverlapRatio(sigSeriesQuery, candText));
      }
      const normCandTitle = normalizeTextKey(opt.title);
      const normCandSubtitle = normalizeTextKey(opt.subtitle ?? '');
      const normCandSeries = normalizeTextKey(opt.seriesName ?? '');
      if (
        target.length >= 4 &&
        !target.includes(' ') &&
        ((normCandTitle && getLevenshteinDistance(target, normCandTitle) <= 2) ||
          (normCandSubtitle && getLevenshteinDistance(target, normCandSubtitle) <= 2) ||
          (normCandSeries && getLevenshteinDistance(target, normCandSeries) <= 2))
      ) {
        scores.push(0.8);
      }
      return Math.max(...scores);
    };

    const filterRelevant = (list: ResolvedBookCandidate[]): ResolvedBookCandidate[] => {
      if (sigPrimaryQuery.length < 2) return list;
      return list.filter((opt) => {
        // Autorise une identification forte par titre distinctif + auteur même si la convention de méta-série diverge
        // (ex. BD Gest "Monde d'Aquilon (Le)" vs BnF "Elfes", "I.R.$." vs "IRS, All Watcher")
        if (hasStrongDistinctiveTitleMatch(opt)) return true;

        if (sigSeriesQuery.length >= 2) {
          const candText = `${opt.seriesName ?? ''} ${opt.title}`.trim();
          const sKey = extractFranchiseBaseName(relaxedSeries || cleanSeries).normalizedKey;
          const oKey = opt.seriesName ? extractFranchiseBaseName(opt.seriesName).normalizedKey : '';
          const sameFranchise = Boolean(sKey && oKey && sKey === oKey);
          const seriesOverlap = tokenOverlapRatio(sigSeriesQuery, candText);
          const normCandSeries = normalizeTextKey(opt.seriesName ?? '');
          const closeSeries = Boolean(
            !sigSeriesQuery.includes(' ') &&
              sigSeriesQuery.length >= 4 &&
              normCandSeries &&
              getLevenshteinDistance(sigSeriesQuery, normCandSeries) <= 2
          );
          if (!sameFranchise && seriesOverlap < 0.35 && !closeSeries) {
            return false;
          }
        }

        const overlap = computeRelevanceOverlap(opt);
        if (overlap >= 0.25) return true;
        if (cleanSeries && opt.seriesName) {
          const sKey = extractFranchiseBaseName(relaxedSeries || cleanSeries).normalizedKey;
          const oKey = extractFranchiseBaseName(opt.seriesName).normalizedKey;
          if (sKey && oKey && sKey === oKey) return true;
        }
        return false;
      });
    };

    let relevantOptions = matchedByExplicitIsbn ? options : filterRelevant(options);
    let approximateMatch = false;

    // Entonnoir de secours strict (F1-F3) déclenché uniquement si 0 résultat pertinent,
    // OU si un titre distinctif d'album a été fourni et qu'aucun candidat retenu ne concorde encore avec ce titre
    // (ex. BnF ne connaît que le T.2 de Castan alors que l'utilisateur cherche le T.4 "Le gambit du tigre").
    const omniboxRawSource = [query.series, query.title].filter(Boolean).join(' ').trim();
    const missingDistinctiveTitleMatch =
      hasDistinctiveTitle &&
      relevantOptions.length > 0 &&
      !relevantOptions.some((o) => {
        const full = `${o.title} ${o.subtitle ?? ''}`.trim();
        return (
          tokenOverlapRatio(distinctiveTitleCore, full) >= 0.35 ||
          normalizeTextKey(full).includes(distinctiveTitleCore)
        );
      });
    if (!matchedByExplicitIsbn && (relevantOptions.length === 0 || missingDistinctiveTitleMatch) && omniboxRawSource.length >= 4) {
      const omniboxCandidates: ResolvedBookCandidate[] = [];
      const pushFallback = (opt: ResolvedBookCandidate | null) =>
        this.mergeOptionIntoAbstractList(omniboxCandidates, opt, mergePref, query.excludeIsbns);

      // Secours F1 : BnF recherche globale `bib.anywhere`
      const primaryLastName = extractAuthorLastNameForQuery(cleanAuthor);
      const fallbackBaseText =
        wantsIntegral && integralQueryBase ? integralQueryBase : relaxedCombined || combinedTitle;
      const cleanFallbackTitle = fallbackBaseText.replace(/[?¿!¡&]+/g, ' ').replace(/\s+/g, ' ').trim();
      const anywhereQuery = [cleanFallbackTitle, primaryLastName].filter(Boolean).join(' ').trim();
      if (anywhereQuery && this.connectors.bnf.searchAnywhere) {
        const anyHits = await this.connectors.bnf.searchAnywhere(anywhereQuery, 12).catch(() => []);
        for (const hit of anyHits) {
          const opt = toResolvedCandidate(hit);
          if (!opt) continue;
          const fullCand = `${opt.seriesName ?? ''} ${opt.title} ${opt.authors.join(' ')}`.trim();
          const titleCand = `${opt.seriesName ?? ''} ${opt.title}`.trim();
          const fullOverlap = tokenOverlapRatio(sigPrimaryQuery, fullCand);
          const titleOverlap = tokenOverlapRatio(sigPrimaryQuery, titleCand);
          if (fullOverlap >= 0.45 && titleOverlap >= 0.25) {
            pushFallback(opt);
          }
        }
      }

      // Secours F2 : découpage intelligent Titre / Auteur
      if (omniboxCandidates.length === 0 && !query.author?.trim()) {
        const splits = buildOmniboxSplitCandidates(omniboxRawSource);
        for (const split of splits) {
          const splitQuery = split.volumeNumber ? `${split.titlePart} ${split.volumeNumber}` : split.titlePart;
          const splitHits = await this.connectors.bnf
            .searchByTitleAndAuthor(splitQuery, split.authorPart, 8)
            .catch(() => []);
          const fallbackHits =
            splitHits.length === 0 && split.volumeNumber
              ? await this.connectors.bnf.searchByTitleAndAuthor(split.titlePart, split.authorPart, 8).catch(() => [])
              : splitHits;

          const sigSplitTitle = stripGenericRelevanceWords(split.titlePart) || normalizeTextKey(split.titlePart);
          for (const hit of fallbackHits) {
            const opt = toResolvedCandidate(hit);
            if (!opt) continue;
            const titleCand = `${opt.seriesName ?? ''} ${opt.title}`.trim();
            const titleMatches =
              tokenOverlapRatio(sigSplitTitle, titleCand) >= 0.4 ||
              (sigSplitTitle.length >= 4 &&
                !sigSplitTitle.includes(' ') &&
                getLevenshteinDistance(sigSplitTitle, normalizeTextKey(opt.title)) <= 2);
            const authorMatches = opt.authors.some((a) => matchesAuthorName(a, split.authorPart));
            if (titleMatches && authorMatches) {
              pushFallback(opt);
            }
          }
          if (omniboxCandidates.length > 0) break;
        }
      }

      // Secours F3 : Open Library (gratuit/illimité) d'abord, puis Google Books en strict DERNIER RECOURS (économie quota 1 000/j)
      if (omniboxCandidates.length === 0) {
        const officialQuery = [
          cleanFallbackTitle,
          primaryLastName,
          volNumStr && !wantsIntegral ? volNumStr : ''
        ]
          .filter(Boolean)
          .join(' ')
          .trim();
        const tryOfficialHits = (hits: SourceCandidateRecord[]) => {
          for (const hit of hits) {
            const opt = toResolvedCandidate(hit);
            if (!opt) continue;
            const titleCand = `${opt.seriesName ?? ''} ${opt.title} ${opt.subtitle ?? ''}`.trim();
            const fullCand = `${titleCand} ${opt.authors.join(' ')}`.trim();
            const titleOverlap = Math.max(
              tokenOverlapRatio(sigPrimaryQuery, titleCand),
              hasDistinctiveTitle ? tokenOverlapRatio(distinctiveTitleCore, titleCand) : 0
            );
            const fullOverlap = tokenOverlapRatio(sigPrimaryQuery, fullCand);
            const authorOk =
              intent.allAuthorParts.length === 0 || opt.authors.length === 0 || matchesAuthorParts(opt);
            if (authorOk && (titleOverlap >= 0.4 || (fullOverlap >= 0.5 && titleOverlap >= 0.25))) {
              pushFallback(opt);
            }
          }
        };

        if (officialQuery && this.connectors.openLibrary.searchByText) {
          const olHits = await this.connectors.openLibrary.searchByText(officialQuery, 6).catch(() => []);
          tryOfficialHits(olHits);
        }

        if (omniboxCandidates.length === 0 && allowGoogleBooks) {
          if (officialQuery && this.connectors.googleBooks.searchByText) {
            const gbHits = await this.connectors.googleBooks.searchByText(officialQuery, 6).catch(() => []);
            tryOfficialHits(gbHits);
          } else if (this.connectors.googleBooks.searchByTitleAndAuthor && (relaxedCombined || combinedTitle)) {
            const gbHits = await this.connectors.googleBooks
              .searchByTitleAndAuthor(relaxedCombined || combinedTitle, cleanAuthor, 6)
              .catch(() => []);
            tryOfficialHits(gbHits);
          }
        }
      }

      if (omniboxCandidates.length > 0) {
        if (missingDistinctiveTitleMatch) {
          for (const cand of omniboxCandidates) {
            this.mergeOptionIntoAbstractList(relevantOptions, cand, mergePref, query.excludeIsbns);
          }
        } else {
          relevantOptions = omniboxCandidates;
        }
      }
    }

    // Secours F4 (propositions approximatives) : UNIQUEMENT si 0 candidat n'a survécu aux passes strictes + F1-F3
    if (!matchedByExplicitIsbn && relevantOptions.length === 0) {
      const rawHintText = [query.rawText, query.series, query.title].filter(Boolean).join(' ').trim();
      const distinctiveWords = Array.from(
        new Set(
          (stripGenericRelevanceWords(rawHintText) || normalizeTextKey(rawHintText))
            .split(/\s+/)
            .filter((w) => w.length >= 4 && !/^\d+$/.test(w))
        )
      ).sort((a, b) => b.length - a.length);

      const softCandidates: ResolvedBookCandidate[] = [];
      const pushSoft = (opt: ResolvedBookCandidate | null) =>
        this.mergeOptionIntoAbstractList(softCandidates, opt, mergePref, query.excludeIsbns);

      const hasDistinctiveMatch = (opt: ResolvedBookCandidate): boolean => {
        if (distinctiveWords.length === 0) return false;
        // Anti-hallucination : vérifier le titre/sous-titre/série UNIQUEMENT (ne jamais laisser un simple match
        // d'auteur sans aucun rapport avec le titre ni la série passer en suggestion F4).
        const candTitleNorm = normalizeTextKey(`${opt.seriesName ?? ''} ${opt.title} ${opt.subtitle ?? ''}`);
        if (!candTitleNorm) return false;
        if (computeRelevanceOverlap(opt) >= 0.15) return true;
        return distinctiveWords.some((w) => w.length >= 5 && candTitleNorm.includes(w));
      };

      for (const opt of options) {
        if (hasDistinctiveMatch(opt)) {
          pushSoft(opt);
        }
      }

      if (softCandidates.length === 0 && distinctiveWords.length > 0) {
        const relaxedKeywords = distinctiveWords.slice(0, 3).join(' ');
        if (relaxedKeywords.length >= 4) {
          const hits: SourceCandidateRecord[] = [];
          if (this.connectors.bnf.searchAnywhere) {
            hits.push(...(await this.connectors.bnf.searchAnywhere(relaxedKeywords, 8).catch(() => [])));
          }
          if (hits.length === 0) {
            hits.push(
              ...(await this.connectors.bnf.searchByTitleAndAuthor(relaxedKeywords, undefined, 8).catch(() => []))
            );
          }
          if (hits.length === 0 && allowGoogleBooks && this.connectors.googleBooks.searchByText) {
            hits.push(...(await this.connectors.googleBooks.searchByText(relaxedKeywords, 6).catch(() => [])));
          }
          for (const hit of hits) {
            const opt = toResolvedCandidate(hit);
            if (opt && hasDistinctiveMatch(opt)) {
              pushSoft(opt);
            }
          }
        }
      }

      if (softCandidates.length > 0) {
        relevantOptions = softCandidates.slice(0, 4);
        approximateMatch = true;
      }
    }

    const rawQueryCombined = `${query.series ?? ''} ${query.title ?? ''}`.trim();
    const queryAsksForGuide = DERIVATIVE_GUIDE_RE.test(rawQueryCombined);

    const hasNovelAndGraphicMix =
      !requestedMedia &&
      !wantsIntegral &&
      intent.editionHintTokens.length === 0 &&
      intent.allAuthorParts.length === 1 &&
      relevantOptions.some((o) => getBookOptionMediaBucket(o.mainCategory) === 'Roman') &&
      relevantOptions.some((o) => {
        const b = getBookOptionMediaBucket(o.mainCategory);
        return b === 'BD' || b === 'Manga' || b === 'Comics';
      });

    // Scoring déterministe pour placer la meilleure Œuvre abstraite en #1
    const escapedVolRegex = volNumStr
      ? new RegExp(`\\b${volNumStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
      : null;
    const requestedPartHint = extractPartHint(query.title ?? '');

    const scoreOption = (opt: ResolvedBookCandidate): number => {
      let score = 0;
      const optVol = normalizeSeriesNumber(opt.volumeNumber);
      const candText = `${opt.seriesName ?? ''} ${opt.title} ${opt.subtitle ?? ''}`.trim();
      const optTitleFull = `${opt.title} ${opt.subtitle ?? ''}`.trim();
      const distinctiveOverlap = hasDistinctiveTitle ? tokenOverlapRatio(distinctiveTitleCore, optTitleFull) : 0;

      if (wantsIntegral) {
        if (opt.isIntegral) {
          score += 35;
          if (intent.integralRange.length >= 2) {
            const inc = opt.includedVolumes ?? [];
            const matchedCount = intent.integralRange.filter((v) => inc.includes(v)).length;
            if (matchedCount === intent.integralRange.length) score += 30;
            else if (matchedCount > 0) score += 15;
          }
        } else {
          score -= 25;
        }
      } else if (volNumStr) {
        if (!opt.isIntegral && optVol && optVol === volNumStr) {
          // Ne jamais promouvoir un autre album de la série dont le titre distinctif contredit la demande
          if (!hasDistinctiveTitle || distinctiveOverlap >= 0.3 || isGenericVolumeTitle(opt.title, opt.seriesName ?? '')) {
            score += 65;
          } else {
            score -= 35;
          }
        } else if (opt.isIntegral && (opt.includedVolumes ?? []).includes(volNumStr)) {
          score += 15;
        } else if (optVol && optVol !== volNumStr) {
          score -= hasDistinctiveTitle && distinctiveOverlap >= 0.7 ? 5 : 35;
        } else if (escapedVolRegex && escapedVolRegex.test(opt.title)) {
          score += 20;
        }
      } else if (opt.isIntegral) {
        score -= 10;
      }

      if (hasDistinctiveTitle && distinctiveOverlap >= 0.75) {
        score += 30;
      }

      // Distinction Partie 1 / Partie 2 sur les diptyques (ex. "La vallée des immortels - tome 2", "Rioja - deuxième partie")
      if (requestedPartHint !== null) {
        const candPart = extractPartHint(optTitleFull);
        if (candPart === requestedPartHint) {
          score += 28;
        } else if (candPart !== null && candPart !== requestedPartHint) {
          score -= 28;
        }
      }

      if (requestedMedia && opt.mainCategory) {
        const optBucket = getBookOptionMediaBucket(opt.mainCategory);
        if (optBucket === requestedMedia) {
          score += 45;
        } else if (opt.mainCategory === 'Art / Beau livre') {
          score -= 55;
        } else if (optBucket) {
          const wantsGraphic = requestedMedia !== 'Roman';
          const isOptGraphic = optBucket !== 'Roman';
          score += wantsGraphic !== isOptGraphic ? -50 : -15;
        }
      } else if (
        opt.mainCategory === 'Art / Beau livre' &&
        !/\b(?:art\s*books?|beaux[- ]livres?|color\s+walk|data\s*books?|character\s+books?)\b/i.test(rawQueryCombined)
      ) {
        score -= 25;
      }

      // Pénaliser fortement un spin-off dont le nom prolonge la série demandée sur requête générique (ex. One Piece Party vs One Piece T.6)
      if (
        !hasDistinctiveTitle &&
        (relaxedSeries || cleanSeries) &&
        opt.seriesName &&
        isSpinOffSeriesExtension(relaxedSeries || cleanSeries, opt.seriesName)
      ) {
        score -= 55;
      }

      const normOptTitle = normalizeTextKey(opt.title);
      if (normTitle && normOptTitle === normTitle) {
        score += 18;
      }

      if (relaxedTitle || cleanTitleIn) {
        const tOverlap = Math.max(
          cleanTitleIn ? tokenOverlapRatio(cleanTitleIn, candText) : 0,
          relaxedTitle ? tokenOverlapRatio(relaxedTitle, candText) : 0
        );
        score += Math.round(tOverlap * 30);
      }
      if (relaxedSeries || cleanSeries) {
        const sOverlap = Math.max(
          cleanSeries ? tokenOverlapRatio(cleanSeries, candText) : 0,
          relaxedSeries ? tokenOverlapRatio(relaxedSeries, candText) : 0
        );
        score += Math.round(sOverlap * 20);
      }

      if (isFrenchCandidate(opt)) score += 12;
      else if (isExplicitNonFrenchCandidate(opt)) score -= 22;
      if (isFrancophoneIsbn(opt.isbn13)) score += 8;

      if (hasNovelAndGraphicMix && getBookOptionMediaBucket(opt.mainCategory) === 'Roman' && opt.authors.length <= 2) {
        score += 14;
      }

      if (intent.editionHintTokens.length > 0) {
        const candMetaNorm = normalizeTextKey(
          `${opt.title} ${opt.seriesName ?? ''} ${opt.publisher ?? ''} ${opt.collectionName ?? ''}`
        );
        let hintBonus = 0;
        for (const tok of intent.editionHintTokens) {
          if (candMetaNorm.includes(tok)) hintBonus += 15;
        }
        score += Math.min(45, hintBonus);
      }

      if (
        normCol &&
        opt.collectionName &&
        allEditionTokensPresent(`${opt.publisher ?? ''} ${opt.collectionName}`, rawCol || normCol)
      ) {
        score += 28;
      }
      if (normPub && opt.publisher && normalizeTextKey(opt.publisher).includes(normPub)) {
        score += 18;
      }
      if (intent.allAuthorParts.length > 0 && opt.authors.length > 0) {
        const matchedParts = intent.allAuthorParts.filter((part) =>
          opt.authors.some((a) => matchesAuthorName(a, part))
        ).length;
        if (matchedParts > 0) {
          score += 15 + (matchedParts >= 2 ? 5 : 0);
        } else if (!hasDistinctiveTitle || distinctiveOverlap < 0.7) {
          // Pénaliser un homonyme dont l'auteur explicitement connu contredit la demande
          score -= 22;
        }
      }

      if (!queryAsksForGuide && DERIVATIVE_GUIDE_RE.test(opt.title.trim())) {
        score -= 40;
      }

      if (!queryAsksForClub && opt.publisher && CLUB_OR_ABRIDGED_PUBLISHER_RE.test(opt.publisher)) {
        score -= 8;
      }

      if (opt.source === 'local') score += 8;
      if (opt.source === 'wikidata') score += 6;
      if ((opt.editionCount ?? 1) > 1) score += Math.min(8, (opt.editionCount ?? 1) * 2);
      return score;
    };

    const scoredList = relevantOptions.map((opt) => ({ opt, score: scoreOption(opt) }));
    scoredList.sort((a, b) => b.score - a.score);
    const topScored = scoredList.slice(0, maxLimit);
    const topOptions = topScored.map((s) => s.opt);

    // 4. Hydratation couverture WebP locale (/api/covers/...) + déduplication visuelle dHash (mode interactif uniquement)
    if (!skipCovers && this.coverService) {
      const coverSvc = this.coverService;
      await Promise.allSettled(
        topOptions.slice(0, 4).map(async (opt) => {
          if (opt.source === 'local' && opt.coverUrl?.startsWith('/api/covers/')) return;

          const existingBook = this.catalogRepo.findBookByIsbn13(opt.isbn13);
          if (existingBook) {
            opt.bookId = existingBook.id;
            if (existingBook.cover_key) {
              opt.coverUrl = `/api/covers/${existingBook.cover_key}`;
            }
          }

          const rawCoverOptions = opt.coverOptions ?? [];
          const resolvedCoverOptions: ResolvedBookCoverOption[] = [];
          const seenKeys = new Set<string>();
          const seenHashes: string[] = [];

          for (const cov of rawCoverOptions.slice(0, 4)) {
            let coverKey = cov.coverKey;
            let coverUrl = cov.coverUrl;
            if (!coverKey && coverUrl.startsWith('/api/covers/')) {
              coverKey = coverUrl.slice('/api/covers/'.length);
            } else if (!coverKey && (coverUrl.startsWith('http://') || coverUrl.startsWith('https://'))) {
              const stored = await coverSvc.ingestFromExternalUrl(coverUrl, { minBytes: 500 });
              if (stored) {
                coverKey = stored.coverKey;
                coverUrl = stored.coverUrl;
              }
            }
            if (!coverKey) continue;
            if (seenKeys.has(coverKey)) continue;

            const bin = await coverSvc.readCoverBinary(coverKey);
            if (bin) {
              const meta = await coverSvc.computeBufferVisualMeta(bin.buffer);
              if (meta) {
                if (seenHashes.some((h) => hammingDistanceHex(h, meta.hash) <= 8)) {
                  continue;
                }
                seenHashes.push(meta.hash);
              }
            }

            seenKeys.add(coverKey);
            resolvedCoverOptions.push({
              coverKey,
              coverUrl,
              label: cov.label,
              isbn13: cov.isbn13 ?? opt.isbn13
            });
          }

          if (resolvedCoverOptions.length > 0) {
            opt.coverOptions = resolvedCoverOptions;
            if (!opt.coverUrl || !opt.coverUrl.startsWith('/api/covers/')) {
              opt.coverUrl = resolvedCoverOptions[0].coverUrl;
            }
            return;
          }

          if (opt.coverUrl && opt.coverUrl.startsWith('/api/covers/')) {
            const key = opt.coverUrl.slice('/api/covers/'.length);
            opt.coverOptions = [
              {
                coverKey: key,
                coverUrl: opt.coverUrl,
                label: opt.publisher || `Édition ${opt.isbn13}`,
                isbn13: opt.isbn13
              }
            ];
            return;
          }

          const stored = await coverSvc.resolveBestCoverFromCascade({
            isbn13: opt.isbn13,
            candidateUrls: opt.coverUrl ? [opt.coverUrl] : [],
            skipTitleFallback: true
          });
          if (stored) {
            opt.coverUrl = stored.coverUrl;
            opt.coverOptions = [
              {
                coverKey: stored.coverKey,
                coverUrl: stored.coverUrl,
                label: opt.publisher || `Édition ${opt.isbn13}`,
                isbn13: opt.isbn13
              }
            ];
          }
        })
      );
    }

    // Verdict d'arbitrage explicite
    let verdict: TextBookResolutionResult['verdict'] = 'unresolved';
    if (topScored.length === 1 && !approximateMatch) {
      verdict = 'unambiguous';
    } else if (topScored.length > 1) {
      const gap = topScored[0].score - topScored[1].score;
      verdict = !approximateMatch && gap >= 25 ? 'unambiguous' : 'ambiguous';
    } else if (topScored.length === 1 && approximateMatch) {
      verdict = 'ambiguous';
    }

    return {
      options: topOptions,
      verdict,
      skippedExternalNetwork: false,
      approximateMatch
    };
  }
}

// src/shared/bibliographic/candidate-match.util.ts
// Helpers purs et partagés (DRY) de validation anti-hallucination d'un candidat catalogue :
// utilisés à la fois par l'Import CSV/Excel (CollectionImportService), le rattrapage nocturne
// des fiches manuelles (ManualBookMatchService) et le scoring du résolveur texte (TextBookResolverService).

import {
  extractFranchiseBaseName,
  getLevenshteinDistance,
  isCompatibleSeriesName,
  isGenericVolumeTitle,
  matchesAuthorName,
  normalizeSeriesNumber,
  normalizeTextKey,
  stripLeadingArticles,
  tokenOverlapRatio
} from './text-normalize.util';
import type { BookMainCategory } from '../types/domain.types';

export interface CandidateMatchQuery {
  title?: string | null;
  series?: string | null;
  volumeNumber?: string | number | null;
  author?: string | null;
  authors?: string[];
  isIntegral?: boolean | null;
  mainCategory?: BookMainCategory | null;
}

export interface CandidateMatchTarget {
  isbn13?: string | null;
  title: string;
  subtitle?: string | null;
  seriesName?: string | null;
  volumeNumber?: string | number | null;
  authors: string[];
  isIntegral?: boolean;
  language?: string | null;
  mainCategory?: BookMainCategory | null;
  /** 'explicit' si déduit d'un signal bibliographique solide, 'fallback' si défaut générique (ex. fiche Inventaire sans Dewey). */
  mainCategoryConfidence?: 'explicit' | 'fallback';
  pageCount?: number | null;
}

export interface CandidateMatchOptions {
  /** Autorise un titre candidat générique "<Série> T<N>" (ex. Google Books / notice préliminaire BnF) si Série + Tome + Auteur concordent. */
  allowGenericSeriesVolumeTitle?: boolean;
  /** Exige un ISBN francophone (9782/97910) ou langue explicitement FR (défaut : true). */
  requireFrancophone?: boolean;
}

const MATCH_TITLE_STOP_WORDS = new Set([
  'le',
  'la',
  'les',
  'de',
  'du',
  'des',
  'un',
  'une',
  'et',
  'ou',
  'au',
  'aux',
  'en',
  'dans',
  'sur',
  'par',
  'pour',
  'avec',
  'sans',
  'sous',
  'vers',
  'chez',
  'tome',
  'volume',
  'vol',
  'partie',
  'episode',
  'ep',
  'premiere',
  'deuxieme',
  'seconde',
  'troisieme'
]);

/**
 * Extrait un indice de partie/épisode dans un diptyque ou triptyque
 * (ex. "première partie", "tome 2", "seconde partie", "partie II", "épisode 1", "épisode 2")
 * afin de distinguer la partie 1 de la partie 2 au scoring et à la validation sans confondre les tomes.
 */
export function extractPartHint(text: string): number | null {
  const norm = normalizeTextKey(text);
  if (!norm) return null;
  if (
    /\b(?:premiere|1re|1ere|1er)\s+(?:partie|episode|ep)\b|\b(?:partie|part|tome|vol|volume|episode|ep)\s+(?:1|i)\b/.test(
      norm
    )
  ) {
    return 1;
  }
  if (
    /\b(?:deuxieme|seconde|2e|2eme|2nde)\s+(?:partie|episode|ep)\b|\b(?:partie|part|tome|vol|volume|episode|ep)\s+(?:2|ii)\b/.test(
      norm
    )
  ) {
    return 2;
  }
  if (
    /\b(?:troisieme|3e|3eme)\s+(?:partie|episode|ep)\b|\b(?:partie|part|tome|vol|volume|episode|ep)\s+(?:3|iii)\b/.test(
      norm
    )
  ) {
    return 3;
  }
  return null;
}

/**
 * Extrait les années 4 chiffres explicites (1800–2099) dans un titre (ex. "Airblues 1947" vs "Airblues 1948").
 */
export function extractTitleYears(text: string): string[] {
  const matches = normalizeTextKey(text).match(/\b(?:18|19|20)\d{2}\b/g);
  return matches ? Array.from(new Set(matches)) : [];
}

/**
 * Découpe proprement une chaîne multi-auteurs issue d'un fichier CSV/Excel ou d'une saisie manuelle
 * (ex. "Seiter, Jailloux", "Desberg / Vrancken", "Charles M, Charles JF").
 */
export function extractAuthorComparisonParts(raw: string | null | undefined, extraList?: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (val: string) => {
    const clean = val.trim();
    const key = normalizeTextKey(clean);
    if (!key || clean.length < 2 || seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };

  if (Array.isArray(extraList)) {
    for (const a of extraList) push(a);
  }
  if (raw?.trim()) {
    for (const part of raw.split(/[,;/|&\n]+|\s+et\s+/i)) {
      push(part);
    }
  }
  return out;
}

const FRENCH_NUMBER_WORD_MAP: Record<string, string> = {
  deux: '2',
  trois: '3',
  quatre: '4',
  cinq: '5',
  six: '6',
  sept: '7',
  huit: '8',
  neuf: '9',
  dix: '10',
  onze: '11',
  douze: '12',
  premier: '1e',
  premiere: '1e',
  deuxieme: '2e',
  seconde: '2e',
  troisieme: '3e',
  quatrieme: '4e',
  cinquieme: '5e',
  sixieme: '6e',
  septieme: '7e',
  huitieme: '8e',
  neuvieme: '9e',
  dixieme: '10e'
};

function normalizeFrenchNumbersAndOrdinals(normText: string): string {
  return normText
    .replace(/\b(\d+)(?:er|ere|eme|e)\b/g, '$1e')
    .split(' ')
    .map((w) => FRENCH_NUMBER_WORD_MAP[w] ?? w)
    .join(' ');
}

function getDistinctiveTokens(normText: string, seriesTokens: Set<string>): string[] {
  const allTokens = normalizeFrenchNumbersAndOrdinals(normText)
    .split(' ')
    .filter((w) => (w.length >= 3 || /^\d+e?$/.test(w)) && !MATCH_TITLE_STOP_WORDS.has(w));
  if (seriesTokens.size === 0) return allTokens;
  const dist = allTokens.filter(
    (w) =>
      !seriesTokens.has(w) &&
      ![...seriesTokens].some((st) => st.length >= 5 && getLevenshteinDistance(w, st) <= 1)
  );
  return dist;
}

function tokenMatchesFuzzy(tok: string, otherTokens: string[]): boolean {
  return otherTokens.some((ct) => {
    if (ct === tok) return true;
    if (tok.length >= 7 && ct.length >= 7 && getLevenshteinDistance(tok, ct) <= 2) return true;
    if (tok.length >= 4 && ct.length >= 4 && getLevenshteinDistance(tok, ct) <= 1) return true;
    return false;
  });
}

/**
 * Validation renforcée du titre lorsqu'il y a contradiction explicite de numéro de tome (`reqVol !== candVol`,
 * ex. rééditions Dargaud/Lombard à numérotation décalée vs faux match sur 1 seul mot commun tel
 * "Le monde de la cité" T.1 vs "L'autre monde" T.6).
 */
export function hasStrongBidirectionalTitleMatchForVolumeShift(
  inputTitle: string,
  rowSeries: string,
  candTitleFull: string
): boolean {
  const normIn = normalizeFrenchNumbersAndOrdinals(normalizeTextKey(inputTitle));
  const normCand = normalizeFrenchNumbersAndOrdinals(normalizeTextKey(candTitleFull));
  if (!normIn || !normCand) return false;
  if (normIn === normCand) return true;

  const seriesTokens = new Set(
    normalizeTextKey(rowSeries)
      .split(' ')
      .filter((w) => w.length >= 3 && !MATCH_TITLE_STOP_WORDS.has(w))
  );
  const distIn = getDistinctiveTokens(normIn, seriesTokens);
  const distCand = getDistinctiveTokens(normCand, seriesTokens);
  if (distIn.length === 0 || distCand.length === 0) return false;

  const inMatched = distIn.filter((t) => tokenMatchesFuzzy(t, distCand)).length;
  const candMatched = distCand.filter((t) => tokenMatchesFuzzy(t, distIn)).length;
  const inCov = inMatched / distIn.length;
  const candCov = candMatched / distCand.length;

  // Les 2 côtés doivent concorder fortement : empêche un unique mot commun ("monde")
  // de masquer deux titres distincts ("Le monde de la cité" vs "L'autre monde").
  if (inCov >= 0.7 && candCov >= 0.6) return true;
  if (inCov === 1 && distIn.length >= 2 && candCov >= 0.5) return true;
  if (candCov === 1 && distCand.length >= 2 && inCov >= 0.5) return true;
  return false;
}

/**
 * Vérifie que deux titres d'album sont réellement compatibles :
 * - rejette toute contradiction explicite de partie/épisode ("épisode 1" vs "épisode 2", "1re partie" vs "2e partie") ;
 * - rejette toute contradiction explicite d'année dans le titre ("Airblues 1947" vs "Airblues 1948") ;
 * - exclut les mots déjà portés par le nom de série avant de calculer le recouvrement
 *   (évite que "L'Incal noir" matche "L'Incal lumière" uniquement grâce au mot "incal") ;
 * - tolère les fautes de frappe légères (distance <= 1 sur >= 4 car., distance <= 2 sur >= 7 car.).
 */
export function titlesCompatibleForMatch(inputTitle: string, rowSeries: string, candTitleFull: string): boolean {
  const normIn = normalizeTextKey(inputTitle);
  const normCand = normalizeTextKey(candTitleFull);
  if (!normIn || !normCand) return false;

  // 1. Contradiction explicite de partie / épisode ("Première partie" vs "Deuxième partie", "épisode 1" vs "épisode 2")
  const inPart = extractPartHint(inputTitle);
  const candPart = extractPartHint(candTitleFull);
  if (inPart !== null && candPart !== null && inPart !== candPart) {
    return false;
  }

  // 2. Contradiction explicite d'année 4 chiffres ("Airblues 1947" vs "Airblues 1948")
  const inYears = extractTitleYears(inputTitle);
  const candYears = extractTitleYears(candTitleFull);
  if (inYears.length > 0 && candYears.length > 0 && !inYears.some((y) => candYears.includes(y))) {
    return false;
  }

  if (normIn === normCand) return true;

  // 3. Retirer les mots du nom de série afin qu'un titre incluant la série ("L'Incal noir" vs "L'Incal lumière",
  //    "Astérix chez Rahazade" vs "Astérix chez les Belges") soit comparé sur ses vrais mots distinctifs.
  const seriesTokens = new Set(
    normalizeTextKey(rowSeries)
      .split(' ')
      .filter((w) => w.length >= 3 && !MATCH_TITLE_STOP_WORDS.has(w))
  );
  const distInTokens = getDistinctiveTokens(normIn, seriesTokens);
  const distCandTokens = getDistinctiveTokens(normCand, seriesTokens);

  if (seriesTokens.size > 0 && distInTokens.length > 0) {
    const distInStr = distInTokens.join(' ');
    const distCandStr = distCandTokens.join(' ');
    if (!distCandStr) return false;

    if (distInStr === distCandStr) return true;
    if (
      distInStr.length >= 4 &&
      distCandStr.length >= 4 &&
      (distCandStr.includes(distInStr) || distInStr.includes(distCandStr))
    ) {
      return true;
    }
    const distOv = Math.max(tokenOverlapRatio(distInStr, distCandStr), tokenOverlapRatio(distCandStr, distInStr));
    if (distOv >= 0.45) return true;

    let matched = 0;
    for (const tok of distInTokens) {
      const ok = distCandTokens.some((ct) => {
        if (ct === tok) return true;
        if (tok.length >= 7 && ct.length >= 7 && getLevenshteinDistance(tok, ct) <= 2) return true;
        if (tok.length >= 4 && ct.length >= 4 && getLevenshteinDistance(tok, ct) <= 1) return true;
        return false;
      });
      if (ok) matched++;
    }
    return matched >= 1 && matched / distInTokens.length >= 0.5;
  }

  if (normIn.length >= 4 && normCand.length >= 4 && (normCand.includes(normIn) || normIn.includes(normCand))) {
    return true;
  }
  const ov = Math.max(tokenOverlapRatio(inputTitle, candTitleFull), tokenOverlapRatio(candTitleFull, inputTitle));
  if (ov >= 0.45) return true;

  const allInTokens = normIn.split(' ').filter((w) => w.length >= 3 && !MATCH_TITLE_STOP_WORDS.has(w));
  const candTokens = normCand.split(' ').filter((w) => w.length >= 3 && !MATCH_TITLE_STOP_WORDS.has(w));
  if (allInTokens.length === 0 || candTokens.length === 0) return false;

  let matched = 0;
  for (const tok of allInTokens) {
    const ok = candTokens.some((ct) => {
      if (ct === tok) return true;
      if (tok.length >= 7 && ct.length >= 7 && getLevenshteinDistance(tok, ct) <= 2) return true;
      if (tok.length >= 4 && ct.length >= 4 && getLevenshteinDistance(tok, ct) <= 1) return true;
      return false;
    });
    if (ok) matched++;
  }
  return matched >= 1 && matched / allInTokens.length >= 0.5;
}

function compactSeriesAcronym(s: string): string {
  return normalizeTextKey(s.replace(/\$/g, 's')).replace(/\s+/g, '');
}

const ARTBOOK_OR_DERIVATIVE_CANDIDATE_RE =
  /\b(art\s*books?|beaux[- ]livres?(?:\s+d['’]art)?|color\s+walk|data\s*books?|character\s+books?|fan\s*books?|quiz\s*books?|guide\s+(?:officiel|complet|de\s+lecture))\b/i;

function isGraphicCategory(cat?: BookMainCategory | null): boolean {
  return cat === 'BD' || cat === 'Manga' || cat === 'Comics';
}

function isProseCategory(cat?: BookMainCategory | null): boolean {
  return cat === 'Roman' || cat === 'Essai' || cat === 'Poésie / Théâtre';
}

/**
 * Détecte qu'un nom de série candidat prolonge la série demandée par des mots lexicaux supplémentaires
 * propres à un spin-off ou une série dérivée (ex. "One Piece Party" ou "One Piece Episode A" pour "One Piece",
 * "Thorgal Kriss de Valnor" pour "Thorgal"), tout en ignorant articles et suffixes de collection entre parenthèses.
 */
export function isSpinOffSeriesExtension(requestedSeries: string, candidateSeries: string): boolean {
  if (!requestedSeries.trim() || !candidateSeries.trim()) return false;
  const cleanedCand = candidateSeries
    .replace(/(?:\s*[-–—:,]\s*|\s+)(?:t|tome|vol|volume|n°?|#)\.?\s*\d{1,3}\s*$/i, '')
    .trim();
  const reqBase = normalizeTextKey(stripLeadingArticles(extractFranchiseBaseName(requestedSeries).baseName));
  const candBase = normalizeTextKey(stripLeadingArticles(extractFranchiseBaseName(cleanedCand).baseName));
  if (!reqBase || !candBase || reqBase === candBase) return false;
  if (!candBase.startsWith(`${reqBase} `)) return false;

  const extra = candBase
    .slice(reqBase.length)
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !MATCH_TITLE_STOP_WORDS.has(w) && !/^\d+$/.test(w));
  return extra.length > 0;
}

/**
 * Détermine si un titre candidat est purement générique "<Série> [T<N>]" ou purement numérique ("02", "Tome 2")
 * lorsque la série et le numéro de tome concordent (fréquent sur les notices BnF de collections BD/Manga, ex. Rahan Soleil).
 */
export function isGenericSeriesVolumeCandidateTitle(
  candTitle: string,
  rowSeries: string,
  candVol: string,
  reqVol: string,
  candSeriesName?: string | null
): boolean {
  if (!rowSeries || !reqVol) return false;
  const normCandT = normalizeTextKey(candTitle);
  if (!normCandT) return false;
  const candTitleVolMatch = normCandT.match(/\b(?:t|tome|vol|volume|n|numero)?\s*(\d{1,3})\s*$/);
  const candExtractedVol = candVol || (candTitleVolMatch ? normalizeSeriesNumber(candTitleVolMatch[1]) : '');
  if (!candExtractedVol || candExtractedVol !== reqVol) return false;

  const strippedCandTitle = normCandT
    .replace(/\b(?:t|tome|vol|volume|n|numero)?\s*\d{1,3}\s*$/g, '')
    .trim();

  // Cas 1 : titre purement numérique / générique ("02", "Tome 2", "Vol. 2") -> accepter si la série du candidat concorde
  if (!strippedCandTitle) {
    const candSer = (candSeriesName ?? '').trim();
    if (!candSer) return false;
    if (isSpinOffSeriesExtension(rowSeries, candSer)) return false;
    return isCompatibleSeriesName(rowSeries, candSer) || tokenOverlapRatio(candSer, rowSeries) >= 0.8;
  }

  if (isSpinOffSeriesExtension(rowSeries, strippedCandTitle)) return false;

  const compactRow = compactSeriesAcronym(rowSeries);
  const compactCand = compactSeriesAcronym(strippedCandTitle);
  if (compactRow.length >= 2 && compactRow === compactCand) return true;

  return (
    isCompatibleSeriesName(rowSeries, strippedCandTitle) ||
    tokenOverlapRatio(strippedCandTitle, rowSeries) >= 0.8
  );
}

/**
 * Validation stricte partagée (DRY) d'un candidat bibliographique face à une demande structurée
 * (ligne d'import CSV/Excel ou fiche manuelle utilisateur).
 */
export function isCandidateMatchAcceptable(
  query: CandidateMatchQuery,
  cand: CandidateMatchTarget,
  options?: CandidateMatchOptions
): boolean {
  const isbn13 = (cand.isbn13 ?? '').trim();
  if (!isbn13) return false;

  const requireFrancophone = options?.requireFrancophone !== false;
  const allowGenericSeriesVolumeTitle = options?.allowGenericSeriesVolumeTitle !== false;

  // 1. Rejeter toute édition non francophone lors d'une résolution texte FR
  if (requireFrancophone) {
    const candLang = (cand.language ?? '').trim().toLowerCase();
    const isFrIsbn = isbn13.startsWith('9782') || isbn13.startsWith('97910');
    const isExplicitFrLang = candLang === 'fr' || candLang === 'fre' || candLang === 'fra';
    if (!isFrIsbn && !isExplicitFrLang) {
      return false;
    }
    if (candLang && !isExplicitFrLang && !isFrIsbn) {
      return false;
    }
  }

  // 1b. Séparation stricte Unitaire vs Intégrale : une demande non-intégrale ne doit jamais matcher une intégrale
  const queryWantsIntegral =
    query.isIntegral === true ||
    /\b(?:integrale|omnibus|coffret|compilation)\b/i.test(normalizeTextKey(`${query.series ?? ''} ${query.title ?? ''}`));
  if (!queryWantsIntegral && cand.isIntegral === true) {
    return false;
  }

  // 1c. Protection anti-artbook / beau livre dérivé (ex. One Piece Color Walk vs One Piece manga T.3/4/9)
  const queryAsksForArtbook =
    query.mainCategory === 'Art / Beau livre' ||
    ARTBOOK_OR_DERIVATIVE_CANDIDATE_RE.test(`${query.series ?? ''} ${query.title ?? ''}`);
  const candIsArtbook =
    cand.mainCategory === 'Art / Beau livre' ||
    ARTBOOK_OR_DERIVATIVE_CANDIDATE_RE.test(`${cand.title} ${cand.subtitle ?? ''}`);
  if (!queryAsksForArtbook && candIsArtbook) {
    return false;
  }

  // 1d. Séparation média Graphique (BD/Manga/Comics) <-> Prose (Roman/Essai/Poésie)
  // Empêche qu'un import BD ne matche un roman poche homonyme (ex. Nestor Burma 224 p. 10/18),
  // tout en tolérant :
  // - une BD courte (<= 80 p.) classée Roman par défaut BnF (ex. Les Maîtres cartographes T.5),
  // - un candidat sans signal catégorie explicite ni pagination (ex. one-shot BD Inventaire "Juarez" en fallback 'Roman').
  if (isGraphicCategory(query.mainCategory) && isProseCategory(cand.mainCategory)) {
    const looksLikeShortGraphicFallback =
      !cand.isIntegral && typeof cand.pageCount === 'number' && cand.pageCount > 0 && cand.pageCount <= 80;
    const isUnverifiedFallbackProse =
      cand.mainCategoryConfidence === 'fallback' &&
      (cand.pageCount === null || cand.pageCount === undefined);
    if (!looksLikeShortGraphicFallback && !isUnverifiedFallbackProse) {
      return false;
    }
  } else if (isProseCategory(query.mainCategory) && isGraphicCategory(cand.mainCategory)) {
    if (cand.mainCategoryConfidence !== 'fallback') {
      return false;
    }
  }

  const reqVol = normalizeSeriesNumber(query.volumeNumber != null ? String(query.volumeNumber) : '');
  const candVol = normalizeSeriesNumber(cand.volumeNumber != null ? String(cand.volumeNumber) : '');
  const rowSeries = (query.series ?? '').trim();
  const rowTitle = (query.title ?? '').replace(/\s*\(\d{1,3}\)\s*$/g, '').trim();
  const candTitleFull = `${cand.title} ${cand.subtitle ?? ''}`.trim();
  const candFullText = `${cand.seriesName ?? ''} ${candTitleFull}`.trim();
  const rowAuthors = extractAuthorComparisonParts(query.author, query.authors);
  const authorMatches =
    rowAuthors.length === 0 ||
    cand.authors.length === 0 ||
    rowAuthors.some((ra) => cand.authors.some((ca) => matchesAuthorName(ca, ra)));

  const hasDistTitle = Boolean(
    rowTitle &&
      !isGenericVolumeTitle(rowTitle, rowSeries) &&
      !(rowSeries && isCompatibleSeriesName(rowTitle, rowSeries))
  );

  // 2. Si la demande porte un titre distinctif d'album : exiger une concordance réelle de titre
  if (hasDistTitle) {
    const titleOk = titlesCompatibleForMatch(rowTitle, rowSeries, candTitleFull);
    const fullOk = titleOk || titlesCompatibleForMatch(rowTitle, rowSeries, candFullText);

    if (!fullOk) {
      const strippedCand = normalizeTextKey(cand.title)
        .replace(/\b(?:t|tome|vol|volume|n|numero)?\s*\d{1,3}\s*$/g, '')
        .trim();
      const authorVerifiedForBareNumber =
        strippedCand.length > 0 || rowAuthors.length === 0 || (cand.authors.length > 0 && authorMatches);
      const acceptedGeneric =
        allowGenericSeriesVolumeTitle &&
        authorMatches &&
        authorVerifiedForBareNumber &&
        isGenericSeriesVolumeCandidateTitle(cand.title, rowSeries, candVol, reqVol, cand.seriesName);
      if (!acceptedGeneric) {
        return false;
      }
    }

    // Si l'auteur est renseigné des deux côtés et diverge totalement, exiger un titre quasi-identique
    // (évite les faux homonymes ou notices erronées d'un autre auteur dans une série).
    if (!authorMatches) {
      const exactTitleOverlap = Math.max(
        tokenOverlapRatio(rowTitle, candTitleFull),
        tokenOverlapRatio(candTitleFull, rowTitle)
      );
      if (exactTitleOverlap < 0.85) {
        return false;
      }
    }

    // Si le numéro de tome existe des deux côtés et diverge (hors intégrale) :
    // - rejeter si la demande précise une partie ("Première partie", "épisode 1") absente du candidat ;
    // - rejeter si la demande précise une année ("1947") absente du candidat ;
    // - exiger une concordance bidirectionnelle forte du titre (empêche un unique mot commun tel "monde"
    //   de marier "Le monde de la cité" T.1 avec "L'autre monde" T.6, tout en acceptant les rééditions
    //   à numérotation décalée dont le titre d'album est identique ex. Luc Orient Dargaud/Lombard).
    if (reqVol && !query.isIntegral && !cand.isIntegral && candVol && candVol !== reqVol) {
      const inPart = extractPartHint(rowTitle);
      const candPart = extractPartHint(candTitleFull);
      if (inPart !== null && candPart !== inPart) {
        return false;
      }
      const inYears = extractTitleYears(rowTitle);
      const candYears = extractTitleYears(candTitleFull);
      if (inYears.length > 0 && !inYears.some((y) => candYears.includes(y))) {
        return false;
      }
      if (!hasStrongBidirectionalTitleMatchForVolumeShift(rowTitle, rowSeries, candTitleFull)) {
        return false;
      }
    }
  } else if (rowSeries) {
    // 3. Titre générique ("Tome 1") ou absent : exiger série compatible (sans spin-off dérivé) + auteur concordant + tome exact
    const candSeriesLabel = (cand.seriesName || cand.title || '').trim();
    if (candSeriesLabel && isSpinOffSeriesExtension(rowSeries, candSeriesLabel)) {
      return false;
    }
    const seriesOk =
      Boolean(candSeriesLabel) &&
      (isCompatibleSeriesName(rowSeries, candSeriesLabel) ||
        tokenOverlapRatio(candSeriesLabel, rowSeries) >= 0.6);
    if (!seriesOk) return false;
    if (!authorMatches) return false;
    if (reqVol && !query.isIntegral && !cand.isIntegral) {
      if (!candVol || candVol !== reqVol) return false;
    }
  } else {
    // 4. Ni titre distinctif ni série : impossible d'accepter automatiquement
    return false;
  }

  return true;
}

// src/shared/bibliographic/integral.util.ts
// Primitives pures partagées pour les intégrales, plages de tomes inclus et détection bidirectionnelle de couverture.

import { normalizeSeriesNumber, normalizeTextKey } from './text-normalize.util';
import type { BookView, ParentIntegralRef, RelatedOwnershipHint } from '../types/domain.types';

// Chiffres romains stricts 1..49 (exclut délibérément "L" seul qui est l'article élidé français "L'")
const ROMAN_1_TO_49_RE = /^(?:XL|X{0,3})(?:IX|IV|V?I{0,3})$/;
const YEAR_RANGE_RE = /\b(?:1[89]\d{2}|20\d{2})\s*[-–—à/]\s*(?:1[89]\d{2}|20\d{2})\b/gi;
const STANDALONE_YEAR_RE = /\b(?:1[89]\d{2}|20\d{2})\b/g;

export function parseRomanNumeral(raw?: string | null): number | null {
  if (!raw) return null;
  const s = raw.trim().toUpperCase();
  if (!s || !ROMAN_1_TO_49_RE.test(s)) return null;
  const values: Record<string, number> = { I: 1, V: 5, X: 10, L: 50 };
  let total = 0;
  for (let i = 0; i < s.length; i++) {
    const cur = values[s[i]];
    const next = i + 1 < s.length ? values[s[i + 1]] : 0;
    total += cur < next ? -cur : cur;
  }
  return total >= 1 && total <= 49 ? total : null;
}

function addArabicRange(start: number, end: number, target: Set<string>): boolean {
  if (
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    start > 0 &&
    end >= start &&
    end <= 300 &&
    end - start <= 40
  ) {
    for (let n = start; n <= end; n++) {
      target.add(String(n));
    }
    return true;
  }
  return false;
}

function collectRomanSequences(
  text: string,
  target: Set<string>,
  options?: { allowCaseInsensitiveBare?: boolean; allowCommaList?: boolean }
): string {
  let remaining = text;
  const bareFlags = options?.allowCaseInsensitiveBare ? 'gi' : 'g';

  // 1. Chaîne explicite de 3+ chiffres romains séparés par tirets (ex. "X-XI-XII", "I-II-III")
  const romanChainRe = new RegExp(
    '(?<![A-Za-zÀ-ÿ])([IVX]{1,6}(?:\\s*[-–—]\\s*[IVX]{1,6}){2,})(?![A-Za-zÀ-ÿ])',
    bareFlags
  );
  let m: RegExpExecArray | null;
  while ((m = romanChainRe.exec(text)) !== null) {
    const parts = m[1].split(/\s*[-–—]\s*/);
    const nums = parts.map((p) => parseRomanNumeral(p));
    if (nums.every((n): n is number => n !== null)) {
      const ascending = nums.every((n, idx) => idx === 0 || n > nums[idx - 1]);
      if (ascending && nums[nums.length - 1] - nums[0] <= 20) {
        for (const n of nums) target.add(String(n));
        remaining = remaining.replace(m[0], ' ');
      }
    }
  }

  // 2. Plage romaine à 2 bornes (ex. "I-III", "IV-VI", "VII à IX")
  const romanRangeRe = new RegExp(
    '(?<![A-Za-zÀ-ÿ])([IVX]{1,6})\\s*(?:-|–|—|\\.\\.|à|to)\\s*([IVX]{1,6})(?![A-Za-zÀ-ÿ])',
    bareFlags
  );
  while ((m = romanRangeRe.exec(remaining)) !== null) {
    const start = parseRomanNumeral(m[1]);
    const end = parseRomanNumeral(m[2]);
    if (start !== null && end !== null && end > start && end - start <= 20) {
      for (let n = start; n <= end; n++) target.add(String(n));
      remaining = remaining.replace(m[0], ' ');
    }
  }

  // 3. Liste romaine précédée d'un marqueur de volume (insensible à la casse : "actes x, xi et xii", "tomes i à iii")
  const markedRomanRe =
    /\b(?:tomes?|t\.|vol\.?|volumes?|actes?|albums?|livres?)\s+([ivx]{1,6}(?:\s*(?:,|&|\bet\b|[-–—]|à|to)\s*(?:t\.?\s*|tome\s*|acte\s*)?[ivx]{1,6})+)(?![A-Za-zÀ-ÿ])/gi;
  while ((m = markedRomanRe.exec(text)) !== null) {
    const expr = m[1];
    const localNums: number[] = [];
    let valid = true;
    for (const seg of expr.split(/\s*(?:,|&|\bet\b)\s*/i)) {
      const cleanSeg = seg.replace(/^(?:t\.?\s*|tome\s*|acte\s*)/i, '').trim();
      const rangeParts = cleanSeg.split(/\s*(?:-|–|—|\.\.|à|to)\s*/i);
      if (rangeParts.length === 2) {
        const s = parseRomanNumeral(rangeParts[0]);
        const e = parseRomanNumeral(rangeParts[1]);
        if (s !== null && e !== null && e > s && e - s <= 20) {
          for (let n = s; n <= e; n++) localNums.push(n);
        } else {
          valid = false;
        }
      } else if (rangeParts.length >= 3) {
        const chain = rangeParts.map((p) => parseRomanNumeral(p));
        if (chain.every((n): n is number => n !== null)) {
          localNums.push(...chain);
        } else {
          valid = false;
        }
      } else {
        const single = parseRomanNumeral(cleanSeg);
        if (single !== null) localNums.push(single);
        else valid = false;
      }
    }
    if (valid && localNums.length >= 2) {
      for (const n of localNums) target.add(String(n));
      remaining = remaining.replace(m[0], ' ');
    }
  }

  // 4. Liste romaine simple séparée par virgules/et dans un champ dédié (ex. "I, II, III" ou "X, XI et XII")
  if (options?.allowCommaList) {
    const commaRomanRe =
      /(?<![A-Za-zÀ-ÿ])([IVX]{1,6}(?:\s*(?:,|&|\bet\b)\s*[IVX]{1,6})+)(?![A-Za-zÀ-ÿ])/gi;
    while ((m = commaRomanRe.exec(remaining)) !== null) {
      const parts = m[1].split(/\s*(?:,|&|\bet\b)\s*/i);
      const nums = parts.map((p) => parseRomanNumeral(p));
      if (nums.length >= 2 && nums.every((n): n is number => n !== null)) {
        for (const n of nums) target.add(String(n));
        remaining = remaining.replace(m[0], ' ');
      }
    }
  }

  return remaining;
}

/**
 * Parse un champ DÉDIÉ aux tomes inclus (saisie utilisateur, édition Photo IA, import, parenthèse `(T.1-4)`).
 * Accepte les plages arabes (`1 à 3`, `T.1-3, 5`), les listes simples (`1, 2, 3`) et les chiffres romains (`I-III`, `X-XI-XII`).
 */
export function parseIncludedVolumeNumbers(raw?: string | string[] | null): string[] {
  if (!raw) return [];
  const rawStr = Array.isArray(raw) ? raw.join(', ') : String(raw);
  const cleaned = rawStr.trim();
  if (!cleaned) return [];

  const result = new Set<string>();
  const rangeRegex = /(\d+)\s*(?:-|–|—|\.\.|à|a|to)\s*(?:t\.?\s*)?(\d+)/gi;
  let match: RegExpExecArray | null;
  let remaining = cleaned;

  while ((match = rangeRegex.exec(cleaned)) !== null) {
    const start = parseInt(match[1], 10);
    const end = parseInt(match[2], 10);
    // Rejette les plages d'années de publication (ex. "1946-1948" sur Buck Danny Intégrale 1) et numéros aberrants
    if (addArabicRange(start, end, result)) {
      remaining = remaining.replace(match[0], ' ');
    } else if (start >= 1800 && end >= 1800) {
      // Efface aussi la plage d'années pour éviter qu'elle ne soit re-parsée token par token
      remaining = remaining.replace(match[0], ' ');
    }
  }

  // Plages / chaînes romaines dans le champ dédié (ex. "I-III", "X-XI-XII", "I, II, III")
  remaining = collectRomanSequences(remaining, result, {
    allowCaseInsensitiveBare: true,
    allowCommaList: true
  });

  for (const token of remaining.split(/[,;/\s]+/)) {
    const norm = normalizeSeriesNumber(token);
    if (norm && /^\d+(?:\.\d+)?$/.test(norm)) {
      const val = parseFloat(norm);
      if (val > 0 && val <= 300) {
        result.add(norm);
      }
    }
  }

  return Array.from(result).sort((a, b) => parseFloat(a) - parseFloat(b));
}

const TITLE_MULTI_VOLUME_CONTEXT_RE =
  /\b(?:int[ée]grale|coffret|omnibus|compendium|trilogie|diptyque|tomes?|actes?|vol\.?|volumes?|livres?|albums?)\b/i;

const MARKED_ARABIC_LIST_RE =
  /\b(?:tomes?|t\.|vol\.?|volumes?|actes?|albums?|livres?|n°)\s*(\d{1,3}(?:\s*(?:[-–—à,&]|\bet\b|\bto\b)\s*(?:t\.?\s*|tome\s*|vol\.?\s*|acte\s*)?\d{1,3})+)\b/gi;

const PAREN_ARABIC_RANGE_RE =
  /[([](?:t\.?\s*|tomes?\s*|vol\.?\s*|volumes?\s*|actes?\s*)?(\d{1,3})\s*(?:-|–|—|\.\.|à|a|to)\s*(?:t\.?\s*|tome\s*)?(\d{1,3})[\])]/gi;

const FRENCH_A_RANGE_RE = /\b(\d{1,3})\s*à\s*(?:t\.?\s*|tome\s*|vol\.?\s*|acte\s*)?(\d{1,3})\b/gi;
const ARABIC_3PLUS_CHAIN_RE = /\b(\d{1,3}(?:\s*[-–—]\s*\d{1,3}){2,})\b/g;
const BARE_ARABIC_RANGE_RE = /\b(\d{1,3})\s*[-–—]\s*(\d{1,3})\b/g;

function parseMarkedArabicListExpr(expr: string, target: Set<string>): void {
  const local = new Set<string>();
  for (const seg of expr.split(/\s*(?:,|&|\bet\b)\s*/i)) {
    const cleanSeg = seg.replace(/^(?:t\.?\s*|tome\s*|vol\.?\s*|acte\s*)/i, '').trim();
    const rangeMatch = cleanSeg.match(/^(\d{1,3})\s*(?:-|–|—|\.\.|à|to)\s*(?:t\.?\s*|tome\s*|vol\.?\s*|acte\s*)?(\d{1,3})$/i);
    if (rangeMatch) {
      const s = parseInt(rangeMatch[1], 10);
      const e = parseInt(rangeMatch[2], 10);
      if (e > s) addArabicRange(s, e, local);
    } else if (/^\d{1,3}(?:\s*[-–—]\s*\d{1,3}){2,}$/.test(cleanSeg)) {
      const nums = cleanSeg.split(/\s*[-–—]\s*/).map((p) => parseInt(p, 10));
      if (nums.every((n) => n > 0 && n <= 300) && nums.every((n, i) => i === 0 || n > nums[i - 1])) {
        for (const n of nums) local.add(String(n));
      }
    } else if (/^\d{1,3}$/.test(cleanSeg)) {
      const n = parseInt(cleanSeg, 10);
      if (n > 0 && n <= 300) local.add(String(n));
    }
  }
  if (local.size >= 2) {
    for (const v of local) target.add(v);
  }
}

/**
 * Extrait STRICTEMENT les tomes inclus depuis un TITRE / SOUS-TITRE brut de livre (BnF, Étage 2, recherche catalogue).
 * Ne capture JAMAIS un nombre isolé au milieu d'un titre ("L'histoire des 3 Adolf", "47 cordes", "100 contemporary houses",
 * "Buck Danny, l'intégrale 1 (1946-1948)"). Exige une vraie plage ou liste multi-tomes (>= 2 tomes), arabe ou romaine.
 */
export function extractIncludedVolumesFromTitle(rawTitle?: string | null): string[] {
  if (!rawTitle) return [];
  const trimmed = rawTitle.trim();
  if (!trimmed) return [];

  // 1. Supprimer d'abord les années et plages d'années (ex. "1946-1948", "1961-1962")
  const withoutYears = trimmed.replace(YEAR_RANGE_RE, ' ').replace(STANDALONE_YEAR_RE, ' ');
  const result = new Set<string>();

  // 2. Plages / chaînes romaines (ex. "Actes X-XI-XII", "Actes I-III : l'intégrale", "Tomes IV à VI")
  collectRomanSequences(withoutYears, result, {
    allowCaseInsensitiveBare: false,
    allowCommaList: false
  });

  // 3. Listes / plages arabes précédées d'un marqueur explicite ("Tomes 1 & 2", "T.1-3", "Actes 10 à 12", "Tomes 1, 2 et 3")
  let m: RegExpExecArray | null;
  const markedRe = new RegExp(MARKED_ARABIC_LIST_RE.source, 'gi');
  while ((m = markedRe.exec(withoutYears)) !== null) {
    parseMarkedArabicListExpr(m[1], result);
  }

  // 4. Plages arabes entre parenthèses ou crochets ("(1-3)", "(T.1-4)", "[4-6]")
  const parenRe = new RegExp(PAREN_ARABIC_RANGE_RE.source, 'gi');
  while ((m = parenRe.exec(withoutYears)) !== null) {
    const s = parseInt(m[1], 10);
    const e = parseInt(m[2], 10);
    if (e > s) addArabicRange(s, e, result);
  }

  // 5. Plages françaises explicites avec "à" ("1 à 6", "4 à 6")
  const aRangeRe = new RegExp(FRENCH_A_RANGE_RE.source, 'gi');
  while ((m = aRangeRe.exec(withoutYears)) !== null) {
    const s = parseInt(m[1], 10);
    const e = parseInt(m[2], 10);
    if (e > s) addArabicRange(s, e, result);
  }

  // 6. Chaînes arabes de 3+ tomes consécutifs ("1-2-3", "10-11-12")
  const chainRe = new RegExp(ARABIC_3PLUS_CHAIN_RE.source, 'g');
  while ((m = chainRe.exec(withoutYears)) !== null) {
    const nums = m[1].split(/\s*[-–—]\s*/).map((p) => parseInt(p, 10));
    if (
      nums.length >= 3 &&
      nums.every((n) => n > 0 && n <= 300) &&
      nums.every((n, i) => i === 0 || n > nums[i - 1]) &&
      nums[nums.length - 1] - nums[0] <= 20
    ) {
      for (const n of nums) result.add(String(n));
    }
  }

  // 7. Plage arabe nue "1-3" UNIQUEMENT si le titre comporte un signal intégrale/multi-tomes
  //    et en excluant les dates de guerre ("14-18", "39-45") sans marqueur de tome.
  if (result.size < 2 && TITLE_MULTI_VOLUME_CONTEXT_RE.test(withoutYears)) {
    const bareRe = new RegExp(BARE_ARABIC_RANGE_RE.source, 'g');
    while ((m = bareRe.exec(withoutYears)) !== null) {
      const s = parseInt(m[1], 10);
      const e = parseInt(m[2], 10);
      const isHistoricalWarDate = (s === 14 && e === 18) || (s === 39 && e === 45);
      if (!isHistoricalWarDate && e > s) {
        addArabicRange(s, e, result);
      }
    }
  }

  const sorted = Array.from(result).sort((a, b) => parseFloat(a) - parseFloat(b));
  return sorted.length >= 2 ? sorted : [];
}

const EDITORIAL_VOLUME_CLAUSE_RE =
  /(?:r[ée]unit|contient|regroupe|rassemble|int[ée]grale\s+des?|coffret\s+(?:regroupant|contenant|des?))\s+[^.\n]{0,160}|\b(?:tomes?|t\.|vol\.?|volumes?|actes?|albums?|livres?)\s*(?:\d{1,2}|[ivx]{1,6})(?:\s*(?:[-–—à,&]|\bet\b)\s*(?:t\.?\s*|tome\s*|acte\s*)?(?:\d{1,2}|[ivx]{1,6}))+/gi;

const WORD_COUNT_INTEGRAL_RE =
  /\b(?:r[ée]uni(?:t|ssant)|contient|contenant|regroup(?:e|ant)|rassembl(?:e|ant))\s+(?:les\s+)?(deux|trois|quatre|cinq|six|sept|huit|neuf|dix|douze|\d{1,2})\s+(?:premiers?\s+)?(?:tomes?|actes?|albums?|volumes?)\b/i;

const FRENCH_SMALL_NUMBERS: Record<string, number> = {
  deux: 2,
  trois: 3,
  quatre: 4,
  cinq: 5,
  six: 6,
  sept: 7,
  huit: 8,
  neuf: 9,
  dix: 10,
  douze: 12
};

/**
 * Extrait prudemment les numéros de tomes inclus depuis une note MARC (300$a / 327$a) ou un résumé éditorial
 * sans jamais capturer les nombres narratifs d'un synopsis.
 */
export function extractIncludedVolumesFromEditorialText(rawText?: string | null): string[] {
  if (!rawText) return [];
  const text = rawText.trim();
  if (!text) return [];

  const collected = new Set<string>();
  const clauses = text.match(EDITORIAL_VOLUME_CLAUSE_RE) ?? [];
  for (const clause of clauses) {
    // Exclure les mentions de cycle seul ("du cycle 1") sans plage ni liste
    const cleanedClause = clause.replace(/\bcycle\s+\d+\b/gi, ' ');
    for (const v of parseIncludedVolumeNumbers(cleanedClause)) {
      collected.add(v);
    }
  }

  // Note de dépouillement structurée (MARC 327$a / 300$a : "Réunit : 1, Titre A ; 2, Titre B ; 3, Titre C")
  if (collected.size < 2 && /\b(?:r[ée]unit|contient)\s*:/i.test(text)) {
    const afterColon = text.split(/:\s*/).slice(1).join(': ');
    const itemMatches = afterColon.match(/(?:^|[;•\n])\s*(?:t\.?\s*|tome\s*)?(\d{1,2})\s*[,.:–-]/gi) ?? [];
    for (const m of itemMatches) {
      const numMatch = m.match(/(\d{1,2})/);
      if (numMatch) {
        const n = parseInt(numMatch[1], 10);
        if (n > 0 && n <= 150) collected.add(String(n));
      }
    }
  }

  // Mention textuelle explicite "Réunit les quatre tomes" / "Contient les 6 albums"
  if (collected.size < 2) {
    const wordMatch = WORD_COUNT_INTEGRAL_RE.exec(text);
    if (wordMatch) {
      const token = wordMatch[1].toLowerCase();
      const count = /^\d+$/.test(token) ? parseInt(token, 10) : (FRENCH_SMALL_NUMBERS[token] ?? 0);
      if (count >= 2 && count <= 20) {
        for (let n = 1; n <= count; n++) collected.add(String(n));
      }
    }
  }

  const sorted = Array.from(collected).sort((a, b) => parseFloat(a) - parseFloat(b));
  return sorted.length >= 2 ? sorted : [];
}

export function formatIncludedVolumeNumbers(vols?: string[] | null): string {
  const parsed = parseIncludedVolumeNumbers(vols || []);
  if (parsed.length === 0) return '';
  if (parsed.length === 1) return parsed[0];

  const nums = parsed.map((v) => Number(v));
  const isContiguousIntegers =
    nums.every((n) => Number.isInteger(n)) &&
    nums.every((n, i) => i === 0 || n === nums[i - 1] + 1);

  return isContiguousIntegers ? `${nums[0]}-${nums[nums.length - 1]}` : parsed.join(', ');
}

export function formatIntegralRangeLabel(vols?: string[] | null, fallbackLabel?: string): string {
  const formatted = formatIncludedVolumeNumbers(vols);
  if (formatted) return `Int. T.${formatted}`;
  if (fallbackLabel && /int/i.test(fallbackLabel)) return fallbackLabel;
  return 'Intégrale';
}

export type IntegralCheckBook = Pick<
  BookView,
  | 'id'
  | 'title'
  | 'seriesId'
  | 'seriesName'
  | 'volumeNumber'
  | 'volumeLabel'
  | 'isIntegral'
  | 'includedVolumes'
  | 'ownershipStatus'
  | 'primaryIsbn13'
  | 'ownedViaIntegral'
>;

export function findCoveringOwnedIntegral(
  book: IntegralCheckBook,
  ownedIntegrals: IntegralCheckBook[]
): ParentIntegralRef | null {
  if (!book || book.isIntegral || ownedIntegrals.length === 0) return null;

  const bookVol = normalizeSeriesNumber(book.volumeNumber ?? book.volumeLabel);
  if (!bookVol) return null;
  const bookSeriesKey = normalizeTextKey(book.seriesName || '');

  for (const integral of ownedIntegrals) {
    if (integral.id === book.id || !integral.includedVolumes?.length) continue;

    const sameSeriesId = Boolean(book.seriesId && integral.seriesId && book.seriesId === integral.seriesId);
    const sameSeriesName = Boolean(
      bookSeriesKey && integral.seriesName && normalizeTextKey(integral.seriesName) === bookSeriesKey
    );

    if (sameSeriesId || sameSeriesName) {
      const covered = integral.includedVolumes.map((v) => normalizeSeriesNumber(v));
      if (covered.includes(bookVol)) {
        return {
          integralBookId: integral.id,
          title: integral.title,
          isbn13: integral.primaryIsbn13 || undefined
        };
      }
    }
  }
  return null;
}

export function findOwnedVolumesCoveredByIntegral(
  integralBook: IntegralCheckBook,
  ownedLibraryBooks: IntegralCheckBook[]
): RelatedOwnershipHint | null {
  if (!integralBook || !integralBook.isIntegral || integralBook.ownershipStatus === 'owned') {
    return null;
  }

  const normalizedIncluded = Array.from(
    new Set(
      (integralBook.includedVolumes ?? [])
        .map((v) => normalizeSeriesNumber(v))
        .filter((v) => Boolean(v))
    )
  ).sort((a, b) => parseFloat(a) - parseFloat(b));

  if (normalizedIncluded.length === 0) return null;

  const bookSeriesKey = normalizeTextKey(integralBook.seriesName || '');
  const ownedVolSet = new Set<string>();

  for (const cand of ownedLibraryBooks) {
    if (cand.id === integralBook.id || cand.ownershipStatus !== 'owned') continue;

    const sameSeriesId = Boolean(integralBook.seriesId && cand.seriesId && integralBook.seriesId === cand.seriesId);
    const sameSeriesName = Boolean(
      bookSeriesKey && cand.seriesName && normalizeTextKey(cand.seriesName) === bookSeriesKey
    );
    if (!sameSeriesId && !sameSeriesName) continue;

    if (cand.isIntegral) {
      for (const v of cand.includedVolumes ?? []) {
        const norm = normalizeSeriesNumber(v);
        if (norm) ownedVolSet.add(norm);
      }
    } else {
      const vol = normalizeSeriesNumber(cand.volumeNumber ?? cand.volumeLabel);
      if (vol) ownedVolSet.add(vol);
    }
  }

  const ownedVolumes = normalizedIncluded.filter((v) => ownedVolSet.has(v));
  if (ownedVolumes.length === 0) return null;
  const missingVolumes = normalizedIncluded.filter((v) => !ownedVolSet.has(v));

  return {
    kind: 'integral_volumes_owned',
    includedVolumes: normalizedIncluded,
    ownedVolumes,
    missingVolumes,
    totalIncludedVolumes: normalizedIncluded.length,
    isFullyCovered: missingVolumes.length === 0
  };
}

export function annotateIntegralCoverage<T extends IntegralCheckBook>(
  books: T[],
  allLibraryBooks: IntegralCheckBook[]
): T[] {
  const ownedIntegrals = allLibraryBooks.filter((b) => b.isIntegral && b.ownershipStatus === 'owned');
  if (ownedIntegrals.length === 0) {
    return books.map((b) => (b.ownedViaIntegral ? { ...b, ownedViaIntegral: null } : b));
  }

  return books.map((book) => {
    if (book.isIntegral) {
      return book.ownedViaIntegral ? { ...book, ownedViaIntegral: null } : book;
    }
    const covering = findCoveringOwnedIntegral(book, ownedIntegrals);
    return { ...book, ownedViaIntegral: covering };
  });
}

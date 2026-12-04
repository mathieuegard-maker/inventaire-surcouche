// src/shared/bibliographic/text-normalize.util.ts
// Primitives pures de normalisation textuelle et nettoyage bibliographique (zéro import externe).

const LEADING_ARTICLES_RE = /^(?:l'|le\s+|la\s+|les\s+|un\s+|une\s+|des\s+|du\s+|the\s+|a\s+|an\s+)/i;

const STOP_WORDS = new Set([
  'le', 'la', 'les', 'de', 'du', 'des', 'un', 'une', 'et', 'ou', 'au', 'aux',
  'en', 'dans', 'sur', 'par', 'pour', 'avec', 'sans', 'sous', 'vers', 'chez',
  'the', 'of', 'and', 'in', 'to', 'for', 'on', 'with'
]);

const UNIMARC_100_CODED_RE = /^\d{8}[a-z|]\d{4}|y0frey\d{2}/i;
const GENERIC_VOLUME_TITLE_RE = /^(?:tome|vol\.?|volume|t\.?|n°|#)?\s*\d+(?:\s*[-–]\s*\d+)?$/i;
const SERIES_PREFIX_NOISE_RE =
  /^(?:les\s+aventures\s+d(?:e\s+|es\s+|u\s+|['’]\s*)|une\s+aventure\s+d(?:e\s+|es\s+|u\s+|['’]\s*)|(?:(?:un|les?)\s+)?albums?\s+d(?:e\s+|es\s+|u\s+|['’]\s*)|(?:les\s+)?(?:\d+\s+)?gags\s+d(?:e\s+|es\s+|u\s+|['’]\s*)|la\s+s[ée]rie\s+|(?:l['’])?int[ée]grale\s+(?:d(?:e\s+|es\s+|u\s+|['’]\s*)|des\s+aventures\s+d(?:e\s+|es\s+|u\s+|['’]\s*))?)/i;
const SERIES_CLASSIC_SUFFIX_RE = /\s*:\s*s[ée]rie\s+(?:classique|principale|originale)\s*$/i;
const SERIES_INTEGRAL_SUFFIX_RE = /\s*[-–—,:]?\s*(?:l['’])?int[ée]grale(?:\s+.*)?$/i;
const COMPILATION_SERIES_PREFIX_RE =
  /^(?:(?:la\s+)?collection\s+|diptyque\s+|triptyque\s+|coffret\s+|(?:l['’])?int[ée]grale\s+|les\s+archives\s+|anthologie\s+|best\s+of\s+)/i;

export function isCompilationSeriesName(rawSeriesName: string): boolean {
  return COMPILATION_SERIES_PREFIX_RE.test(cleanSeriesName(rawSeriesName));
}

export function normalizeTextKey(value: string): string {
  return (value || '')
    .replace(/œ/gi, 'oe')
    .replace(/æ/gi, 'ae')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’"«»“”.,:;!?()[\]/&+=\\\-–—…_™®©]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Clé alphanumérique compacte sans espaces (ex. "Bwouf allô Bill ?" === "Bwoufallo Bill ?"). */
export function compactAlnumKey(value: string): string {
  return normalizeTextKey(value).replace(/\s+/g, '');
}

export function stripLeadingArticles(value: string): string {
  return (value || '').trim().replace(LEADING_ARTICLES_RE, '').trim();
}

/**
 * Vérifie qu'un libellé bibliographique est majoritairement en alphabet latin
 * afin d'empêcher les libellés non latins (ex. amharique `ሃሪ ፖተር`, arabe, cyrillique, CJK) de polluer séries et titres.
 */
export function isLatinScriptLabel(raw?: string | null): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const letters = trimmed.match(/\p{L}/gu);
  if (!letters || letters.length === 0) return /\d/.test(trimmed);
  const latinLetters = trimmed.match(/\p{Script=Latin}/gu)?.length ?? 0;
  return latinLetters / letters.length >= 0.5;
}

export function normalizeSeriesNumber(raw?: string | number | null): string {
  if (raw === undefined || raw === null) return '';
  const cleaned = String(raw)
    .replace(/^[\[(]|[\])]$/g, '')
    .replace(/^(?:tome|vol\.?|volume|t\.?|n°|#)\s*/i, '')
    .replace(/^[\[(]|[\])]$/g, '')
    .replace(/\.$/, '')
    .trim();
  if (!cleaned || cleaned.length > 12 || /\s/.test(cleaned) || !/[a-z0-9]/i.test(cleaned)) return '';
  if (/^\d+$/.test(cleaned)) {
    const parsed = parseInt(cleaned, 10);
    // Rejette les années de publication glissées dans MARC 460$v par la BnF (ex. "2017", "2023")
    if (parsed >= 1800 && parsed <= 2099) return '';
    return String(parsed);
  }
  return cleaned;
}

export function getLevenshteinDistance(a: string, b: string): number {
  const s1 = normalizeTextKey(a);
  const s2 = normalizeTextKey(b);
  if (s1 === s2) return 0;
  if (!s1.length) return s2.length;
  if (!s2.length) return s1.length;

  const prev = new Array<number>(s2.length + 1);
  const curr = new Array<number>(s2.length + 1);
  for (let j = 0; j <= s2.length; j++) prev[j] = j;

  for (let i = 1; i <= s1.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= s2.length; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= s2.length; j++) prev[j] = curr[j];
  }
  return prev[s2.length];
}

function stemSimpleFrenchPlural(token: string): string {
  if (token.length >= 4 && (token.endsWith('s') || token.endsWith('x'))) {
    return token.slice(0, -1);
  }
  return token;
}

/**
 * Variante de `tokenOverlapRatio` tolérante aux pluriels français simples (`s`/`x` final sur mots >= 4 lettres,
 * ex. « La caste des meta baron » <-> « La caste des Méta-Barons », « Schtroumpf » <-> « Les Schtroumpfs »).
 */
export function seriesTokenOverlapRatio(needle: string, haystack: string): number {
  const rawNeedle = normalizeTextKey(needle).split(' ').filter((tok) => tok.length >= 2);
  const filteredNeedle = rawNeedle.filter((tok) => !STOP_WORDS.has(tok));
  const needleTokens = filteredNeedle.length > 0 ? filteredNeedle : rawNeedle;
  const hayList = normalizeTextKey(haystack).split(' ').filter((tok) => tok.length >= 2);
  if (needleTokens.length === 0 || hayList.length === 0) return 0;

  const hayTokens = new Set(hayList);
  const hayStems = new Set(hayList.map(stemSimpleFrenchPlural));

  let hits = 0;
  for (const tok of needleTokens) {
    if (hayTokens.has(tok) || (tok.length >= 4 && hayStems.has(stemSimpleFrenchPlural(tok)))) {
      hits++;
    }
  }
  return hits / needleTokens.length;
}

export function tokenOverlapRatio(needle: string, haystack: string): number {
  const rawNeedle = normalizeTextKey(needle).split(' ').filter((tok) => tok.length >= 2);
  const filteredNeedle = rawNeedle.filter((tok) => !STOP_WORDS.has(tok));
  const needleTokens = filteredNeedle.length > 0 ? filteredNeedle : rawNeedle;
  const hayTokens = new Set(normalizeTextKey(haystack).split(' ').filter((tok) => tok.length >= 2));
  if (needleTokens.length === 0 || hayTokens.size === 0) return 0;

  let hits = 0;
  for (const tok of needleTokens) {
    if (hayTokens.has(tok)) hits++;
  }
  return hits / needleTokens.length;
}

export function cleanTitle(rawTitle: string): string {
  if (!rawTitle) return '';
  return rawTitle.replace(/\|/g, '').split('/')[0].trim();
}

export function isTechnicalUnimarcHeader(raw: string): boolean {
  return UNIMARC_100_CODED_RE.test((raw || '').trim());
}

/**
 * Nettoie un nom d'auteur MARC (rejette l'en-tête codé UNIMARC 100$a, retire les rôles et dates, inverse Nom, Prénom).
 */
export function cleanAuthor(rawAuthor: string): string {
  if (!rawAuthor) return '';
  if (isTechnicalUnimarcHeader(rawAuthor)) return '';

  let cleaned = rawAuthor
    .replace(
      /\.\s*(?:auteur(?:\s+du\s+texte|\s+adaptateur)?|illustrateur|dessinateur|sc[ée]nariste|traducteur|coloriste|directeur(?:\s+de\s+publication)?|pr[ée]facier|[ée]diteur(?:\s+scientifique)?|collaborateur|adaptateur|postfacier|photographe|cartographe|compositeur|interpr[èe]te)\b.*$/i,
      ''
    )
    .trim();

  cleaned = cleaned
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/^\d{4}-\d{0,4}\s+/, '')
    .replace(/\s+\d{4}-\d{0,4}$/, '')
    .trim();

  if (!/\b[A-Z]\.$/.test(cleaned)) {
    cleaned = cleaned.replace(/[.\s]+$/, '').trim();
  }

  if (cleaned.includes(',')) {
    const parts = cleaned.split(',');
    const lastName = parts[0].trim();
    const firstName = parts.slice(1).join(',').trim();
    return `${firstName} ${lastName}`.trim();
  }
  return cleaned;
}

export function cleanPublisher(rawPublisher: string): string {
  if (!rawPublisher) return '';
  return rawPublisher.replace(/\s*\([^)]*\)\s*$/, '').trim();
}

export function cleanPublishDate(rawDate: string): string {
  if (!rawDate) return '';
  const match = rawDate.match(/\d{4}/);
  return match ? match[0] : '';
}

export function cleanPageCount(rawFormat: string): number | undefined {
  if (!rawFormat) return undefined;
  const match = rawFormat.match(/(\d+)\s*p\b/i);
  return match ? parseInt(match[1], 10) : undefined;
}

export function cleanSeriesName(series: string): string {
  if (!series) return '';
  return series
    .replace(/\|/g, '')
    .replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/^[\s"«“”»]+|[\s"«“”»]+$/g, '')
    .replace(/\.+$/, '')
    .trim();
}

export function extractAuthorLastNameForQuery(rawAuthor?: string): string {
  if (!rawAuthor) return '';
  const trimmed = rawAuthor.trim();
  if (isTechnicalUnimarcHeader(trimmed) || /^(?:auteur\s+inconnu|inconnu)$/i.test(trimmed)) {
    return '';
  }
  const segments = trimmed
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/["()]/g, ' ')
    .split(/\s+(?:et|and)\s+|[,;/&]|\s+-\s+/i)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const seg of segments) {
    const words = seg
      .split(/\s+/)
      .map((w) => w.replace(/^[.'’]+|[.'’]+$/g, ''))
      .filter((w) => w.replace(/[^a-zA-ZÀ-ÿ]/g, '').length >= 2);
    if (words.length > 0) return words[words.length - 1];
  }
  return '';
}

/**
 * Retire les préfixes de compilations/collections kiosque ("La collection ...", "Les archives ...",
 * "Coffret ...", "L'intégrale de ...") pour retrouver le nom de série canonique lors d'une recherche multi-éditions.
 */
export function stripCompilationSeriesPrefix(rawSeriesName: string): string {
  const cleaned = cleanSeriesName(rawSeriesName);
  const head = cleaned.split(/\s*[,—–]\s*/)[0].trim();
  const withoutCompilation = head.replace(COMPILATION_SERIES_PREFIX_RE, '').trim();
  const withoutNoise = withoutCompilation.replace(SERIES_PREFIX_NOISE_RE, '').trim();
  const stripped = withoutNoise.replace(SERIES_INTEGRAL_SUFFIX_RE, '').trim();
  return stripped.length >= 2 ? stripped : withoutCompilation.length >= 2 ? withoutCompilation : cleaned;
}

const EDITION_CUT_TAG_SUFFIX_RE =
  /(?:\s*[-–—,:]?\s*)(urban\s+nomad|nomad|full\s*color|perfect(?:\s+[ée]dition)?|[ée]dition\s+perfect|deluxe|kanzenban|[ée]dition\s+double|double|prestige|collector|ultimate|absolute|compendium|bunko|grand\s+format|poche|noir\s+et\s+blanc)\s*$/i;

const EDITION_CUT_TAG_ANYWHERE_RE =
  /\b(?:urban\s+nomad|nomad|full\s*color|perfect(?:\s+[ée]dition)?|deluxe|kanzenban|[ée]dition\s+double|prestige|collector|ultimate|absolute|compendium|bunko|grand\s+format|poche)\b/i;

/**
 * Retire un marqueur éditorial de découpage en fin de nom de série (ex. "Fables Nomad" -> "Fables",
 * "Dragon Ball Full Color" -> "Dragon Ball") pour relier les découpages d'une même franchise.
 */
export function stripEditionCutSuffix(rawSeriesName: string): {
  baseName: string;
  normalizedKey: string;
  editionTag: string | null;
} {
  const { baseName: franchiseBase } = extractFranchiseBaseName(rawSeriesName);
  const match = franchiseBase.match(EDITION_CUT_TAG_SUFFIX_RE);
  if (match) {
    const stripped = franchiseBase.slice(0, match.index).replace(/[\s\-–—,:]+$/, '').trim();
    if (stripped.length >= 2) {
      return {
        baseName: stripped,
        normalizedKey: normalizeTextKey(stripped.replace(/\s*&\s*/g, ' et ')),
        editionTag: normalizeTextKey(match[1])
      };
    }
  }
  return {
    baseName: franchiseBase,
    normalizedKey: normalizeTextKey(franchiseBase.replace(/\s*&\s*/g, ' et ')),
    editionTag: null
  };
}

export function hasDistinctEditionCutTag(rawLabel?: string | null): boolean {
  if (!rawLabel) return false;
  return EDITION_CUT_TAG_ANYWHERE_RE.test(rawLabel);
}

/**
 * Extrait le tronc commun normalisé d'une franchise (ex: "Astérix, la grande collection" -> "asterix",
 * "Les Aventures d'Astérix" -> "asterix") sans liste éditoriale codée en dur.
 */
export function extractFranchiseBaseName(rawSeriesName: string): { baseName: string; normalizedKey: string } {
  const cleaned = cleanSeriesName(rawSeriesName).replace(SERIES_CLASSIC_SUFFIX_RE, '').trim();
  const head = cleaned.split(/\s*[,—–]\s*/)[0].trim();
  const withoutPrefix = head.replace(SERIES_PREFIX_NOISE_RE, '').trim();
  const stripped = withoutPrefix.replace(SERIES_INTEGRAL_SUFFIX_RE, '').trim();
  const baseName = stripped.length >= 2 ? stripped : withoutPrefix.length >= 2 ? withoutPrefix : cleaned;
  // Unifie `&` et `et` dans la clé de franchise ("Boule & Bill" === "Boule et Bill", "Blake & Mortimer" === "Blake et Mortimer")
  return {
    baseName,
    normalizedKey: normalizeTextKey(baseName.replace(/\s*&\s*/g, ' et '))
  };
}

/**
 * Indique si un titre d'ouvrage est générique vis-à-vis de sa série (ex: "Tome 1", "Bug", "Bug, Tome 4")
 * et ne permet donc pas à lui seul de distinguer deux tomes ou d'écraser un titre distinctif.
 */
export function isGenericVolumeTitle(title: string, seriesName: string): boolean {
  const cleanT = normalizeTextKey(title);
  const cleanS = normalizeTextKey(seriesName);
  if (!cleanT) return true;
  if (GENERIC_VOLUME_TITLE_RE.test(title.trim())) return true;
  if (cleanS && cleanT === cleanS) return true;
  if (cleanS && cleanT.startsWith(cleanS)) {
    const rest = cleanT.slice(cleanS.length).trim();
    if (!rest || GENERIC_VOLUME_TITLE_RE.test(rest)) return true;
  }
  if (cleanS) {
    const strippedTitle = cleanTitle(title).replace(SERIES_PREFIX_NOISE_RE, '').trim();
    const normStripped = normalizeTextKey(strippedTitle.replace(/\s*&\s*/g, ' et '));
    const normSeriesUnified = normalizeTextKey(seriesName.replace(/\s*&\s*/g, ' et '));
    if (normStripped && normSeriesUnified) {
      if (normStripped === normSeriesUnified) return true;
      if (normStripped.startsWith(normSeriesUnified)) {
        const rest = normStripped.slice(normSeriesUnified.length).trim();
        if (!rest || GENERIC_VOLUME_TITLE_RE.test(rest)) return true;
      }
    }
  }
  return false;
}

const SERIES_TITLE_ABBREV_MAP: Record<string, string> = {
  sgt: 'sergent',
  lt: 'lieutenant',
  cap: 'capitaine',
  capt: 'capitaine',
  dr: 'docteur',
  prof: 'professeur',
  st: 'saint',
  ste: 'sainte',
  mr: 'monsieur',
  mme: 'madame'
};

function expandCommonTitleAbbreviations(normText: string): string {
  return normText
    .split(' ')
    .filter(Boolean)
    .map((tok) => SERIES_TITLE_ABBREV_MAP[tok] ?? tok)
    .join(' ');
}

/**
 * Vérifie si un nom de série candidat (ex. issu d'une colonne BnF 460) est structurellement compatible
 * avec la série retenue (même clé normalisée, même tronc de franchise ou fort recouvrement bilatéral).
 * Empêche une collection éditoriale hétérogène (ex. "Les archives Tintin") de contaminer une série canonique ("Les Aventures de Tintin").
 */
export function isCompatibleSeriesName(candidateSeries: string | undefined, winningSeries: string): boolean {
  if (!candidateSeries || !winningSeries) return false;
  const cleanCand = cleanSeriesName(candidateSeries);
  const cleanWin = cleanSeriesName(winningSeries);
  const normCand = expandCommonTitleAbbreviations(normalizeTextKey(cleanCand));
  const normWin = expandCommonTitleAbbreviations(normalizeTextKey(cleanWin));
  if (!normCand || !normWin) return false;
  if (normCand === normWin) return true;

  // Empêche une collection kiosque / compilation préfixée ("La collection Spirou et Fantasio",
  // "Diptyque Spirou et Fantasio", "Les archives Tintin") de contaminer une série canonique
  if (COMPILATION_SERIES_PREFIX_RE.test(cleanCand) !== COMPILATION_SERIES_PREFIX_RE.test(cleanWin)) {
    return false;
  }

  const candBase = expandCommonTitleAbbreviations(extractFranchiseBaseName(cleanCand).normalizedKey);
  const winBase = expandCommonTitleAbbreviations(extractFranchiseBaseName(cleanWin).normalizedKey);
  if (candBase && winBase && candBase === winBase) return true;

  return seriesTokenOverlapRatio(normCand, normWin) >= 0.7 && seriesTokenOverlapRatio(normWin, normCand) >= 0.7;
}

function matchesAuthorInitialsAndSurname(fullTokens: string[], shortTokens: string[]): boolean {
  if (fullTokens.length < 2 || shortTokens.length < 2) return false;
  const fullSet = new Set(fullTokens.filter((t) => t.length >= 2));
  // Sépare les jetons qui ressemblent à des initiales (1 à 3 lettres) des noms de famille (>= 3 lettres)
  const shortSurnames = shortTokens.filter((t) => t.length >= 3 && fullSet.has(t));
  if (shortSurnames.length === 0) return false;
  const surnameSet = new Set(shortSurnames);
  const shortInitialTokens = shortTokens.filter((t) => !surnameSet.has(t));
  if (shortInitialTokens.length === 0) return false;
  // Chaque jeton restant doit être court (1–3 lettres, ex. "ep", "jm", "jf", "e", "p")
  if (!shortInitialTokens.every((t) => /^[a-z]{1,3}$/.test(t))) return false;
  const remainingFull = fullTokens.filter((t) => !surnameSet.has(t));
  if (remainingFull.length === 0) return false;

  const expectedInitials = shortInitialTokens.join('');
  const fullInitials = remainingFull.map((t) => t[0]).join('');
  // "ep" matche "edgar p" ("ep"), "jm" matche "jean michel" ("jm"), "e" matche "edgar p" ("ep")
  return fullInitials.startsWith(expectedInitials) || expectedInitials.startsWith(fullInitials);
}

/**
 * Compare un nom d'auteur candidat à une cible (simple ou duo "Auteur 1 / Auteur 2", "Auteur 1 & Auteur 2")
 * de manière insensible aux accents, tirets, majuscules, initiales doubles ("EP Jacobs" <-> "Edgar P. Jacobs")
 * et ordre "Prénom Nom" vs "Nom, Prénom".
 */
export function matchesAuthorName(candidateAuthor: string, targetAuthor: string): boolean {
  const cand = normalizeTextKey(candidateAuthor);
  if (!cand || !targetAuthor?.trim()) return false;

  const targetParts = targetAuthor
    .split(/\s*(?:\/|&|;|\bet\b|\band\b)\s*/i)
    .map((p) => normalizeTextKey(p))
    .filter(Boolean);
  if (targetParts.length === 0) return false;

  const candAllTokens = cand.split(' ').filter(Boolean);
  const candTokens = new Set(candAllTokens.filter((tok) => tok.length >= 2));

  return targetParts.some((target) => {
    if (cand === target) return true;
    if (target.length >= 3 && cand.includes(target)) return true;
    if (cand.length >= 3 && target.includes(cand)) return true;
    const targetAllTokens = target.split(' ').filter(Boolean);
    const targetTokens = targetAllTokens.filter((tok) => tok.length >= 2);
    if (targetTokens.length > 0 && targetTokens.every((tok) => candTokens.has(tok))) {
      return true;
    }
    return (
      matchesAuthorInitialsAndSurname(candAllTokens, targetAllTokens) ||
      matchesAuthorInitialsAndSurname(targetAllTokens, candAllTokens)
    );
  });
}

const EDITION_MATCH_STOP_WORDS = new Set([
  'collection',
  'edition',
  'editions',
  'ed',
  'les',
  'des',
  'le',
  'la',
  'du',
  'de'
]);

/**
 * Vérifie que tous les jetons significatifs d'une collection/édition demandée (ex. "Urban Nomad")
 * apparaissent dans la cible (ex. "Urban comics nomad"), indépendamment d'un mot intercalaire.
 */
export function allEditionTokensPresent(haystack: string, needle: string): boolean {
  const normHay = normalizeTextKey(haystack);
  const normNeedle = normalizeTextKey(needle);
  if (!normHay || !normNeedle) return false;
  if (normHay.includes(normNeedle)) return true;

  const hayTokens = new Set(normHay.split(' ').filter((tok) => tok.length >= 2));
  const rawNeedleTokens = normNeedle.split(' ').filter((tok) => tok.length >= 2);
  const filtered = rawNeedleTokens.filter((tok) => !EDITION_MATCH_STOP_WORDS.has(tok));
  const needleTokens = filtered.length > 0 ? filtered : rawNeedleTokens;
  if (needleTokens.length === 0) return false;
  return needleTokens.every((tok) => hayTokens.has(tok));
}

/**
 * Formate de manière compacte une liste d'auteurs pour les cartes / bulles de présentation (notamment sur PC)
 * afin d'éviter d'étirer les cartes lorsque beaucoup d'auteurs sont présents :
 * affiche au maximum `maxShown` auteurs suivis de `, …`, tout en retournant la liste complète pour `title`.
 */
export function formatCompactAuthors(
  authors: string[] | null | undefined,
  fallback = '',
  maxShown = 2
): { display: string; full: string } {
  const clean = (authors ?? []).map((a) => a.trim()).filter(Boolean);
  if (clean.length === 0) return { display: fallback, full: fallback };
  const full = clean.join(', ');
  if (clean.length <= maxShown) {
    return { display: full, full };
  }
  return {
    display: `${clean.slice(0, maxShown).join(', ')}, …`,
    full
  };
}

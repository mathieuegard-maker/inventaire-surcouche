// src/server/connectors/inventaire.connector.ts
// Connecteur Inventaire.io : graphe Édition (isbn: -> inv:...) -> Œuvre (P629) -> Série (P179), couvertures (invp:P2) & recherche textuelle.

import { parseRomanNumeral } from '../../shared/bibliographic/integral.util';
import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import {
  cleanPublishDate,
  cleanSeriesName,
  cleanTitle,
  isLatinScriptLabel,
  normalizeSeriesNumber,
  normalizeTextKey
} from '../../shared/bibliographic/text-normalize.util';
import type { HttpClient } from './http-client';
import type { GraphSeriesWork, InventaireConnector, SourceCandidateRecord } from './types';

const INV_API = 'https://inventaire.io/api/entities';
const INV_SEARCH_API = 'https://inventaire.io/api/search';

interface InvEntity {
  uri?: string;
  type?: string;
  labels?: Record<string, string>;
  claims?: Record<string, Array<string | number>>;
  image?: { url?: string };
}

interface InvByUrisResponse {
  entities?: Record<string, InvEntity>;
  redirects?: Record<string, string>;
}

interface InvReverseClaimsResponse {
  uris?: string[];
}

interface InvSearchResponse {
  results?: Array<{
    uri?: string;
    type?: string;
    label?: string;
    description?: string;
    image?: string;
  }>;
}

const LATIN_LANG_PRIORITY = [
  'fr',
  'en',
  'it',
  'de',
  'es',
  'pt',
  'nl',
  'ca',
  'ro',
  'pl',
  'sv',
  'da',
  'no',
  'fi',
  'fromclaims'
];

function pickLabel(labels?: Record<string, string>): string {
  if (!labels) return '';
  for (const lang of LATIN_LANG_PRIORITY) {
    const val = labels[lang]?.trim();
    if (val && isLatinScriptLabel(val)) return val;
  }
  for (const val of Object.values(labels)) {
    const trimmed = val?.trim();
    if (trimmed && isLatinScriptLabel(trimmed)) return trimmed;
  }
  return '';
}

function firstClaimString(entity: InvEntity | undefined, prop: string): string | undefined {
  const arr = entity?.claims?.[prop];
  if (!arr || arr.length === 0) return undefined;
  return String(arr[0]);
}

function claimStrings(entity: InvEntity | undefined, prop: string): string[] {
  const arr = entity?.claims?.[prop];
  if (!arr) return [];
  return arr.map((v) => String(v)).filter(Boolean);
}

function extractWikidataQid(uri?: string): string | undefined {
  if (!uri) return undefined;
  const match = uri.match(/^wd:(Q\d+)$/i);
  return match ? match[1].toUpperCase() : undefined;
}

function resolveInvImageUrl(entity?: InvEntity): string | undefined {
  const rawUrl = entity?.image?.url;
  if (rawUrl) {
    if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) return rawUrl;
    if (rawUrl.startsWith('/')) return `https://inventaire.io${rawUrl}`;
  }
  // Inventaire stocke le hash image dans `invp:P2` -> https://inventaire.io/img/entities/<hash>
  const hash = firstClaimString(entity, 'invp:P2');
  if (hash && /^[a-f0-9]{16,64}$/i.test(hash)) {
    return `https://inventaire.io/img/entities/${hash}`;
  }
  return undefined;
}

function entityMatchesIsbn13(entity: InvEntity, isbn13: string): boolean {
  const p212 = claimStrings(entity, 'wdt:P212');
  for (const raw of p212) {
    if (isbnUtil.normalizeToIsbn13(raw) === isbn13) return true;
  }
  return false;
}

function isFrenchEdition(entity: InvEntity, isbn13s: string[]): boolean {
  const langs = claimStrings(entity, 'wdt:P407');
  if (langs.some((l) => l.toLowerCase() === 'wd:q150')) return true;
  if (isbn13s.some((isbn) => isbn.startsWith('9782') || isbn.startsWith('97910'))) return true;
  return false;
}

function extractEditionIsbn13s(entity: InvEntity): string[] {
  const out: string[] = [];
  for (const raw of [...claimStrings(entity, 'wdt:P212'), ...claimStrings(entity, 'wdt:P957')]) {
    const norm = isbnUtil.normalizeToIsbn13(raw);
    if (norm && !out.includes(norm)) out.push(norm);
  }
  return out;
}

export function createInventaireConnector(http: HttpClient): InventaireConnector {
  async function fetchEntitiesRaw(
    uris: string[],
    includeRelatives = true
  ): Promise<{ entities: Record<string, InvEntity>; redirects: Record<string, string> }> {
    const clean = Array.from(new Set(uris.filter(Boolean)));
    if (clean.length === 0) return { entities: {}, redirects: {} };

    const entities: Record<string, InvEntity> = {};
    const redirects: Record<string, string> = {};
    const relParam = includeRelatives ? `&relatives=${encodeURIComponent('wdt:P629|wdt:P179|wdt:P50|wdt:P123')}` : '';
    const cachePrefix = includeRelatives ? 'inv:uris:v2' : 'inv:ed:v1';

    // Lots de 30 URIs max pour respecter l'API Inventaire
    for (let i = 0; i < clean.length; i += 30) {
      const slice = clean.slice(i, i + 30);
      const url = `${INV_API}?action=by-uris&uris=${encodeURIComponent(slice.join('|'))}${relParam}`;
      const data = await http.fetchJson<InvByUrisResponse>({
        source: 'inventaire',
        url,
        timeoutMs: 7500,
        minIntervalMs: 150,
        cacheKey: `${cachePrefix}:${slice.sort().join('|')}`,
        cacheTtlSec: 60 * 60 * 24 * 7
      });
      if (data?.entities) Object.assign(entities, data.entities);
      if (data?.redirects) Object.assign(redirects, data.redirects);
    }
    return { entities, redirects };
  }

  /**
   * Résout en lot les éditions FR (ISBN-13 `wdt:P212`, date `wdt:P577`, pagination `wdt:P1104`, couverture `invp:P2`)
   * pour une liste d'œuvres via `reverse-claims wdt:P629` -> `by-uris`.
   */
  async function resolveEditionsForWorks(
    workUris: string[],
    maxEditionsPerWork = 10
  ): Promise<
    Map<
      string,
      {
        isbn13s: string[];
        coverUrl: string | null;
        coverUrls: string[];
        frTitle: string | null;
        publishYear: string | null;
        pageCount: number | null;
        editionRecords: NonNullable<GraphSeriesWork['editionRecords']>;
      }
    >
  > {
    const rawEdUrisByWork = new Map<string, string[]>();
    const editionUrisToFetch: string[] = [];

    // Récupération des reverse-claims par petits lots de 3 en parallèle (moins de pression burst sur Inventaire.io)
    for (let i = 0; i < workUris.length; i += 3) {
      const batch = workUris.slice(i, i + 3);
      await Promise.all(
        batch.map(async (workUri) => {
          const edRev = await http.fetchJson<InvReverseClaimsResponse>({
            source: 'inventaire',
            url: `${INV_API}?action=reverse-claims&property=wdt:P629&value=${encodeURIComponent(workUri)}`,
            timeoutMs: 8000,
            minIntervalMs: 80,
            cacheKey: `inv:work-editions:${workUri}`,
            cacheTtlSec: 60 * 60 * 24 * 7
          });
          const uris = (edRev?.uris ?? []).slice(0, maxEditionsPerWork);
          rawEdUrisByWork.set(workUri, uris);
          for (const u of uris) {
            if (!u.startsWith('isbn:')) editionUrisToFetch.push(u);
          }
        })
      );
    }

    const { entities: edEntities, redirects: edRedirects } =
      editionUrisToFetch.length > 0 ? await fetchEntitiesRaw(editionUrisToFetch, false) : { entities: {}, redirects: {} };

    const result = new Map<
      string,
      {
        isbn13s: string[];
        coverUrl: string | null;
        coverUrls: string[];
        frTitle: string | null;
        publishYear: string | null;
        pageCount: number | null;
        editionRecords: NonNullable<GraphSeriesWork['editionRecords']>;
      }
    >();

    for (const workUri of workUris) {
      const uris = rawEdUrisByWork.get(workUri) ?? [];
      type ResolvedEdEntry = {
        isbns: string[];
        cover: string | null;
        title: string | null;
        publishYear: string | null;
        pageCount: number | null;
      };
      const frEntries: ResolvedEdEntry[] = [];
      const otherEntries: ResolvedEdEntry[] = [];

      for (const u of uris) {
        if (u.startsWith('isbn:')) {
          const norm = isbnUtil.normalizeToIsbn13(u.slice(5));
          if (norm) {
            const bucket = norm.startsWith('9782') || norm.startsWith('97910') ? frEntries : otherEntries;
            bucket.push({ isbns: [norm], cover: null, title: null, publishYear: null, pageCount: null });
          }
          continue;
        }
        const resolvedUri = edRedirects[u] ?? u;
        const ed = edEntities[u] ?? edEntities[resolvedUri];
        if (!ed) continue;

        // Ignorer les éditions omnibus / intégrales couvrant plusieurs œuvres (ex. "Astérix le Gaulois - La Serpe d'or")
        if (claimStrings(ed, 'wdt:P629').length > 1) continue;

        const isbns = extractEditionIsbn13s(ed);
        const rawCov = resolveInvImageUrl(ed) ?? null;
        const cover = rawCov && !/\.svg(?:[?#]|$)/i.test(rawCov) && !/wikimedia\.org/i.test(rawCov) ? rawCov : null;
        const title = cleanTitle(firstClaimString(ed, 'wdt:P1476') || '') || null;
        const publishYear = cleanPublishDate(firstClaimString(ed, 'wdt:P577') || '') || null;
        const rawPages = firstClaimString(ed, 'wdt:P1104');
        const pageCount = rawPages && /^\d+$/.test(rawPages) ? parseInt(rawPages, 10) : null;

        if (isFrenchEdition(ed, isbns)) {
          frEntries.push({ isbns, cover, title, publishYear, pageCount });
        } else {
          otherEntries.push({ isbns, cover, title, publishYear, pageCount });
        }
      }

      const preferred = frEntries.length > 0 ? frEntries : otherEntries;
      // Placer d'abord les éditions ayant une couverture éditeur
      preferred.sort((a, b) => (b.cover ? 1 : 0) - (a.cover ? 1 : 0));

      const isbn13s: string[] = [];
      const coverUrls: string[] = [];
      const editionRecords: NonNullable<GraphSeriesWork['editionRecords']> = [];
      const seenEdIsbn = new Set<string>();
      let frTitle: string | null = null;
      let earliestYear: number | null = null;
      let pageCount: number | null = null;

      for (const entry of preferred) {
        for (const isbn of entry.isbns) {
          if (!isbn13s.includes(isbn)) isbn13s.push(isbn);
          if (!seenEdIsbn.has(isbn)) {
            seenEdIsbn.add(isbn);
            editionRecords.push({
              isbn13: isbn,
              publishYear: entry.publishYear,
              pageCount: entry.pageCount,
              coverUrl: entry.cover,
              source: 'inventaire'
            });
          }
        }
        if (entry.cover && !coverUrls.includes(entry.cover)) coverUrls.push(entry.cover);
        if (!frTitle && frEntries.length > 0 && entry.title) frTitle = entry.title;
        if (entry.publishYear) {
          const parsedYear = parseInt(entry.publishYear, 10);
          if (Number.isFinite(parsedYear) && (earliestYear === null || parsedYear < earliestYear)) {
            earliestYear = parsedYear;
          }
        }
        if (pageCount === null && entry.pageCount !== null) {
          pageCount = entry.pageCount;
        }
      }
      // Ajouter aussi les couvertures d'autres éditions si besoin (pour la galerie "Rechercher d'autres couvertures")
      if (frEntries.length > 0) {
        for (const entry of otherEntries) {
          if (entry.cover && !coverUrls.includes(entry.cover)) coverUrls.push(entry.cover);
        }
      }

      result.set(workUri, {
        isbn13s,
        coverUrl: coverUrls[0] ?? null,
        coverUrls,
        frTitle,
        publishYear: earliestYear !== null ? String(earliestYear) : null,
        pageCount,
        editionRecords
      });
    }

    return result;
  }

  /**
   * Hydrate en 1 seul appel groupé les entités liées manquantes (série P179 + auteurs/scénaristes/dessinateurs P50/P58/P110)
   * afin que `searchByText`, `fetchSeriesWorks` et `lookupByIsbn` soient 100 % symétriques.
   */
  async function hydrateWorkRelatives(
    entities: Record<string, InvEntity>,
    workUris: string[],
    extraUris: Array<string | undefined> = []
  ): Promise<void> {
    const missing = new Set<string>();
    for (const u of extraUris) {
      if (u && !entities[u]) missing.add(u);
    }
    for (const workUri of workUris) {
      const work = entities[workUri];
      if (!work) continue;
      const seriesUri = firstClaimString(work, 'wdt:P179');
      if (seriesUri && !entities[seriesUri]) missing.add(seriesUri);
      for (const prop of ['wdt:P50', 'wdt:P58', 'wdt:P110', 'wdt:P6338']) {
        for (const u of claimStrings(work, prop)) {
          if (u && !entities[u]) missing.add(u);
        }
      }
    }
    const list = Array.from(missing);
    if (list.length === 0) return;
    const rel = await fetchEntitiesRaw(list, false);
    Object.assign(entities, rel.entities);
    for (const [from, to] of Object.entries(rel.redirects)) {
      if (!entities[from] && rel.entities[to]) {
        entities[from] = rel.entities[to];
      }
    }
  }

  function extractWorkCreators(
    entities: Record<string, InvEntity>,
    entity: InvEntity | undefined
  ): { authors: string[]; scriptwriters: string[]; illustrators: string[]; colorists: string[] } {
    const pickNames = (prop: string): string[] =>
      claimStrings(entity, prop)
        .map((u) => pickLabel(entities[u]?.labels))
        .filter(Boolean);
    const baseAuthors = pickNames('wdt:P50');
    const scriptwriters = pickNames('wdt:P58');
    const illustrators = pickNames('wdt:P110');
    const colorists = pickNames('wdt:P6338');
    const allAuthors = Array.from(new Set([...baseAuthors, ...scriptwriters, ...illustrators]));
    return { authors: allAuthors, scriptwriters, illustrators, colorists };
  }

  return {
    async lookupByIsbn(isbn13: string): Promise<SourceCandidateRecord | null> {
      const editionUri = `isbn:${isbn13}`;
      const { entities, redirects } = await fetchEntitiesRaw([editionUri]);
      const redirected = redirects[editionUri];
      const edition =
        entities[editionUri] ??
        (redirected ? entities[redirected] : undefined) ??
        Object.values(entities).find((e) => e.uri === editionUri || entityMatchesIsbn13(e, isbn13)) ??
        Object.values(entities).find((e) => e.type === 'edition');
      if (!edition) return null;

      const workUris = claimStrings(edition, 'wdt:P629');
      const missingWorkUris = workUris.filter((uri) => !entities[uri]);
      if (missingWorkUris.length > 0) {
        const extra = await fetchEntitiesRaw(missingWorkUris);
        Object.assign(entities, extra.entities);
        for (const [k, v] of Object.entries(extra.redirects)) {
          redirects[k] = v;
        }
      }

      const resolvedWorks: InvEntity[] = workUris
        .map((uri) => entities[uri] ?? (redirects[uri] ? entities[redirects[uri]] : undefined))
        .filter((w): w is InvEntity => Boolean(w));

      const isMultiWorkEdition = workUris.length >= 2;
      const primaryWorkUri = isMultiWorkEdition ? undefined : workUris[0];
      const primaryWork = resolvedWorks[0];

      const seriesUri =
        resolvedWorks.map((w) => firstClaimString(w, 'wdt:P179')).find((u): u is string => Boolean(u)) ?? undefined;
      const publisherUri = firstClaimString(edition, 'wdt:P123');
      const editionAuthorUris = claimStrings(edition, 'wdt:P50');

      await hydrateWorkRelatives(entities, workUris.slice(0, 10), [
        seriesUri,
        publisherUri,
        ...editionAuthorUris
      ]);

      const series = seriesUri ? entities[seriesUri] : undefined;
      const creators = extractWorkCreators(entities, primaryWork ?? edition);
      const publisher = publisherUri ? pickLabel(entities[publisherUri]?.labels) || undefined : undefined;

      const editionSubtitle = firstClaimString(edition, 'wdt:P1680') || undefined;
      const title = cleanTitle(
        firstClaimString(edition, 'wdt:P1476') ||
          (!isMultiWorkEdition ? pickLabel(primaryWork?.labels) : '') ||
          pickLabel(edition.labels)
      );
      if (!title) return null;

      const seriesName = series ? cleanSeriesName(pickLabel(series.labels)) : undefined;

      // Pour une édition multi-œuvres (`wdt:P629` >= 2 -> intégrale / recueil structuré dans le graphe) :
      // - NE JAMAIS rattacher l'édition à l'œuvre unitaire n°1 (`inventaireWorkUri` / `wikidataWorkQid` = undefined)
      // - Extraire les numéros de tomes inclus depuis `wdt:P1545` de chaque œuvre membre + leurs titres
      // - Extraire le n° de l'intégrale uniquement depuis le sous-titre d'édition (ex. "Livre I" -> "1")
      let volumeNumber = '';
      let includedVolumesHint: string[] | undefined;
      let includedWorkTitles: string[] | undefined;

      if (isMultiWorkEdition) {
        const incVols = new Set<string>();
        const incTitles: string[] = [];
        for (const w of resolvedWorks) {
          const v = normalizeSeriesNumber(firstClaimString(w, 'wdt:P1545'));
          if (v && /^\d+(?:\.\d+)?$/.test(v)) incVols.add(v);
          const lbl = cleanTitle(pickLabel(w.labels));
          if (lbl && !incTitles.some((t) => normalizeTextKey(t) === normalizeTextKey(lbl))) {
            incTitles.push(lbl);
          }
        }
        if (incVols.size >= 2) {
          includedVolumesHint = Array.from(incVols).sort((a, b) => parseFloat(a) - parseFloat(b));
        }
        if (incTitles.length >= 2) {
          includedWorkTitles = incTitles;
        }
        if (editionSubtitle) {
          const numMatch = editionSubtitle.match(/\b(?:livre|tome|vol\.?|volume|int[ée]grale)\s*(\d{1,2}|[ivx]{1,5})\b/i);
          if (numMatch) {
            const rawTok = numMatch[1];
            if (/^\d+$/.test(rawTok)) volumeNumber = String(parseInt(rawTok, 10));
            else {
              const rom = parseRomanNumeral(rawTok);
              if (rom !== null) volumeNumber = String(rom);
            }
          }
        }
      } else {
        volumeNumber = normalizeSeriesNumber(firstClaimString(primaryWork, 'wdt:P1545'));
      }

      const rawPages = firstClaimString(edition, 'wdt:P1104');
      const pageCount = rawPages && /^\d+$/.test(rawPages) ? parseInt(rawPages, 10) : undefined;
      const publishYear = cleanPublishDate(firstClaimString(edition, 'wdt:P577') || '');

      return {
        source: 'inventaire',
        isbn13,
        title,
        subtitle: editionSubtitle ? cleanTitle(editionSubtitle) : undefined,
        seriesName: seriesName || undefined,
        seriesLinkKind: seriesName ? 'graph_p179' : undefined,
        volumeNumber: volumeNumber || undefined,
        wikidataSeriesQid: extractWikidataQid(seriesUri),
        inventaireSeriesUri: seriesUri,
        authors: creators.authors,
        scriptwriters: creators.scriptwriters,
        illustrators: creators.illustrators,
        colorists: creators.colorists,
        publisher,
        publishYear: publishYear || undefined,
        pageCount,
        rawSubjects: [],
        wikidataWorkQid: extractWikidataQid(primaryWorkUri),
        inventaireWorkUri: primaryWorkUri,
        isIntegralHint: isMultiWorkEdition ? true : undefined,
        includedVolumesHint,
        includedWorkTitles,
        coverUrl: resolveInvImageUrl(edition) ?? (!isMultiWorkEdition ? resolveInvImageUrl(primaryWork) : undefined)
      };
    },

    async searchSeriesUri(
      seriesName: string
    ): Promise<{ seriesUri: string; wikidataQid: string | null; label?: string | null } | null> {
      const q = seriesName.trim();
      if (!q) return null;
      const url = `${INV_SEARCH_API}?types=series&lang=fr&limit=5&search=${encodeURIComponent(q)}`;
      const data = await http.fetchJson<InvSearchResponse>({
        source: 'inventaire',
        url,
        timeoutMs: 6500,
        minIntervalMs: 150,
        cacheKey: `inv:search:series:v2:${normalizeTextKey(q)}`,
        cacheTtlSec: 60 * 60 * 24 * 3
      });

      const normTarget = normalizeTextKey(q);
      const results = (data?.results ?? []).filter((r) => Boolean(r.uri));
      const printedAlbumHintRe = /\b(?:en\s+albums?|s[ée]ries?\s+d['’]albums?|in\s+books|printed\s+books?)\b/i;
      const spinoffOrHsRe = /\b(?:hors[\s-]s[ée]rie|d[ée]riv[ée]e?|spin[\s-]off|int[ée]grale)\b/i;
      const targetWantsSpinoff = spinoffOrHsRe.test(q);

      const editSimilarity = (a: string, b: string): number => {
        if (!a || !b) return 0;
        if (a === b) return 1;
        const m = a.length;
        const n = b.length;
        const prev = new Array<number>(n + 1);
        const curr = new Array<number>(n + 1);
        for (let j = 0; j <= n; j++) prev[j] = j;
        for (let i = 1; i <= m; i++) {
          curr[0] = i;
          const ca = a.charCodeAt(i - 1);
          for (let j = 1; j <= n; j++) {
            const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
            curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
          }
          for (let j = 0; j <= n; j++) prev[j] = curr[j];
        }
        return 1 - prev[n] / Math.max(m, n);
      };

      const isSafeFuzzySeriesMatch = (r: { label?: string; description?: string }): boolean => {
        const labelNorm = normalizeTextKey(r.label ?? '');
        if (normTarget.length < 5 || labelNorm.length < 5) return false;
        const combined = `${r.label ?? ''} ${r.description ?? ''}`;
        if (!targetWantsSpinoff && spinoffOrHsRe.test(combined)) return false;
        const fullSim = editSimilarity(normTarget, labelNorm);
        if (fullSim < 0.72) return false;
        const targetTokens = normTarget.split(' ').filter((t) => t.length >= 2);
        const labelTokens = labelNorm.split(' ').filter((t) => t.length >= 2);
        if (targetTokens.length === 0 || labelTokens.length === 0) return false;
        if (Math.abs(targetTokens.length - labelTokens.length) > 1) return false;
        return targetTokens.every((tt) => labelTokens.some((lt) => editSimilarity(tt, lt) >= 0.65));
      };

      const isAlbumSeriesForTarget = (r: { label?: string; description?: string }): boolean => {
        const labelNorm = normalizeTextKey(r.label ?? '');
        const combined = `${r.label ?? ''} ${r.description ?? ''}`;
        if (!targetWantsSpinoff && spinoffOrHsRe.test(combined)) return false;
        return (
          (labelNorm === normTarget || labelNorm.startsWith(`${normTarget} `)) &&
          printedAlbumHintRe.test(combined)
        );
      };

      const best =
        results.find((r) => isAlbumSeriesForTarget(r)) ??
        results.find(
          (r) =>
            normalizeTextKey(r.label ?? '') === normTarget &&
            (targetWantsSpinoff || !spinoffOrHsRe.test(`${r.label ?? ''} ${r.description ?? ''}`))
        ) ??
        results.find((r) => normalizeTextKey(r.label ?? '') === normTarget) ??
        results.find((r) => normalizeTextKey(r.label ?? '').includes(normTarget)) ??
        results.find((r) => isSafeFuzzySeriesMatch(r));

      if (!best?.uri) return null;
      return {
        seriesUri: best.uri,
        wikidataQid: extractWikidataQid(best.uri) ?? null,
        label: cleanSeriesName(best.label ?? '') || null
      };
    },

    async searchByText(query: string, limit = 12): Promise<SourceCandidateRecord[]> {
      const q = query.trim();
      if (!q) return [];
      const url = `${INV_SEARCH_API}?types=works&lang=fr&limit=${Math.min(20, limit)}&search=${encodeURIComponent(q)}`;
      const data = await http.fetchJson<InvSearchResponse>({
        source: 'inventaire',
        url,
        timeoutMs: 6500,
        minIntervalMs: 150,
        cacheKey: `inv:search:works:${normalizeTextKey(q)}:${limit}`,
        cacheTtlSec: 60 * 60 * 12
      });

      const workUris = (data?.results ?? [])
        .map((r) => r.uri)
        .filter((u): u is string => Boolean(u))
        .slice(0, limit);
      if (workUris.length === 0) return [];

      const targetWorkUris = workUris.slice(0, Math.min(limit, 5));
      const [{ entities }, editionsByWork] = await Promise.all([
        fetchEntitiesRaw(targetWorkUris),
        resolveEditionsForWorks(targetWorkUris, 4)
      ]);
      // Symétrie stricte avec lookupByIsbn : résoudre les noms de séries (P179) et d'auteurs/dessinateurs (P50/P58/P110)
      await hydrateWorkRelatives(entities, targetWorkUris);
      const out: SourceCandidateRecord[] = [];

      for (const workUri of targetWorkUris) {
        const work = entities[workUri];
        if (!work) continue;
        const resolvedEd = editionsByWork.get(workUri);
        const isbn13 = resolvedEd?.isbn13s[0] ?? null;
        if (!isbn13) continue;

        const title = cleanTitle(work.labels?.fr || resolvedEd?.frTitle || pickLabel(work.labels));
        if (!title) continue;

        const seriesUri = firstClaimString(work, 'wdt:P179');
        const seriesName = seriesUri ? cleanSeriesName(pickLabel(entities[seriesUri]?.labels)) : undefined;
        const creators = extractWorkCreators(entities, work);

        out.push({
          source: 'inventaire',
          isbn13,
          title,
          seriesName: seriesName || undefined,
          seriesLinkKind: seriesName ? 'graph_p179' : undefined,
          volumeNumber: normalizeSeriesNumber(firstClaimString(work, 'wdt:P1545')) || undefined,
          wikidataSeriesQid: extractWikidataQid(seriesUri),
          inventaireSeriesUri: seriesUri,
          authors: creators.authors,
          scriptwriters: creators.scriptwriters,
          illustrators: creators.illustrators,
          colorists: creators.colorists,
          publishYear:
            cleanPublishDate(firstClaimString(work, 'wdt:P577') || '') || resolvedEd?.publishYear || undefined,
          pageCount: resolvedEd?.pageCount ?? undefined,
          language: isbn13.startsWith('9782') || isbn13.startsWith('97910') ? 'fr' : undefined,
          rawSubjects: [],
          wikidataWorkQid: extractWikidataQid(workUri),
          inventaireWorkUri: workUri,
          coverUrl: resolvedEd?.coverUrl ?? resolveInvImageUrl(work)
        });
      }

      return out;
    },

    async fetchSeriesWorks(seriesUri: string): Promise<GraphSeriesWork[]> {
      if (!seriesUri) return [];
      const revUrl = `${INV_API}?action=reverse-claims&property=wdt:P179&value=${encodeURIComponent(seriesUri)}`;
      const rev = await http.fetchJson<InvReverseClaimsResponse>({
        source: 'inventaire',
        url: revUrl,
        timeoutMs: 8000,
        minIntervalMs: 150,
        cacheKey: `inv:series-works:${seriesUri}`,
        cacheTtlSec: 60 * 60 * 24 * 3
      });

      const workUris = (rev?.uris ?? []).slice(0, 120);
      if (workUris.length === 0) return [];

      const [{ entities }, editionsByWork] = await Promise.all([
        fetchEntitiesRaw(workUris),
        resolveEditionsForWorks(workUris, 10)
      ]);
      await hydrateWorkRelatives(entities, workUris);
      const works: GraphSeriesWork[] = [];

      for (const workUri of workUris) {
        const work = entities[workUri];
        if (!work) continue;
        const resolvedEd = editionsByWork.get(workUri);
        const wikidataQid = extractWikidataQid(workUri) ?? null;
        const volStr = normalizeSeriesNumber(firstClaimString(work, 'wdt:P1545'));
        const volNum = /^\d+$/.test(volStr) ? parseInt(volStr, 10) : null;
        const hasFrenchIsbn = (resolvedEd?.isbn13s ?? []).some(
          (isbn) => isbn.startsWith('9782') || isbn.startsWith('97910')
        );

        // Filtrer les fiches locales Inventaire (`inv:...`, sans Q-ID Wikidata) non numérotées et dépourvues
        // d'ISBN francophone ou d'édition vérifiable (évite "Asterix in French", "Asterix und der Kampf um's Kanzleramt")
        if (!wikidataQid && volNum === null && !hasFrenchIsbn) {
          continue;
        }

        const title = cleanTitle(work.labels?.fr || resolvedEd?.frTitle || pickLabel(work.labels));
        if (!title) continue;

        const creators = extractWorkCreators(entities, work);
        const authorNames = creators.authors;

        const rawWorkCover = resolveInvImageUrl(work) ?? null;
        const safeWorkCover =
          rawWorkCover && !/\.svg(?:[?#]|$)/i.test(rawWorkCover) && !/wikimedia\.org/i.test(rawWorkCover)
            ? rawWorkCover
            : null;

        works.push({
          title,
          volumeNumber: volNum,
          volumeLabel: volStr || null,
          sortOrder: volNum,
          wikidataQid,
          inventaireUri: workUri,
          authors: authorNames,
          scriptwriters: creators.scriptwriters,
          illustrators: creators.illustrators,
          colorists: creators.colorists,
          isbn13s: resolvedEd?.isbn13s ?? [],
          editionRecords: resolvedEd?.editionRecords ?? [],
          publishYear: cleanPublishDate(firstClaimString(work, 'wdt:P577') || '') || resolvedEd?.publishYear || null,
          pageCount: resolvedEd?.pageCount ?? null,
          coverUrl: resolvedEd?.coverUrl ?? safeWorkCover,
          source: 'inventaire'
        });
      }

      return works;
    },

    async fetchWorkEditions(workUri: string): Promise<{ isbn13s: string[]; coverUrls: string[] }> {
      if (!workUri) return { isbn13s: [], coverUrls: [] };
      const map = await resolveEditionsForWorks([workUri], 15);
      const entry = map.get(workUri);
      return {
        isbn13s: entry?.isbn13s ?? [],
        coverUrls: entry?.coverUrls ?? []
      };
    }
  };
}

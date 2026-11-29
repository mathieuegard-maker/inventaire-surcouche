// src/server/connectors/wikidata.connector.ts
// Connecteur Wikidata : wbgetentities (P179/P1545/P50/P18) + SPARQL d'expansion de série par le graphe.

import {
  cleanPublishDate,
  cleanSeriesName,
  cleanTitle,
  extractAuthorLastNameForQuery,
  isLatinScriptLabel,
  normalizeSeriesNumber,
  normalizeTextKey
} from '../../shared/bibliographic/text-normalize.util';
import type { HttpClient } from './http-client';
import type { GraphSeriesWork, SourceCandidateRecord, WikidataConnector } from './types';

const WD_API = 'https://www.wikidata.org/w/api.php';
const WD_SPARQL = 'https://query.wikidata.org/sparql';

interface WdEntity {
  id: string;
  labels?: Record<string, { value: string }>;
  descriptions?: Record<string, { value: string }>;
  sitelinks?: {
    frwiki?: { title?: string };
  };
  claims?: Record<
    string,
    Array<{
      mainsnak?: {
        datavalue?: {
          value?: string | { id?: string; time?: string };
        };
      };
      qualifiers?: Record<
        string,
        Array<{
          datavalue?: { value?: string };
        }>
      >;
    }>
  >;
}

interface WdEntitiesResponse {
  entities?: Record<string, WdEntity>;
}

interface SparqlResponse {
  results?: {
    bindings?: Array<Record<string, { value: string }>>;
  };
}

interface WdSearchResponse {
  search?: Array<{
    id?: string;
    label?: string;
    description?: string;
  }>;
}

const NON_BOOK_GRAPH_TITLE_RE =
  /\b(?:audiobook|audio\s*book|livre\s+audio|soundtrack|bande\s+originale|video\s+game|jeu\s+vid[ée]o|tv\s+series|television\s+series|film\s+series|podcast|box\s*set)\b/i;

function stripWikipediaDisambiguator(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  const stripped = trimmed.replace(/\s+\([^)]+\)$/, '').trim();
  return stripped.length >= 2 ? stripped : trimmed;
}

function getWdLabel(entity: WdEntity | undefined): string {
  if (!entity) return '';
  const frLabelRaw = entity.labels?.fr?.value?.trim() || '';
  const frLabel = isLatinScriptLabel(frLabelRaw) ? frLabelRaw : '';
  const frWikiRaw = entity.sitelinks?.frwiki?.title?.trim() || '';
  const frWikiCandidate = frWikiRaw ? stripWikipediaDisambiguator(frWikiRaw) : '';
  const frWiki = isLatinScriptLabel(frWikiCandidate) ? frWikiCandidate : '';

  if (frWiki) {
    if (!frLabel) return frWiki;
    const copiedFromForeign = ['en', 'it', 'de', 'es'].some(
      (lang) => entity.labels?.[lang]?.value?.trim() === frLabel
    );
    if (copiedFromForeign && normalizeTextKey(frWiki) !== normalizeTextKey(frLabel)) {
      return frWiki;
    }
  }

  if (frLabel) return frLabel;
  if (!entity.labels) return frWiki;
  for (const lang of ['en', 'it', 'de', 'es', 'pt', 'nl']) {
    const val = entity.labels[lang]?.value?.trim();
    if (val && isLatinScriptLabel(val)) return val;
  }
  for (const entry of Object.values(entity.labels)) {
    const val = entry?.value?.trim();
    if (val && isLatinScriptLabel(val)) return val;
  }
  return '';
}

function getWdClaimQids(entity: WdEntity | undefined, prop: string): string[] {
  const list = entity?.claims?.[prop] ?? [];
  const out: string[] = [];
  for (const stmt of list) {
    const val = stmt.mainsnak?.datavalue?.value;
    if (val && typeof val === 'object' && val.id) {
      out.push(val.id);
    }
  }
  return out;
}

function commonsFilenameToUrl(filename?: string): string | undefined {
  if (!filename) return undefined;
  const clean = filename.replace(/^Special:FilePath\//i, '').trim();
  if (!clean || /\.svg$/i.test(clean)) return undefined;
  return `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(clean)}?width=400`;
}

export function createWikidataConnector(http: HttpClient): WikidataConnector {
  async function getEntities(qids: string[]): Promise<Record<string, WdEntity>> {
    const clean = Array.from(new Set(qids.filter((q) => /^Q\d+$/i.test(q)).map((q) => q.toUpperCase())));
    if (clean.length === 0) return {};

    const url = `${WD_API}?action=wbgetentities&ids=${encodeURIComponent(clean.join('|'))}&languages=fr|en|it|de|es&props=labels|descriptions|claims|sitelinks&sitefilter=frwiki&format=json`;
    const data = await http.fetchJson<WdEntitiesResponse>({
      source: 'wikidata',
      url,
      timeoutMs: 8000,
      minIntervalMs: 250,
      cacheKey: `wd:entities:v2:${clean.sort().join('|')}`,
      cacheTtlSec: 60 * 60 * 24 * 7
    });
    return data?.entities ?? {};
  }

  function buildWorkCandidate(
    qid: string,
    work: WdEntity,
    related: Record<string, WdEntity>,
    fallbackIsbn13: string
  ): SourceCandidateRecord | null {
    const title = cleanTitle(getWdLabel(work));
    if (!title) return null;

    const seriesQids = getWdClaimQids(work, 'P179');
    const authorQids = getWdClaimQids(work, 'P50');
    const scriptwriterQids = getWdClaimQids(work, 'P58');
    const illustratorQids = getWdClaimQids(work, 'P110');
    const coloristQids = getWdClaimQids(work, 'P6338');
    const seriesQid = seriesQids[0];
    const seriesName = seriesQid ? cleanSeriesName(getWdLabel(related[seriesQid])) : undefined;
    const dedupLabels = (qids: string[]): string[] =>
      Array.from(new Set(qids.map((id) => getWdLabel(related[id])).filter(Boolean)));
    const scriptwriters = dedupLabels(scriptwriterQids);
    const illustrators = dedupLabels(illustratorQids);
    const colorists = dedupLabels(coloristQids);
    const rawAuthors = dedupLabels(authorQids);
    const authors = rawAuthors.length > 0 ? rawAuthors : Array.from(new Set([...scriptwriters, ...illustrators]));

    // Numéro de tome dans le qualificateur P1545 sur P179 ou directement P1545
    const p179Stmt = work.claims?.P179?.[0];
    const qualOrdinal = p179Stmt?.qualifiers?.P1545?.[0]?.datavalue?.value;
    const directOrdinal = work.claims?.P1545?.[0]?.mainsnak?.datavalue?.value;
    const volumeNumber = normalizeSeriesNumber(
      qualOrdinal ?? (typeof directOrdinal === 'string' ? directOrdinal : '')
    );

    const pubTime = work.claims?.P577?.[0]?.mainsnak?.datavalue?.value;
    const publishYear =
      pubTime && typeof pubTime === 'object' && pubTime.time ? cleanPublishDate(pubTime.time) : undefined;

    const imgVal = work.claims?.P18?.[0]?.mainsnak?.datavalue?.value;
    const coverUrl = typeof imgVal === 'string' ? commonsFilenameToUrl(imgVal) : undefined;

    // Signaux structurels Wikidata (langue/pays d'origine P407/P495 + nature P31/P136 sur l'œuvre ou sa série)
    const seriesEntity = seriesQid ? related[seriesQid] : undefined;
    const langAndOriginQids = new Set([
      ...getWdClaimQids(work, 'P407'),
      ...getWdClaimQids(work, 'P495'),
      ...getWdClaimQids(seriesEntity, 'P407'),
      ...getWdClaimQids(seriesEntity, 'P495')
    ]);
    let originalLanguage: string | undefined;
    if (langAndOriginQids.has('Q5287') || langAndOriginQids.has('Q17')) originalLanguage = 'jpn';
    else if (langAndOriginQids.has('Q9176') || langAndOriginQids.has('Q884')) originalLanguage = 'kor';
    else if (langAndOriginQids.has('Q1860') || langAndOriginQids.has('Q30') || langAndOriginQids.has('Q145')) originalLanguage = 'eng';
    else if (langAndOriginQids.has('Q150') || langAndOriginQids.has('Q142') || langAndOriginQids.has('Q31')) originalLanguage = 'fre';

    const typeAndGenreQids = new Set([
      ...getWdClaimQids(work, 'P31'),
      ...getWdClaimQids(work, 'P136'),
      ...getWdClaimQids(seriesEntity, 'P31'),
      ...getWdClaimQids(seriesEntity, 'P136')
    ]);
    const rawSubjects: string[] = [];
    if (
      typeAndGenreQids.has('Q8274') ||
      typeAndGenreQids.has('Q21198342') ||
      typeAndGenreQids.has('Q562214') ||
      typeAndGenreQids.has('Q754669')
    ) {
      rawSubjects.push('Manga');
    } else if (typeAndGenreQids.has('Q1760610') || typeAndGenreQids.has('Q1114461')) {
      rawSubjects.push('Comics');
    } else if (typeAndGenreQids.has('Q2831984') || typeAndGenreQids.has('Q725377')) {
      rawSubjects.push('Bandes dessinées');
    } else if (typeAndGenreQids.has('Q8261')) {
      rawSubjects.push('Roman');
    }

    return {
      source: 'wikidata',
      isbn13: fallbackIsbn13,
      title,
      seriesName: seriesName || undefined,
      seriesLinkKind: seriesName ? 'graph_p179' : undefined,
      volumeNumber: volumeNumber || undefined,
      wikidataSeriesQid: seriesQid,
      wikidataWorkQid: qid,
      authors,
      scriptwriters,
      illustrators,
      colorists,
      publishYear: publishYear || undefined,
      description: work.descriptions?.fr?.value || work.descriptions?.en?.value,
      originalLanguage,
      rawSubjects,
      coverUrl
    };
  }

  return {
    async lookupWorkByQid(workQid: string, fallbackIsbn13 = ''): Promise<SourceCandidateRecord | null> {
      const qid = workQid.toUpperCase();
      if (!/^Q\d+$/.test(qid)) return null;

      const entities = await getEntities([qid]);
      const work = entities[qid];
      if (!work) return null;

      const seriesQids = getWdClaimQids(work, 'P179');
      const relatedIds = Array.from(
        new Set([
          ...seriesQids.slice(0, 1),
          ...getWdClaimQids(work, 'P50').slice(0, 5),
          ...getWdClaimQids(work, 'P58').slice(0, 5),
          ...getWdClaimQids(work, 'P110').slice(0, 5),
          ...getWdClaimQids(work, 'P6338').slice(0, 5)
        ])
      );
      const related = relatedIds.length > 0 ? await getEntities(relatedIds) : {};

      return buildWorkCandidate(qid, work, related, fallbackIsbn13);
    },

    /**
     * Recherche une Œuvre canonique sur Wikidata par (Titre + Auteur) avec triple verrou strict :
     *   1. Titre normalisé exactement égal au label FR ou EN de l'entité Wikidata ;
     *   2. L'entité appartient à une série (P179 présent -> exclut les homonymes isolés et les séries elles-mêmes) ;
     *   3. Le nom de famille normalisé de l'auteur correspond en mot entier à un créateur (P50 / P58 / P110).
     */
    async lookupWorkByTitleAndAuthor(
      title: string,
      author: string,
      fallbackIsbn13 = ''
    ): Promise<SourceCandidateRecord | null> {
      const cleanT = cleanTitle(title);
      const normTargetTitle = normalizeTextKey(cleanT);
      const authorLast = extractAuthorLastNameForQuery(author);
      const normAuthorLast = normalizeTextKey(authorLast);

      if (normTargetTitle.length < 4 || normAuthorLast.length < 2) return null;

      const searchUrl = `${WD_API}?action=wbsearchentities&search=${encodeURIComponent(cleanT)}&language=fr&limit=6&format=json`;
      const data = await http.fetchJson<WdSearchResponse>({
        source: 'wikidata',
        url: searchUrl,
        timeoutMs: 7000,
        minIntervalMs: 250,
        cacheKey: `wd:search:work:${normTargetTitle}`,
        cacheTtlSec: 60 * 60 * 24 * 7
      });

      const rawCandidates = (data?.search ?? []).filter((c): c is { id: string; label?: string } =>
        Boolean(c.id && /^Q\d+$/i.test(c.id))
      );
      if (rawCandidates.length === 0) return null;

      // Prioriser les candidats dont le libellé de recherche correspond exactement au titre normalisé
      const exactFirst = [
        ...rawCandidates.filter((c) => normalizeTextKey(cleanTitle(c.label ?? '')) === normTargetTitle),
        ...rawCandidates.filter((c) => normalizeTextKey(cleanTitle(c.label ?? '')) !== normTargetTitle)
      ].slice(0, 5);

      const candidateQids = exactFirst.map((c) => c.id.toUpperCase());
      const entities = await getEntities(candidateQids);

      // Filtrer d'abord sur Verrou 1 (titre exact FR/EN) + Verrou 2 (présence de P179)
      const eligible: Array<{ qid: string; work: WdEntity; seriesQids: string[]; creatorQids: string[] }> = [];
      const relatedIdsToFetch = new Set<string>();

      for (const qid of candidateQids) {
        const work = entities[qid];
        if (!work) continue;

        const frNorm = normalizeTextKey(cleanTitle(work.labels?.fr?.value ?? ''));
        const enNorm = normalizeTextKey(cleanTitle(work.labels?.en?.value ?? ''));
        if (frNorm !== normTargetTitle && enNorm !== normTargetTitle) continue;

        const seriesQids = getWdClaimQids(work, 'P179');
        if (seriesQids.length === 0) continue;

        const creatorQids = Array.from(
          new Set([
            ...getWdClaimQids(work, 'P50'),
            ...getWdClaimQids(work, 'P58'),
            ...getWdClaimQids(work, 'P110')
          ])
        ).slice(0, 8);
        if (creatorQids.length === 0) continue;

        eligible.push({ qid, work, seriesQids, creatorQids });
        relatedIdsToFetch.add(seriesQids[0]);
        for (const cid of creatorQids) relatedIdsToFetch.add(cid);
        for (const colId of getWdClaimQids(work, 'P6338').slice(0, 4)) relatedIdsToFetch.add(colId);
      }

      if (eligible.length === 0) return null;

      const related = await getEntities(Array.from(relatedIdsToFetch));

      // Verrou 3 : au moins un créateur (P50 / P58 / P110) porte exactement le nom de famille de l'auteur
      for (const item of eligible) {
        const authorMatches = item.creatorQids.some((cid) => {
          const creatorEntity = related[cid];
          const frLabel = normalizeTextKey(creatorEntity?.labels?.fr?.value ?? '');
          const enLabel = normalizeTextKey(creatorEntity?.labels?.en?.value ?? '');
          return [frLabel, enLabel].some((lbl) => {
            if (!lbl) return false;
            return lbl === normAuthorLast || lbl.split(' ').includes(normAuthorLast);
          });
        });

        if (!authorMatches) continue;

        const candidate = buildWorkCandidate(item.qid, item.work, related, fallbackIsbn13);
        if (candidate?.seriesName) return candidate;
      }

      return null;
    },

    async fetchSeriesWorksByQid(seriesQid: string): Promise<GraphSeriesWork[]> {
      const qid = seriesQid.toUpperCase();
      if (!/^Q\d+$/.test(qid)) return [];

      const sparql = `
        SELECT ?work ?workLabel ?ordinal (SAMPLE(?frLbl) AS ?frLabel) (GROUP_CONCAT(DISTINCT ?altLbl; separator="|") AS ?foreignLabels) (SAMPLE(?frWikiTitle) AS ?frWiki) (SAMPLE(?pubDate) AS ?date) (GROUP_CONCAT(DISTINCT ?authorLabel; separator="|") AS ?authors) (SAMPLE(?img) AS ?image)
        WHERE {
          ?work p:P179 ?stmt .
          ?stmt ps:P179 wd:${qid} .
          FILTER NOT EXISTS { ?work wdt:P31 wd:Q14406742 . }
          FILTER NOT EXISTS { ?work wdt:P31 wd:Q277759 . }
          FILTER NOT EXISTS { ?work wdt:P31 wd:Q106833 . }
          FILTER NOT EXISTS { ?work wdt:P31 wd:Q11424 . }
          FILTER NOT EXISTS { ?work wdt:P31 wd:Q5398426 . }
          FILTER NOT EXISTS { ?work wdt:P31 wd:Q7889 . }
          OPTIONAL { ?stmt pq:P1545 ?ordinal . }
          OPTIONAL { ?work rdfs:label ?frLbl . FILTER(LANG(?frLbl) = "fr") }
          OPTIONAL { ?work rdfs:label ?altLbl . FILTER(LANG(?altLbl) IN ("en", "it", "de", "es")) }
          OPTIONAL {
            ?frArticle schema:about ?work ;
                       schema:isPartOf <https://fr.wikipedia.org/> ;
                       schema:name ?frWikiTitle .
          }
          OPTIONAL { ?work wdt:P577 ?pubDate . }
          OPTIONAL {
            ?work wdt:P50 ?author .
            ?author rdfs:label ?authorLabel .
            FILTER(LANG(?authorLabel) IN ("fr", "en"))
          }
          OPTIONAL { ?work wdt:P18 ?img . }
          SERVICE wikibase:label { bd:serviceParam wikibase:language "fr,en". }
        }
        GROUP BY ?work ?workLabel ?ordinal
        LIMIT 250
      `.trim();

      const url = `${WD_SPARQL}?format=json&query=${encodeURIComponent(sparql)}`;
      const data = await http.fetchJson<SparqlResponse>({
        source: 'wikidata',
        url,
        timeoutMs: 10000,
        minIntervalMs: 400,
        headers: { Accept: 'application/sparql-results+json' },
        cacheKey: `wd:sparql:series:v5:${qid}`,
        cacheTtlSec: 60 * 60 * 24 * 3
      });

      const bindings = data?.results?.bindings ?? [];
      const works: GraphSeriesWork[] = [];
      const seenQids = new Set<string>();

      for (const row of bindings) {
        const workUri = row.work?.value ?? '';
        const workQidMatch = workUri.match(/(Q\d+)$/i);
        const workQid = workQidMatch ? workQidMatch[1].toUpperCase() : null;
        if (workQid && seenQids.has(workQid)) continue;
        if (workQid) seenQids.add(workQid);

        const rawLabel = row.workLabel?.value ?? '';
        const frLabel = row.frLabel?.value?.trim() ?? '';
        const foreignList = (row.foreignLabels?.value ?? '')
          .split('|')
          .map((s) => s.trim())
          .filter(Boolean);
        const hasForeignCopy = Boolean(frLabel && foreignList.includes(frLabel));
        const frWikiRaw = row.frWiki?.value?.trim() ?? '';
        const frWiki = frWikiRaw ? stripWikipediaDisambiguator(frWikiRaw) : '';
        const preferredLabel =
          frWiki && (!frLabel || (hasForeignCopy && normalizeTextKey(frWiki) !== normalizeTextKey(frLabel)))
            ? frWiki
            : rawLabel;

        const title = cleanTitle(preferredLabel);
        if (!title || /^Q\d+$/i.test(title) || !isLatinScriptLabel(title) || NON_BOOK_GRAPH_TITLE_RE.test(title)) {
          continue;
        }

        const volStr = normalizeSeriesNumber(row.ordinal?.value);
        const volNum = /^\d+$/.test(volStr) ? parseInt(volStr, 10) : null;
        const authors = (row.authors?.value ?? '')
          .split('|')
          .map((a) => a.trim())
          .filter(Boolean);
        const publishYear = cleanPublishDate(row.date?.value ?? '') || null;
        const rawImg = row.image?.value ?? '';
        const coverUrl = rawImg && !/\.svg(?:[?#]|$)/i.test(rawImg) ? `${rawImg}?width=400` : null;

        works.push({
          title,
          volumeNumber: volNum,
          volumeLabel: volStr || null,
          sortOrder: volNum,
          wikidataQid: workQid,
          inventaireUri: workQid ? `wd:${workQid}` : null,
          authors: Array.from(new Set(authors)),
          isbn13s: [],
          publishYear,
          coverUrl,
          source: 'wikidata'
        });
      }

      return works;
    },

    async searchSeriesQids(
      seriesName: string,
      mediaFamily: 'graphic' | 'prose' | 'neutral' = 'neutral',
      author?: string
    ): Promise<string[]> {
      const q = seriesName.trim();
      if (!q) return [];

      const fetchCandidates = async (queryText: string) => {
        const url = `${WD_API}?action=wbsearchentities&search=${encodeURIComponent(queryText)}&language=fr&uselang=fr&limit=8&format=json`;
        const data = await http.fetchJson<WdSearchResponse>({
          source: 'wikidata',
          url,
          timeoutMs: 7000,
          minIntervalMs: 250,
          cacheKey: `wd:search:series:fr:v2:${queryText.toLowerCase()}`,
          cacheTtlSec: 60 * 60 * 24 * 7
        });
        return (data?.search ?? []).filter((c) => c.id && /^Q\d+$/i.test(c.id));
      };

      const nonBookNoiseRe =
        /\b(franchise\s+m[ée]dia(?:tique)?|media\s+franchise|jeu\s+vid[ée]o|video\s*game|arcade\s+game|film|movie|t[ée]l[ée]vis|television|s[ée]rie\s+d['’]animation|animated|personnage|character|bande\s+originale|soundtrack|parc\s+d['’]attractions|theme\s+park|audiobook|livre\s+audio|podcast)\b/i;
      const graphicSeriesRe =
        /\b(s[ée]ries?\s+(?:[a-zà-ÿ'’-]+\s+)*de\s+bandes?\s+dessin[ée]es?|s[ée]ries?\s+d['’]albums?\s+de\s+bandes?\s+dessin[ée]es?|bandes?\s+dessin[ée]es?|comic\s*books?\s+series|series\s+of\s+.*comic\s*books?|comic\s*books?|comics?|mangas?|romans?\s+graphiques?)\b/i;
      const proseSeriesRe =
        /\b(s[ée]ries?\s+litt[ée]raires?|s[ée]ries?\s+de\s+romans?|cycles?\s+litt[ée]raires?|cycles?\s+de\s+science[- ]fiction|book\s+series|novel\s+series)\b/i;
      const genericBookHintRe = /\b(s[ée]ries?|cycles?|romans?|litt[ée]rature|albums?)\b/i;
      const singleWorkOnlyRe =
        /\b(?:album\s+de\s+bande\s+dessin[ée]e|histoire\s+de\s+la\s+s[ée]rie|tome\s+de\s+la\s+s[ée]rie)\b/i;
      const seriesWordRe = /\b(?:s[ée]ries?|cycles?|series)\b/i;
      const printedAlbumSeriesRe = /\b(?:en\s+albums?|s[ée]ries?\s+d['’]albums?|in\s+books|printed\s+books?)\b/i;
      const spinoffOrHsRe = /\b(?:hors[\s-]s[ée]rie|d[ée]riv[ée]e?|spin[\s-]off|int[ée]grale)\b/i;
      const targetWantsSpinoff = spinoffOrHsRe.test(q);
      const authorLastName = extractAuthorLastNameForQuery(author);
      const normAuthorLast = authorLastName ? normalizeTextKey(authorLastName) : '';

      const scoreCandidate = (label: string, desc: string): number => {
        if (nonBookNoiseRe.test(desc) || nonBookNoiseRe.test(label)) return -50;
        const combined = `${label} ${desc}`;
        if (!targetWantsSpinoff && spinoffOrHsRe.test(combined)) return -10;
        // Rejette un album ou une histoire isolée ("album de bande dessinée", "Histoire de la série ...") quand il ne s'agit pas d'une série
        if (singleWorkOnlyRe.test(desc) && !seriesWordRe.test(desc)) return -15;

        const isGraphic = graphicSeriesRe.test(desc);
        const isProse = proseSeriesRe.test(desc);
        if (mediaFamily === 'prose' && isGraphic) return -30;
        if (mediaFamily === 'graphic' && isProse && !isGraphic) return -20;

        let score = 0;
        if (isGraphic) score = 30;
        else if (isProse) score = 25;
        else if (genericBookHintRe.test(desc)) score = 10;

        // Bonus explicite pour les éditions "en albums" / "printed books" face aux séries de prépublications magazines
        if (score >= 10 && printedAlbumSeriesRe.test(combined)) {
          score += 15;
        }
        // Bonus si l'auteur mentionné par l'utilisateur apparaît dans le libellé ou la description Wikidata
        if (score >= 10 && normAuthorLast && normalizeTextKey(combined).includes(normAuthorLast)) {
          score += 20;
        }
        return score;
      };

      const rankCandidates = (list: NonNullable<WdSearchResponse['search']>) =>
        list
          .map((c, idx) => ({
            qid: c.id!.toUpperCase(),
            score: scoreCandidate(c.label ?? '', c.description ?? ''),
            idx
          }))
          .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx));

      // Passe 1 (strictement inchangée pour 0 régression sur les séries déjà trouvées)
      let candidates = await fetchCandidates(q);
      if (candidates.length === 0 && q.includes('&')) {
        const altQuery = q.replace(/\s*&\s*/g, ' et ').replace(/\s+/g, ' ').trim();
        if (altQuery && altQuery.toLowerCase() !== q.toLowerCase()) {
          candidates = await fetchCandidates(altQuery);
        }
      }

      let ranked = rankCandidates(candidates);
      const bestPass1Score = ranked[0]?.score ?? -100;

      // Passe 2 (repli strictement conditionnel : déclenchée UNIQUEMENT si Passe 1 n'a trouvé AUCUN candidat livre/série `score < 10`,
      // ex. mots communs "Fondation" renvoyant uniquement des personnes morales)
      if (bestPass1Score < 10) {
        const fallbackQueries: string[] = [];
        if (authorLastName) {
          fallbackQueries.push(`${q} ${authorLastName}`);
        }
        if (mediaFamily !== 'graphic' && !/^cycle\s+d/i.test(q)) {
          fallbackQueries.push(`Cycle de ${q}`);
        }
        if (!/\bs[ée]rie\b/i.test(q)) {
          fallbackQueries.push(`${q} série`);
        }

        const mergedByQid = new Map<string, NonNullable<WdSearchResponse['search']>[number]>();
        for (const c of candidates) {
          if (c.id) mergedByQid.set(c.id.toUpperCase(), c);
        }

        for (const fq of fallbackQueries) {
          const extra = await fetchCandidates(fq);
          for (const c of extra) {
            if (c.id && !mergedByQid.has(c.id.toUpperCase())) {
              mergedByQid.set(c.id.toUpperCase(), c);
            }
          }
          const testRanked = rankCandidates(Array.from(mergedByQid.values()));
          if ((testRanked[0]?.score ?? -100) >= 25) {
            ranked = testRanked;
            break;
          }
          ranked = testRanked;
        }
      }

      if (ranked.length === 0) return [];

      // Exclure le bruit évident (jeux vidéo, films, personnages, franchises média) s'il existe au moins un candidat pertinent
      const positive = ranked.filter((r) => r.score >= 10);
      const nonNegative = ranked.filter((r) => r.score >= 0);
      const selected = positive.length > 0 ? positive : nonNegative.length > 0 ? nonNegative : ranked;

      const seen = new Set<string>();
      const out: string[] = [];
      for (const item of selected) {
        if (seen.has(item.qid)) continue;
        seen.add(item.qid);
        out.push(item.qid);
        if (out.length >= 4) break;
      }
      return out;
    },

    async searchSeriesQid(seriesName: string): Promise<string | null> {
      const qids = await this.searchSeriesQids!(seriesName, 'neutral');
      return qids[0] ?? null;
    }
  };
}

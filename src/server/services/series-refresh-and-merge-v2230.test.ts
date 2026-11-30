// src/server/services/series-refresh-and-merge-v2230.test.ts
// Tests de non-régression v2.23.0 :
// 1. Pagination BnF SRU complète (`startRecord=1, 51, 101`) + contournement transparent du cache (`runWithCacheBypass`).
// 2. Garde-fou anti-romans rétroconvertis sans Dewey/RAMEAU, anti-spin-offs/artbooks (pureté d'ensemble) et filtrage d'outliers (`filterIsolatedOutlierWorks`).
// 3. Anti-scission sur libellés de collection génériques d'un même éditeur + re-déclenchement `addedNewDiscoverySignal`.
// 4. Fusion de séries Couche 3 sans aucune perte de tomes non possédés (avec déduplication riche et isolement strict entre foyers).
// 5. Refonte « Actualiser la série » (`expandSeriesNow`) : vrai re-seed Phase 2 + Phase 3 avec bypass cache et livres Couche 3.
// 6. Préservation Couche 3 du vrai titre de fichier lors d'un import sur notice BnF générique numérique ("02" -> "La jeunesse de Rahan").

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import { loadServerConfig } from '../config';
import { createBnfConnector } from '../connectors/bnf.connector';
import { HttpClient } from '../connectors/http-client';
import { runWithCacheBypass } from '../connectors/request-priority';
import type { BibliographicConnectors, GraphSeriesWork } from '../connectors/types';
import { applySqlMigrations } from '../db/migrator';
import { SqliteDatabaseAdapter } from '../db/sqlite.adapter';
import { CatalogRepository } from '../repositories/catalog.repo';
import { JobRepository } from '../repositories/job.repo';
import { LibraryRepository } from '../repositories/library.repo';
import { LoanRepository } from '../repositories/loan.repo';
import { LogRepository } from '../repositories/log.repo';
import { ReadingRepository } from '../repositories/reading.repo';
import { CoverService } from './cover.service';
import { CollectionGuardService } from './acquisition/collection-guard.service';
import { ComparisonTableService } from './acquisition/comparison-table.service';
import { IngestionService } from './acquisition/ingestion.service';
import {
  compareSameVolumeContent,
  filterIsolatedOutlierWorks,
  SeriesGraphService
} from './acquisition/series-graph.service';
import { SeriesManagementService } from './series-management.service';

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations');

function createNullConnectors(overrides?: Partial<BibliographicConnectors>): BibliographicConnectors {
  return {
    bnf: {
      lookupByIsbn: async () => null,
      searchByEnsembleId: async () => [],
      searchBySeriesName: async () => ({ works: [], discoveredEnsembleIds: [] }),
      searchSeriesVolume: async () => [],
      searchSeriesIntegrals: async () => [],
      sampleByCollectionName: async () => [],
      searchByTitleAndAuthor: async () => [],
      searchAnywhere: async () => []
    },
    sudoc: { lookupByIsbn: async () => null },
    inventaire: {
      lookupByIsbn: async () => null,
      fetchSeriesWorks: async () => [],
      searchByText: async () => []
    },
    wikidata: {
      lookupWorkByQid: async () => null,
      fetchSeriesWorksByQid: async () => [],
      searchSeriesQid: async () => null,
      searchSeriesQids: async () => []
    },
    googleBooks: {
      lookupByIsbn: async () => null,
      searchByTitleAndAuthor: async () => [],
      searchByText: async () => []
    },
    openLibrary: {
      lookupByIsbn: async () => null,
      searchByText: async () => []
    },
    ...overrides
  };
}

function buildSruMarcXml(totalRecords: number, startIdx: number, count: number, ensembleId: string): string {
  const recs: string[] = [];
  for (let i = 0; i < count; i++) {
    const vol = startIdx + i;
    const isbn = `97827234${String(1000 + vol).padStart(4, '0')}0`;
    recs.push(`
      <srw:record>
        <srw:recordData>
          <mxc:record xmlns:mxc="info:lc/xmlns/marcxchange-v2">
            <mxc:controlfield tag="008">200101s 2020    frfre                 </mxc:controlfield>
            <mxc:datafield tag="038"><mxc:subfield code="a">${isbn}</mxc:subfield></mxc:datafield>
            <mxc:datafield tag="100"><mxc:subfield code="a">Oda</mxc:subfield><mxc:subfield code="m">Eiichiro</mxc:subfield></mxc:datafield>
            <mxc:datafield tag="245">
              <mxc:subfield code="a">One piece</mxc:subfield>
              <mxc:subfield code="h">${vol}</mxc:subfield>
              <mxc:subfield code="i">Aventure tome ${vol}</mxc:subfield>
            </mxc:datafield>
            <mxc:datafield tag="260"><mxc:subfield code="c">Glénat</mxc:subfield><mxc:subfield code="d">2020</mxc:subfield></mxc:datafield>
            <mxc:datafield tag="280"><mxc:subfield code="a">192 p.</mxc:subfield></mxc:datafield>
            <mxc:datafield tag="460">
              <mxc:subfield code="3">${ensembleId}</mxc:subfield>
              <mxc:subfield code="t">One piece</mxc:subfield>
              <mxc:subfield code="v">${vol}</mxc:subfield>
            </mxc:datafield>
            <mxc:datafield tag="676"><mxc:subfield code="a">741.595 2</mxc:subfield></mxc:datafield>
          </mxc:record>
        </srw:recordData>
      </srw:record>
    `);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
    <srw:searchRetrieveResponse xmlns:srw="http://www.loc.gov/zing/srw/">
      <srw:numberOfRecords>${totalRecords}</srw:numberOfRecords>
      <srw:records>${recs.join('')}</srw:records>
    </srw:searchRetrieveResponse>`;
}

function setupDb() {
  const db = new SqliteDatabaseAdapter(':memory:');
  applySqlMigrations(db, MIGRATIONS_DIR);
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO users (id, username, email, password_hash, is_admin, gdpr_accepted_at, created_at, updated_at)
     VALUES ('usr_1', 'User1', 'u1@test.fr', 'hash', 0, ?, ?, ?),
            ('usr_2', 'User2', 'u2@test.fr', 'hash', 0, ?, ?, ?)`,
    [now, now, now, now, now, now]
  );
  db.run(
    `INSERT INTO libraries (id, name, owner_user_id, family_invite_code, friend_share_token, created_at, updated_at)
     VALUES ('lib_1', 'Foyer 1', 'usr_1', 'INV1', 'SHR1', ?, ?),
            ('lib_2', 'Foyer 2', 'usr_2', 'INV2', 'SHR2', ?, ?)`,
    [now, now, now, now]
  );
  return {
    db,
    now,
    catalogRepo: new CatalogRepository(db),
    libraryRepo: new LibraryRepository(db),
    loanRepo: new LoanRepository(db),
    readingRepo: new ReadingRepository(db),
    jobRepo: new JobRepository(db),
    logRepo: new LogRepository(db)
  };
}

describe('v2.23.0 — Pagination BnF, anti-romans/outliers, fusion sans perte & Actualiser la série', () => {
  it('pagine automatiquement searchByEnsembleId au-delà de 80 notices et contourne le cache SQLite sous runWithCacheBypass', async () => {
    const { db, jobRepo } = setupDb();
    try {
      const requestedStarts: number[] = [];
      let networkCallCount = 0;

      const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        networkCallCount++;
        if (url.includes('catalogue.bnf.fr')) {
          const startMatch = url.match(/startRecord=(\d+)/);
          const maxMatch = url.match(/maximumRecords=(\d+)/);
          const start = startMatch ? parseInt(startMatch[1], 10) : 1;
          const max = maxMatch ? parseInt(maxMatch[1], 10) : 50;
          requestedStarts.push(start);
          const remaining = Math.max(0, 110 - start + 1);
          const count = Math.min(max, remaining);
          return new Response(buildSruMarcXml(110, start, count, '38888890'), { status: 200 });
        }
        return new Response(`fresh-response-${networkCallCount}`, { status: 200 });
      });

      const http = new HttpClient({ jobRepo, fetchImpl: mockFetch as typeof fetch });
      const bnf = createBnfConnector(http);

      // 1. Pagination BnF SRU : 110 notices -> 3 pages (1, 51, 101)
      const works = await bnf.searchByEnsembleId('38888890', 250);
      expect(requestedStarts).toEqual([1, 51, 101]);
      expect(works).toHaveLength(110);
      expect(works[0].seriesName).toBe('One piece');
      expect(works[109].volumeNumber).toBe(110);

      // 2. Contournement transparent du cache SQLite via runWithCacheBypass
      const future = new Date(Date.now() + 3600_000).toISOString();
      jobRepo.setExternalCache('test:stale:key', 'bnf', { text: 'stale-cached-value' }, future);

      const cachedVal = await http.fetchText({
        source: 'bnf',
        url: 'https://example.test/resource',
        cacheKey: 'test:stale:key'
      });
      expect(cachedVal).toBe('stale-cached-value');

      const freshVal = await runWithCacheBypass(() =>
        http.fetchText({
          source: 'bnf',
          url: 'https://example.test/resource',
          cacheKey: 'test:stale:key'
        })
      );
      expect(freshVal).toMatch(/^fresh-response-/);

      // La réponse fraîche a remplacé le cache SQLite pour les lectures suivantes
      const afterBypassVal = await http.fetchText({
        source: 'bnf',
        url: 'https://example.test/resource',
        cacheKey: 'test:stale:key'
      });
      expect(afterBypassVal).toBe(freshVal);
    } finally {
      db.close();
    }
  });

  it('bloque les romans rétroconvertis sans Dewey/RAMEAU (Nestor Burma), les ensembles artbooks (Color Walk) et les numéros isolés aberrants', async () => {
    const { db, now, catalogRepo } = setupDb();
    try {
      // 1. Test unitaire pur de filterIsolatedOutlierWorks
      const rahanDense: GraphSeriesWork[] = [
        ...Array.from({ length: 26 }, (_, i) => ({
          title: `Rahan ${i + 1}`,
          volumeNumber: i + 1,
          authors: ['Roger Lécureux'],
          isbn13s: [`978287764${String(100 + i).padStart(3, '0')}0`],
          source: 'bnf' as const
        })),
        { title: 'Rahan 30', volumeNumber: 30, authors: ['Roger Lécureux'], isbn13s: [], source: 'inventaire' as const },
        { title: 'Rahan 31', volumeNumber: 31, authors: ['Roger Lécureux'], isbn13s: [], source: 'inventaire' as const },
        { title: 'Rahan 42', volumeNumber: 42, authors: ['Roger Lécureux'], isbn13s: [], source: 'inventaire' as const },
        { title: 'Rahan 43', volumeNumber: 43, authors: ['Roger Lécureux'], isbn13s: [], source: 'inventaire' as const }
      ];
      const filteredRahan = filterIsolatedOutlierWorks(rahanDense, new Set(Array.from({ length: 26 }, (_, i) => i + 1)));
      expect(filteredRahan.map((w) => w.volumeNumber)).toEqual(Array.from({ length: 26 }, (_, i) => i + 1));

      // Une vraie grappe dense après un trou (ex. manga 1..12 puis 17..22) est conservée !
      const mangaWithRealGap: GraphSeriesWork[] = [
        ...Array.from({ length: 12 }, (_, i) => ({
          title: `Tome ${i + 1}`,
          volumeNumber: i + 1,
          authors: ['Auteur'],
          isbn13s: [],
          source: 'bnf' as const
        })),
        ...Array.from({ length: 6 }, (_, i) => ({
          title: `Tome ${17 + i}`,
          volumeNumber: 17 + i,
          authors: ['Auteur'],
          isbn13s: [],
          source: 'bnf' as const
        }))
      ];
      expect(filterIsolatedOutlierWorks(mangaWithRealGap, new Set([1])).map((w) => w.volumeNumber)).toEqual([
        ...Array.from({ length: 12 }, (_, i) => i + 1),
        17,
        18,
        19,
        20,
        21,
        22
      ]);

      // 2. Test d'intégration SeriesGraphService sur Nestor Burma BD (Casterman) :
      //    rejette les romans Presses de la Cité 222 p. / La Bruyère 189 p. SANS Dewey/RAMEAU ET T.80 isolé,
      //    tout en conservant 120, rue de la Gare (190 p., Casterman, Jacques Tardi) !
      const burmaTitles = [
        'Brouillard au pont de Tolbiac',
        '120, rue de la Gare',
        'Une gueule de bois en plomb',
        'Casse-pipe à la Nation',
        'M’as-tu vu en cadavre ?',
        'La Nuit de Saint-Germain-des-Prés',
        'Le Soleil naît derrière le Louvre',
        'Des kilomètres de linceuls',
        'Boulevard ossements',
        'Micmac moche au Boul’Mich',
        'Corrida aux Champs-Élysées',
        'Du rébecca rue des Rosiers'
      ];
      const burmaConnectors = createNullConnectors({
        bnf: {
          ...createNullConnectors().bnf,
          searchByEnsembleId: async (ensId) => {
            if (ensId === '44273020') {
              return [
                ...burmaTitles.map((albumTitle, idx) => ({
                  title: albumTitle,
                  seriesName: 'Nestor Burma',
                  volumeNumber: idx + 1,
                  volumeLabel: String(idx + 1),
                  authors: ['Léo Malet', 'Jacques Tardi'],
                  illustrators: ['Jacques Tardi'],
                  isbn13s: [`978220339${String(900 + idx).padStart(3, '0')}0`],
                  publisher: 'Casterman',
                  pageCount: idx === 1 ? 190 : 76,
                  contentKind: 'illustrated' as const,
                  source: 'bnf' as const
                })),
                // Roman rétroconverti 1956 SANS Dewey, SANS RAMEAU, SANS contentKind, SANS illustrateur
                {
                  title: 'Les Rats de Montsouris',
                  seriesName: 'Nestor Burma',
                  volumeNumber: 13,
                  volumeLabel: '13',
                  authors: ['Léo Malet'],
                  illustrators: [],
                  isbn13s: ['9782258000131'],
                  publisher: 'Presses de la Cité',
                  pageCount: 222,
                  source: 'bnf' as const
                },
                {
                  title: 'Les Eaux troubles de Javel',
                  seriesName: 'Nestor Burma',
                  volumeNumber: 14,
                  volumeLabel: '14',
                  authors: ['Léo Malet'],
                  illustrators: [],
                  isbn13s: ['9782840140146'],
                  publisher: 'Éditions La Bruyère',
                  pageCount: 189,
                  source: 'bnf' as const
                },
                // Numéro isolé aberrant T.80
                {
                  title: 'Tome hors plage',
                  seriesName: 'Nestor Burma',
                  volumeNumber: 80,
                  volumeLabel: '80',
                  authors: ['Léo Malet', 'Jacques Tardi'],
                  illustrators: ['Jacques Tardi'],
                  isbn13s: ['9782203399801'],
                  publisher: 'Casterman',
                  pageCount: 72,
                  contentKind: 'illustrated' as const,
                  source: 'bnf' as const
                }
              ];
            }
            return [];
          }
        }
      });

      const seriesGraph = new SeriesGraphService({ catalogRepo, connectors: burmaConnectors });
      const { series: burmaSeries } = seriesGraph.resolveOrCreateSeriesCut({
        seriesName: 'Nestor Burma',
        bnfEnsembleId: '44273020',
        bookTitle: 'Brouillard au pont de Tolbiac',
        volumeNumber: 1,
        isHorsSerie: false,
        isIntegral: false,
        publisher: 'Casterman',
        pageCount: 76,
        mainCategory: 'BD',
        authors: ['Léo Malet', 'Jacques Tardi'],
        illustrators: ['Jacques Tardi'],
        now
      });
      catalogRepo.upsertBookAutomatic({
        id: 'bk_burma_1',
        workCanonicalId: 'isbn:9782203399000',
        seriesId: burmaSeries.id,
        title: 'Brouillard au pont de Tolbiac',
        normalizedTitle: 'brouillard au pont de tolbiac',
        volumeNumber: 1,
        volumeLabel: '1',
        sortOrder: 1,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Léo Malet', 'Jacques Tardi'],
        scriptwriters: ['Léo Malet'],
        illustrators: ['Jacques Tardi'],
        publisher: 'Casterman',
        collectionName: null,
        publishYear: '1982',
        pageCount: 76,
        description: null,
        language: 'fr',
        mainCategory: 'BD',
        subgenres: [],
        coverKey: null,
        wikidataQid: null,
        inventaireUri: null,
        sourceOrigin: 'auto',
        now
      });
      catalogRepo.upsertBookEdition({
        isbn13: '9782203399000',
        bookId: 'bk_burma_1',
        publisher: 'Casterman',
        collectionName: null,
        publishYear: '1982',
        pageCount: 76,
        coverKey: null,
        source: 'bnf',
        now
      });

      await seriesGraph.expandSeriesByGraph(burmaSeries.id);
      const burmaBooks = catalogRepo.listBooksBySeriesId(burmaSeries.id);
      const burmaVols = burmaBooks.map((b) => b.volume_number).sort((a, b) => (a ?? 0) - (b ?? 0));
      expect(burmaVols).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      expect(burmaBooks.some((b) => b.title === '120, rue de la Gare')).toBe(true);
      expect(burmaBooks.some((b) => b.publisher === 'Presses de la Cité')).toBe(false);
      expect(burmaBooks.some((b) => b.publisher === 'Éditions La Bruyère')).toBe(false);
      expect(burmaBooks.some((b) => b.volume_number === 80)).toBe(false);

      // 3. Anti-scission sur collections génériques Glénat (Collection Manga Grenoble vs Shonen manga)
      //    + rejet total de l'ensemble artbook Color Walk (pureté d'ensemble) + addedNewDiscoverySignal
      const cmpSamePublisherImprints = compareSameVolumeContent(
        {
          title: 'Un chemin en pente raide',
          normalized_title: 'un chemin en pente raide',
          wikidata_qid: null,
          page_count: 181,
          collection_name: 'Collection Manga (Grenoble)',
          publisher: 'Glénat',
          authors_json: JSON.stringify(['Eiichirō Oda']),
          illustrators_json: JSON.stringify(['Eiichirō Oda'])
        },
        {
          title: 'Attaque au clair de lune',
          pageCount: 192,
          collectionName: 'Shonen manga',
          publisher: 'Glénat',
          seriesName: 'One Piece',
          authors: ['Eiichirō Oda'],
          illustrators: ['Eiichirō Oda']
        }
      );
      expect(cmpSamePublisherImprints.sameContent).toBe(true);

      const opConnectors = createNullConnectors({
        bnf: {
          ...createNullConnectors().bnf,
          searchByEnsembleId: async (ensId) => {
            if (ensId === '40924513') {
              // Ensemble Color Walk : majorité spin-off / artbook -> doit être entièrement rejeté !
              return [
                {
                  title: 'One piece color walk',
                  seriesName: 'One piece',
                  volumeNumber: 1,
                  authors: ['Eiichirō Oda'],
                  isbn13s: ['9782723454186'],
                  publisher: 'Glénat',
                  pageCount: 103,
                  source: 'bnf'
                },
                {
                  title: 'Gorilla',
                  seriesName: 'One piece color walk',
                  volumeNumber: 6,
                  authors: ['Eiichirō Oda'],
                  isbn13s: ['9782344008409'],
                  publisher: 'Glénat',
                  pageCount: 111,
                  source: 'bnf'
                },
                {
                  title: 'Dragon',
                  seriesName: 'One piece color walk',
                  volumeNumber: 10,
                  authors: ['Eiichirō Oda'],
                  isbn13s: ['9782344062272'],
                  publisher: 'Glénat',
                  pageCount: 151,
                  source: 'bnf'
                }
              ];
            }
            if (ensId === '38888890') {
              return [
                {
                  title: "À l'aube d'une grande aventure",
                  seriesName: 'One piece',
                  volumeNumber: 1,
                  authors: ['Eiichirō Oda'],
                  isbn13s: ['9782723433358'],
                  publisher: 'Glénat',
                  pageCount: 207,
                  deweyCode: '741.5',
                  source: 'bnf'
                },
                {
                  title: 'Buggy le clown',
                  seriesName: 'One piece',
                  volumeNumber: 2,
                  authors: ['Eiichirō Oda'],
                  isbn13s: ['9782723434317'],
                  publisher: 'Glénat',
                  pageCount: 192,
                  deweyCode: '741.5',
                  source: 'bnf'
                }
              ];
            }
            return [];
          }
        }
      });

      const opGraph = new SeriesGraphService({ catalogRepo, connectors: opConnectors });
      const firstOp = opGraph.resolveOrCreateSeriesCut({
        seriesName: 'One piece',
        bnfEnsembleId: '40924513',
        bookTitle: "À l'aube d'une grande aventure",
        volumeNumber: 1,
        isHorsSerie: false,
        isIntegral: false,
        publisher: 'Glénat',
        pageCount: 207,
        mainCategory: 'Manga',
        authors: ['Eiichirō Oda'],
        now
      });
      catalogRepo.upsertBookAutomatic({
        id: 'bk_op_1',
        workCanonicalId: 'isbn:9782723433358',
        seriesId: firstOp.series.id,
        title: "À l'aube d'une grande aventure",
        normalizedTitle: 'a l aube d une grande aventure',
        volumeNumber: 1,
        volumeLabel: '1',
        sortOrder: 1,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Eiichirō Oda'],
        scriptwriters: [],
        illustrators: ['Eiichirō Oda'],
        publisher: 'Glénat',
        collectionName: 'One piece',
        publishYear: '2000',
        pageCount: 207,
        description: null,
        language: 'fr',
        mainCategory: 'Manga',
        subgenres: [],
        coverKey: null,
        wikidataQid: null,
        inventaireUri: null,
        sourceOrigin: 'auto',
        now
      });

      // Un 2e tome apporte le vrai ensemble 38888890 -> addedNewDiscoverySignal === true !
      const secondOp = opGraph.resolveOrCreateSeriesCut({
        seriesName: 'One piece',
        bnfEnsembleId: '38888890',
        bookTitle: 'Buggy le clown',
        volumeNumber: 2,
        isHorsSerie: false,
        isIntegral: false,
        publisher: 'Glénat',
        pageCount: 192,
        mainCategory: 'Manga',
        authors: ['Eiichirō Oda'],
        now
      });
      expect(secondOp.series.id).toBe(firstOp.series.id);
      expect(secondOp.addedNewDiscoverySignal).toBe(true);

      await opGraph.expandSeriesByGraph(firstOp.series.id);
      const opBooks = catalogRepo.listBooksBySeriesId(firstOp.series.id);
      expect(opBooks.some((b) => b.title === 'Gorilla' || b.title === 'Dragon')).toBe(false);
      expect(opBooks.some((b) => b.title === 'Buggy le clown')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('fusionne 2 séries en Couche 3 SANS PERDRE les tomes non possédés, garde le titre le plus riche et isole les autres foyers', () => {
    const { db, now, catalogRepo, libraryRepo, loanRepo, readingRepo, jobRepo, logRepo } = setupDb();
    const tmpCovers = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-v2230-merge-'));
    try {
      const connectors = createNullConnectors();
      const collectionGuard = new CollectionGuardService(connectors);
      const comparisonService = new ComparisonTableService({ connectors, collectionGuard });
      const seriesGraphService = new SeriesGraphService({ catalogRepo, connectors });
      const coverService = new CoverService({ coversDir: tmpCovers, catalogRepo, libraryRepo });
      const ingestionService = new IngestionService({
        catalogRepo,
        libraryRepo,
        jobRepo,
        logRepo,
        comparisonService,
        seriesGraphService,
        coverService,
        connectors
      });
      const seriesMgmt = new SeriesManagementService({
        db,
        catalogRepo,
        libraryRepo,
        loanRepo,
        readingRepo,
        ingestionService,
        seriesGraphService,
        comparisonService,
        connectors,
        jobRepo
      });

      const serA = catalogRepo.createSeries({
        id: 'ser_a',
        franchiseId: null,
        canonicalName: 'One piece',
        normalizedKey: 'one piece',
        editionSignature: '',
        aliases: [],
        primaryAuthors: ['Eiichirō Oda'],
        wikidataQid: null,
        bnfEnsembleIds: [],
        now
      });
      const serB = catalogRepo.createSeries({
        id: 'ser_b',
        franchiseId: null,
        canonicalName: 'One Piece (Glénat)',
        normalizedKey: 'one piece',
        editionSignature: 'glenat',
        aliases: [],
        primaryAuthors: ['Eiichirō Oda'],
        wikidataQid: null,
        bnfEnsembleIds: [],
        now
      });

      const insertBook = (id: string, seriesId: string, vol: number, title: string, coverKey: string | null = null) => {
        catalogRepo.upsertBookAutomatic({
          id,
          workCanonicalId: `work:${id}`,
          seriesId,
          title,
          normalizedTitle: title.toLowerCase(),
          volumeNumber: vol,
          volumeLabel: String(vol),
          sortOrder: vol,
          isHorsSerie: false,
          isIntegral: false,
          includedVolumes: [],
          authors: ['Eiichirō Oda'],
          scriptwriters: [],
          illustrators: ['Eiichirō Oda'],
          publisher: 'Glénat',
          collectionName: null,
          publishYear: '2010',
          pageCount: 192,
          description: null,
          language: 'fr',
          mainCategory: 'Manga',
          subgenres: [],
          coverKey,
          wikidataQid: null,
          inventaireUri: null,
          sourceOrigin: 'auto',
          now
        });
      };

      // Série A : T.1 (possédé), T.2 (non possédé générique "02"), T.3 (non possédé)
      insertBook('bk_a1', serA.id, 1, "À l'aube d'une grande aventure");
      insertBook('bk_a2', serA.id, 2, '02');
      insertBook('bk_a3', serA.id, 3, 'Piété filiale');
      libraryRepo.upsertLibraryBookStatus({ libraryId: 'lib_1', bookId: 'bk_a1', status: 'owned', now });

      // Série B : T.2 (non possédé, titre riche "Buggy le clown"), T.3 (doublon non possédé),
      //           T.4 (possédé), et T.5..T.12 (8 tomes catalogue non possédés !)
      insertBook('bk_b2', serB.id, 2, 'Buggy le clown');
      insertBook('bk_b3', serB.id, 3, 'Piété filiale');
      insertBook('bk_b4', serB.id, 4, 'Attaque au clair de lune');
      for (let v = 5; v <= 12; v++) {
        insertBook(`bk_b${v}`, serB.id, v, `Aventure ${v}`);
      }
      libraryRepo.upsertLibraryBookStatus({ libraryId: 'lib_1', bookId: 'bk_b4', status: 'owned', now });

      const mergeRes = seriesMgmt.mergeSeriesForLibrary({
        libraryId: 'lib_1',
        userId: 'usr_1',
        sourceSeriesIds: [serA.id, serB.id],
        targetSeriesId: serA.id
      });
      expect(mergeRes.targetSeriesId).toBe(serA.id);
      // T.2 (plus riche), T.4 (possédé) + T.5..T.12 (8 non possédés) = 10 livres déplacés (T.3 doublon ignoré)
      expect(mergeRes.movedBooksCount).toBe(10);

      // Foyer 1 voit TOUS les 12 tomes sans doublon ni perte !
      const detailLib1 = seriesMgmt.getSeriesDetail('lib_1', 'usr_1', serA.id);
      expect(detailLib1.books.map((b) => b.volumeNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      expect(detailLib1.books.find((b) => b.volumeNumber === 2)?.title).toBe('Buggy le clown');
      expect(detailLib1.books.filter((b) => b.ownershipStatus === 'owned').map((b) => b.volumeNumber)).toEqual([1, 4]);

      // Foyer 2 reste strictement isolé (Catalogue Central intact !)
      const detailLib2A = seriesMgmt.getSeriesDetail('lib_2', 'usr_2', serA.id);
      const detailLib2B = seriesMgmt.getSeriesDetail('lib_2', 'usr_2', serB.id);
      expect(detailLib2A.books.map((b) => b.volumeNumber)).toEqual([1, 2, 3]);
      expect(detailLib2B.books.map((b) => b.volumeNumber)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    } finally {
      db.close();
      fs.rmSync(tmpCovers, { recursive: true, force: true });
    }
  });

  it('Actualiser la série (expandSeriesNow) relance Phase 2 sur les ISBN de la série (y compris Couche 3) et rattrape les tomes manquants', async () => {
    const { db, now, catalogRepo, libraryRepo, loanRepo, readingRepo, jobRepo, logRepo } = setupDb();
    const tmpCovers = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-v2230-refresh-'));
    try {
      const lookedUpIsbns: string[] = [];
      const connectors = createNullConnectors({
        bnf: {
          ...createNullConnectors().bnf,
          lookupByIsbn: async (isbn13) => {
            lookedUpIsbns.push(isbn13);
            if (isbn13 === '9782723435604') {
              return {
                source: 'bnf',
                isbn13,
                title: 'La grande promesse',
                seriesName: 'One piece',
                seriesLinkKind: 'marc_ensemble_460',
                volumeNumber: '6',
                bnfEnsembleId: '38888890',
                authors: ['Eiichirō Oda'],
                scriptwriters: [],
                illustrators: ['Eiichirō Oda'],
                publisher: 'Glénat',
                pageCount: 192,
                deweyCode: '741.5',
                rawSubjects: ['Mangas']
              };
            }
            return null;
          },
          searchByEnsembleId: async (ensId) => {
            if (ensId !== '38888890') return [];
            return Array.from({ length: 8 }, (_, idx) => ({
              title: `Tome officiel ${idx + 1}`,
              seriesName: 'One piece',
              volumeNumber: idx + 1,
              volumeLabel: String(idx + 1),
              authors: ['Eiichirō Oda'],
              illustrators: ['Eiichirō Oda'],
              isbn13s: [`97827234356${String(idx + 1).padStart(2, '0')}`],
              publisher: 'Glénat',
              pageCount: 192,
              deweyCode: '741.5',
              source: 'bnf' as const
            }));
          }
        }
      });

      const collectionGuard = new CollectionGuardService(connectors);
      const comparisonService = new ComparisonTableService({ connectors, collectionGuard });
      const seriesGraphService = new SeriesGraphService({ catalogRepo, connectors });
      const coverService = new CoverService({ coversDir: tmpCovers, catalogRepo, libraryRepo });
      const ingestionService = new IngestionService({
        catalogRepo,
        libraryRepo,
        jobRepo,
        logRepo,
        comparisonService,
        seriesGraphService,
        coverService,
        connectors
      });
      const seriesMgmt = new SeriesManagementService({
        db,
        catalogRepo,
        libraryRepo,
        loanRepo,
        readingRepo,
        ingestionService,
        seriesGraphService,
        comparisonService,
        connectors,
        jobRepo
      });

      const serTarget = catalogRepo.createSeries({
        id: 'ser_op_main',
        franchiseId: null,
        canonicalName: 'One piece',
        normalizedKey: 'one piece',
        editionSignature: '',
        aliases: [],
        primaryAuthors: ['Eiichirō Oda'],
        wikidataQid: null,
        bnfEnsembleIds: [],
        now
      });
      const serMergedFrom = catalogRepo.createSeries({
        id: 'ser_op_other',
        franchiseId: null,
        canonicalName: 'One Piece (Glénat)',
        normalizedKey: 'one piece',
        editionSignature: 'glenat',
        aliases: [],
        primaryAuthors: ['Eiichirō Oda'],
        wikidataQid: null,
        bnfEnsembleIds: [],
        now
      });

      catalogRepo.upsertBookAutomatic({
        id: 'bk_op_t6',
        workCanonicalId: 'isbn:9782723435604',
        seriesId: serMergedFrom.id,
        title: 'La grande promesse',
        normalizedTitle: 'la grande promesse',
        volumeNumber: 6,
        volumeLabel: '6',
        sortOrder: 6,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Eiichirō Oda'],
        scriptwriters: [],
        illustrators: ['Eiichirō Oda'],
        publisher: 'Glénat',
        collectionName: null,
        publishYear: '2001',
        pageCount: 192,
        description: null,
        language: 'fr',
        mainCategory: 'Manga',
        subgenres: [],
        coverKey: null,
        wikidataQid: null,
        inventaireUri: null,
        sourceOrigin: 'auto',
        now
      });
      catalogRepo.upsertBookEdition({
        isbn13: '9782723435604',
        bookId: 'bk_op_t6',
        publisher: 'Glénat',
        collectionName: null,
        publishYear: '2001',
        pageCount: 192,
        coverKey: null,
        source: 'bnf',
        now
      });
      libraryRepo.upsertLibraryBookStatus({ libraryId: 'lib_1', bookId: 'bk_op_t6', status: 'owned', now });
      // Rattache T.6 à ser_op_main en Couche 3 (simule une série fusionnée)
      libraryRepo.setLibraryBookOverrides(
        'lib_1',
        'bk_op_t6',
        { seriesId: serTarget.id, seriesName: 'One piece', oneShotForced: false },
        now
      );

      const { report, detail } = await seriesMgmt.expandSeriesNow('lib_1', 'usr_1', serTarget.id);
      expect(lookedUpIsbns).toContain('9782723435604');
      expect(report.sourcesUsed).toContain('bnf');
      // Les tomes 1..8 sont désormais présents dans ser_op_main !
      const vols = Array.from(new Set(detail.books.map((b) => b.volumeNumber))).sort((a, b) => (a ?? 0) - (b ?? 0));
      expect(vols).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    } finally {
      db.close();
      fs.rmSync(tmpCovers, { recursive: true, force: true });
    }
  });

  it('préserve en Couche 3 le vrai titre du fichier importé lorsque la notice BnF catalogue est purement numérique ("02" -> "La jeunesse de Rahan")', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-v2230-rahan-'));
    const db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, MIGRATIONS_DIR);

    const connectors = createNullConnectors({
      bnf: {
        ...createNullConnectors().bnf,
        lookupByIsbn: async (isbn13) => {
          if (isbn13 !== '9782877647946') return null;
          return {
            source: 'bnf',
            isbn13,
            title: '02',
            seriesName: 'Rahan',
            seriesLinkKind: 'marc_ensemble_460',
            volumeNumber: '2',
            authors: ['Roger Lécureux', 'André Chéret'],
            scriptwriters: ['Roger Lécureux'],
            illustrators: ['André Chéret'],
            publisher: 'Soleil',
            publishYear: '1999',
            pageCount: 48,
            language: 'fr',
            deweyCode: '741.5',
            rawSubjects: ['Bandes dessinées']
          };
        }
      }
    });

    const config = loadServerConfig({
      DATA_DIR: tmpDir,
      ADMIN_EMAIL: 'admin@test.fr',
      JWT_SECRET: '0123456789abcdef0123456789abcdef',
      CRON_ENABLED: 'false'
    });
    const instance = createApp({
      db,
      config,
      connectors,
      coverFetchImpl: async () => new Response(null, { status: 404 })
    });
    instance.worker.stop();

    try {
      const regRes = await instance.app.request('/api/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'AdminUser',
          email: 'admin@test.fr',
          password: 'Password123!',
          gdprAccepted: true
        })
      });
      expect(regRes.status).toBe(201);
      const rawCookie = regRes.headers.get('set-cookie') ?? '';
      const cookie = rawCookie.match(/biblio_session=([^;]+)/)![0];

      const csvContent = [
        'ISBN,Série,Numéro,Titre,Auteur,Catégorie',
        '9782877647946,Rahan,2,La jeunesse de Rahan,Lécureux / Chéret,BD'
      ].join('\n');

      const previewRes = await instance.app.request('/api/me/import/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ filename: 'rahan.csv', contentBase64: Buffer.from(csvContent, 'utf-8').toString('base64') })
      });
      expect(previewRes.status).toBe(200);
      const preview = (await previewRes.json()) as {
        preview: { columns: Array<{ columnKey: string; suggestedField: string | null }> };
      };
      const mapping: Record<string, string | null> = {};
      for (const col of preview.preview.columns) mapping[col.columnKey] = col.suggestedField;

      const startRes = await instance.app.request('/api/me/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          filename: 'rahan.csv',
          contentBase64: Buffer.from(csvContent, 'utf-8').toString('base64'),
          columnMapping: mapping,
          hasHeaderRow: true,
          defaultStatus: 'owned'
        })
      });
      expect(startRes.status).toBe(202);
      const { job } = (await startRes.json()) as { job: { id: string } };
      while (await instance.worker.processNextJob()) {
        // traite l'import + les jobs enchaînés
      }

      const jobsRes = await instance.app.request('/api/jobs', { headers: { cookie } });
      expect(jobsRes.status).toBe(200);
      const jobsData = (await jobsRes.json()) as {
        jobs: Array<{ id: string; status: string; result?: { importedCount?: number } }>;
      };
      const finishedJob = jobsData.jobs.find((j) => j.id === job.id);
      expect(finishedJob?.status).toBe('done');
      expect(finishedJob?.result?.importedCount).toBe(1);

      // Le Catalogue Central conserve la notice BnF "02", mais le foyer voit "La jeunesse de Rahan" en Couche 3 !
      const catalogBook = instance.repos.catalogRepo.findBookByIsbn13('9782877647946');
      expect(catalogBook?.title).toBe('02');

      const pullRes = await instance.app.request('/api/sync/pull', { headers: { cookie } });
      expect(pullRes.status).toBe(200);
      const pullData = (await pullRes.json()) as { books: Array<{ title: string; volumeNumber: number | null }> };
      expect(pullData.books).toHaveLength(1);
      expect(pullData.books[0].title).toBe('La jeunesse de Rahan');
      expect(pullData.books[0].volumeNumber).toBe(2);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('v2.23.1 — commit le 1er livre AVANT de réveiller series_expand (zéro race condition) et bloque les sous-titres 245$e color walk / quiz book', async () => {
    const { db, now, catalogRepo, libraryRepo, jobRepo, logRepo } = setupDb();
    const tmpCovers = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-v2231-race-'));
    try {
      let booksVisibleAtEnqueue = -1;
      const connectors = createNullConnectors({
        bnf: {
          ...createNullConnectors().bnf,
          lookupByIsbn: async (isbn13) => ({
            source: 'bnf',
            isbn13,
            title: '120, rue de la Gare',
            seriesName: 'Nestor Burma',
            seriesLinkKind: 'marc_ensemble_460',
            volumeNumber: '2',
            bnfEnsembleId: '44273020',
            authors: ['Léo Malet', 'Jacques Tardi'],
            scriptwriters: ['Léo Malet'],
            illustrators: ['Jacques Tardi'],
            publisher: 'Casterman',
            pageCount: 190,
            deweyCode: '741.5',
            rawSubjects: ['Bandes dessinées']
          }),
          searchByEnsembleId: async () => [
            // Color Walk avec "color walk" uniquement dans subtitle (245$e) + Quiz book dans subtitle (245$e)
            {
              title: 'Dragon',
              subtitle: 'color walk',
              seriesName: 'One piece',
              volumeNumber: 10,
              authors: ['Eiichirō Oda'],
              isbn13s: ['9782344062272'],
              publisher: 'Glénat',
              pageCount: 151,
              deweyCode: '741.595 2',
              source: 'bnf'
            },
            {
              title: '02',
              subtitle: '500 quiz book',
              seriesName: 'One piece',
              volumeNumber: 2,
              authors: ['Eiichirō Oda'],
              isbn13s: ['9782344015179'],
              publisher: 'Glénat',
              pageCount: 227,
              rawSubjects: ['Questions et réponses'],
              source: 'bnf'
            }
          ]
        }
      });

      const collectionGuard = new CollectionGuardService(connectors);
      const comparisonService = new ComparisonTableService({ connectors, collectionGuard });
      const seriesGraphService = new SeriesGraphService({ catalogRepo, connectors });
      const coverService = new CoverService({
        coversDir: tmpCovers,
        catalogRepo,
        libraryRepo,
        fetchImpl: async () => new Response(null, { status: 404 })
      });
      const ingestionService = new IngestionService({
        catalogRepo,
        libraryRepo,
        jobRepo,
        logRepo,
        comparisonService,
        seriesGraphService,
        coverService,
        connectors,
        onJobEnqueued: () => {
          const allSeries = catalogRepo.listAllSeries();
          if (allSeries.length > 0) {
            booksVisibleAtEnqueue = catalogRepo.listBooksBySeriesId(allSeries[0].id).length;
          }
        }
      });

      // 1. Le 1er livre doit DÉJÀ être présent dans `books` au moment où `onJobEnqueued` réveille le worker !
      await ingestionService.resolveIsbns({
        rawIsbns: ['9782203389823'],
        channel: 'import',
        action: 'owned',
        userId: 'usr_1',
        libraryId: 'lib_1'
      });
      expect(booksVisibleAtEnqueue).toBe(1);

      // 2. Un ensemble portant uniquement des notices dont `subtitle` = "color walk" / "500 quiz book" est entièrement rejeté d'une série Manga
      const opSer = catalogRepo.createSeries({
        id: 'ser_op_sub',
        franchiseId: null,
        canonicalName: 'One piece',
        normalizedKey: 'one piece',
        editionSignature: '',
        aliases: [],
        primaryAuthors: ['Eiichirō Oda'],
        wikidataQid: null,
        bnfEnsembleIds: ['40924513'],
        now
      });
      catalogRepo.upsertBookAutomatic({
        id: 'bk_op_seed',
        workCanonicalId: 'isbn:9782723433358',
        seriesId: opSer.id,
        title: "À l'aube d'une grande aventure",
        normalizedTitle: 'a l aube d une grande aventure',
        volumeNumber: 1,
        volumeLabel: '1',
        sortOrder: 1,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Eiichirō Oda'],
        scriptwriters: [],
        illustrators: ['Eiichirō Oda'],
        publisher: 'Glénat',
        collectionName: 'One piece',
        publishYear: '2000',
        pageCount: 207,
        description: null,
        language: 'fr',
        mainCategory: 'Manga',
        subgenres: [],
        coverKey: null,
        wikidataQid: null,
        inventaireUri: null,
        sourceOrigin: 'auto',
        now
      });
      await seriesGraphService.expandSeriesByGraph(opSer.id);
      const opBooks = catalogRepo.listBooksBySeriesId(opSer.id);
      expect(opBooks.map((b) => b.title)).toEqual(["À l'aube d'une grande aventure"]);
    } finally {
      db.close();
      fs.rmSync(tmpCovers, { recursive: true, force: true });
    }
  });
});

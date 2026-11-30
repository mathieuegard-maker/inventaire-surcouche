// src/server/services/acquisition/import-series-guards-v2211.test.ts
// Tests de non-régression ciblés v2.21.1 :
// 1. Anti-écrasement inter-tomes (Merlin Istin/Lambert vs Istin/Demare, Magasin Général titre/tome préservés)
// 2. Garde-fous import (unitaire != intégrale Luc Orient T.4, VOL_DIFF strict Le monde de la cité vs L'autre monde)
// 3. Déduplication franchise singulier/pluriel (Mémoire/Mémoires de cendres) & faux éclatement BD/Roman (Maîtres cartographes)
// 4. Rattrapage local fin d'import sur œuvre officielle du graphe sans ISBN (Luc Orient pré-1975)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../app';
import { loadServerConfig } from '../../config';
import { SqliteDatabaseAdapter } from '../../db/sqlite.adapter';
import { applySqlMigrations } from '../../db/migrator';
import { CatalogRepository } from '../../repositories/catalog.repo';
import { isCandidateMatchAcceptable } from '../../../shared/bibliographic/candidate-match.util';
import { compareSameVolumeContent, SeriesGraphService } from './series-graph.service';
import type { BibliographicConnectors } from '../../connectors/types';

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations');

function createNullConnectors(overrides?: Partial<BibliographicConnectors>): BibliographicConnectors {
  return {
    bnf: {
      lookupByIsbn: async () => null,
      searchByEnsembleId: async () => [],
      sampleByCollectionName: async () => [],
      searchByTitleAndAuthor: async () => [],
      searchAnywhere: async () => [],
      searchBySeriesName: async () => ({ works: [], discoveredEnsembleIds: [] }),
      searchSeriesVolume: async () => [],
      searchSeriesIntegrals: async () => []
    },
    sudoc: {
      lookupByIsbn: async () => null
    },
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

describe('v2.21.1 — Garde-fous fusion de tomes, séries et import', () => {
  it('rejette un candidat intégrale pour une demande unitaire et exige un titre bidirectionnel fort sur VOL_DIFF', () => {
    // 1. Luc Orient T.4 unitaire ne doit JAMAIS matcher l'Intégrale 4 (isIntegral: true)
    expect(
      isCandidateMatchAcceptable(
        {
          series: 'Luc orient',
          volumeNumber: '4',
          title: "La planète de l'angoisse",
          author: 'Greg, Paape',
          isIntegral: null
        },
        {
          isbn13: '9782803624461',
          seriesName: 'Luc Orient',
          volumeNumber: 4,
          title: 'Luc Orient',
          authors: ['Greg', 'Eddy Paape'],
          isIntegral: true,
          language: 'fr'
        }
      )
    ).toBe(false);

    // 2. Les Maîtres cartographes T.1 "Le monde de la cité" ne doit JAMAIS matcher T.6 "L'autre monde"
    expect(
      isCandidateMatchAcceptable(
        {
          series: 'Maitres cartographes (les)',
          volumeNumber: '1',
          title: 'Le monde de la cité',
          author: 'Arleston, Glaudel'
        },
        {
          isbn13: '9782845650411',
          seriesName: 'Les Maîtres cartographes',
          volumeNumber: 6,
          title: "L'autre monde",
          authors: ['Christophe Arleston', 'Paul Glaudel'],
          isIntegral: false,
          language: 'fr'
        }
      )
    ).toBe(false);

    // 3. Mais les vraies rééditions à numérotation décalée (ex. Luc Orient Dargaud/Lombard) restent acceptées !
    expect(
      isCandidateMatchAcceptable(
        {
          series: 'Luc orient',
          volumeNumber: '10',
          title: 'Le 6ème continent',
          author: 'Greg, Paape'
        },
        {
          isbn13: '9782205009408',
          seriesName: 'Luc Orient',
          volumeNumber: 6,
          title: 'Le 6e continent',
          authors: ['Greg', 'Eddy Paape'],
          isIntegral: false,
          language: 'fr'
        }
      )
    ).toBe(true);

    expect(
      isCandidateMatchAcceptable(
        {
          series: 'Luc orient',
          volumeNumber: '9',
          title: '24 heures pour la terre',
          author: 'Greg, Paape'
        },
        {
          isbn13: '9782205009354',
          seriesName: 'Luc Orient',
          volumeNumber: 5,
          title: '24 heures pour la planète Terre',
          authors: ['Greg', 'Eddy Paape'],
          isIntegral: false,
          language: 'fr'
        }
      )
    ).toBe(true);
  });

  it('sépare deux séries homonymes au même tome mais créateurs divergents (Merlin Lambert vs Demare)', () => {
    const cmp = compareSameVolumeContent(
      {
        title: 'Le Cromm-Cruach',
        normalized_title: 'le cromm cruach',
        wikidata_qid: null,
        page_count: 49,
        collection_name: 'Merlin',
        publisher: 'Soleil',
        authors_json: JSON.stringify(['Jean-Luc Istin', 'Éric Lambert']),
        illustrators_json: JSON.stringify(['Éric Lambert'])
      },
      {
        title: 'Swerg le maudit',
        pageCount: 45,
        collectionName: 'Merlin',
        publisher: 'Soleil',
        seriesName: 'Merlin',
        authors: ['Jean-Luc Istin', 'Nicolas Demare'],
        illustrators: ['Nicolas Demare']
      }
    );
    expect(cmp.sameContent).toBe(false);
    expect(cmp.reason).toBe('distinct_title_and_creators');
  });

  it('déduplique singulier/pluriel (Mémoire/Mémoires de cendres), évite le faux éclatement BD/Roman (Maîtres cartographes T.5) et protège titre + n° de tome à l’expansion (Magasin Général)', async () => {
    const db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, MIGRATIONS_DIR);
    const catalogRepo = new CatalogRepository(db);
    const graph = new SeriesGraphService({
      catalogRepo,
      connectors: createNullConnectors({
        inventaire: {
          lookupByIsbn: async () => null,
          searchSeriesUri: async () => ({ seriesUri: 'inv:magasin-general', wikidataQid: null }),
          fetchSeriesWorks: async () => [
            {
              title: "L'arrière boutique du magasin général II",
              volumeNumber: null,
              authors: ['Régis Loisel', 'Jean-Louis Tripp'],
              isbn13s: ['9782203348097'],
              publisher: 'Casterman',
              source: 'inventaire'
            }
          ]
        }
      })
    });
    const now = '2026-11-30T16:00:00.000Z';

    // 1. Mémoire de cendres vs Mémoires de cendres (même auteur Philippe Jarbinet) -> même franchise & même série
    const cut1 = graph.resolveOrCreateSeriesCut({
      seriesName: 'Mémoires de cendres',
      bookTitle: 'Héléna',
      volumeNumber: 1,
      isHorsSerie: false,
      isIntegral: false,
      publisher: 'Glénat',
      mainCategory: 'BD',
      authors: ['Philippe Jarbinet'],
      illustrators: ['Philippe Jarbinet'],
      now
    });
    const cut2 = graph.resolveOrCreateSeriesCut({
      seriesName: 'Mémoire de cendres',
      bookTitle: 'Cœur de pierre',
      volumeNumber: 2,
      isHorsSerie: false,
      isIntegral: false,
      publisher: 'Glénat',
      mainCategory: 'BD',
      authors: ['Philippe Jarbinet'],
      illustrators: ['Philippe Jarbinet'],
      now
    });
    expect(cut2.franchise.id).toBe(cut1.franchise.id);
    expect(cut2.series.id).toBe(cut1.series.id);

    // 2. Les Maîtres cartographes : T.2 BD puis T.5 (46p, dessinateur Paul Glaudel) classé Roman par défaut -> même série !
    const mc1 = graph.resolveOrCreateSeriesCut({
      seriesName: 'Les Maîtres cartographes',
      bookTitle: 'Le glyphe du bouffon',
      volumeNumber: 2,
      isHorsSerie: false,
      isIntegral: false,
      publisher: 'Soleil',
      collectionName: 'Soleil de nuit',
      pageCount: 46,
      mainCategory: 'BD',
      authors: ['Christophe Arleston', 'Paul Glaudel'],
      illustrators: ['Paul Glaudel'],
      now
    });
    catalogRepo.upsertBookAutomatic({
      id: 'bk_mc_2',
      workCanonicalId: 'isbn:9782845652514',
      seriesId: mc1.series.id,
      title: 'Le glyphe du bouffon',
      normalizedTitle: 'le glyphe du bouffon',
      volumeNumber: 2,
      volumeLabel: '2',
      sortOrder: 2,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Christophe Arleston', 'Paul Glaudel'],
      scriptwriters: ['Christophe Arleston'],
      illustrators: ['Paul Glaudel'],
      publisher: 'Soleil',
      collectionName: 'Soleil de nuit',
      publishYear: '1993',
      pageCount: 46,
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
    const mc5 = graph.resolveOrCreateSeriesCut({
      seriesName: 'Les Maîtres cartographes',
      bookTitle: 'Le cri du plouillon',
      volumeNumber: 5,
      isHorsSerie: false,
      isIntegral: false,
      publisher: 'Soleil',
      collectionName: 'Les maîtres cartographes',
      pageCount: 46,
      mainCategory: 'Roman',
      authors: ['Christophe Arleston', 'Paul Glaudel'],
      illustrators: ['Paul Glaudel'],
      now
    });
    expect(mc5.series.id).toBe(mc1.series.id);

    // 3. Protection expandSeries : Magasin Général T.2 "Serge" garde son titre et son volume_number = 2
    const mgCut = graph.resolveOrCreateSeriesCut({
      seriesName: 'Magasin Général',
      bookTitle: 'Serge',
      volumeNumber: 2,
      isHorsSerie: false,
      isIntegral: false,
      publisher: 'Casterman',
      mainCategory: 'BD',
      authors: ['Régis Loisel', 'Jean-Louis Tripp'],
      now
    });
    catalogRepo.upsertBookAutomatic({
      id: 'bk_mg_2',
      workCanonicalId: 'isbn:9782203348097',
      seriesId: mgCut.series.id,
      title: 'Serge',
      normalizedTitle: 'serge',
      volumeNumber: 2,
      volumeLabel: '2',
      sortOrder: 2,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Régis Loisel', 'Jean-Louis Tripp'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'Casterman',
      collectionName: null,
      publishYear: '2006',
      pageCount: 151,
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
      isbn13: '9782203348097',
      bookId: 'bk_mg_2',
      publisher: 'Casterman',
      collectionName: null,
      publishYear: '2006',
      pageCount: 151,
      coverKey: null,
      source: 'bnf',
      now
    });

    await graph.expandSeriesByGraph(mgCut.series.id);
    const sergeAfter = catalogRepo.findBookById('bk_mg_2')!;
    expect(sergeAfter.title).toBe('Serge');
    expect(sergeAfter.volume_number).toBe(2);

    db.close();
  });

  it('importe sans collision deux Merlin T.3 (Lambert vs Demare) et rattache en fin d’import une œuvre officielle sans ISBN (Luc Orient pré-1975)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-v2211-'));
    const db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, MIGRATIONS_DIR);
    try {
      const connectors = createNullConnectors({
        bnf: {
          lookupByIsbn: async (isbn13) => {
            if (isbn13 === '9782845653108') {
              return {
                source: 'bnf',
                isbn13,
                title: 'Le Cromm-Cruach',
                seriesName: 'Merlin',
                seriesLinkKind: 'marc_ensemble_460',
                volumeNumber: '3',
                authors: ['Jean-Luc Istin', 'Éric Lambert'],
                scriptwriters: ['Jean-Luc Istin'],
                illustrators: ['Éric Lambert'],
                publisher: 'Soleil',
                publishYear: '2003',
                pageCount: 49,
                language: 'fr',
                rawSubjects: ['Bandes dessinées'],
                contentKind: 'illustrated'
              };
            }
            if (isbn13 === '9782302003408') {
              return {
                source: 'bnf',
                isbn13,
                title: 'Swerg le maudit',
                seriesName: 'Merlin',
                seriesLinkKind: 'marc_ensemble_460',
                volumeNumber: '3',
                authors: ['Jean-Luc Istin', 'Nicolas Demare'],
                scriptwriters: ['Jean-Luc Istin'],
                illustrators: ['Nicolas Demare'],
                publisher: 'Soleil',
                publishYear: '2008',
                pageCount: 45,
                language: 'fr',
                rawSubjects: ['Bandes dessinées'],
                contentKind: 'illustrated'
              };
            }
            return null;
          },
          searchByEnsembleId: async () => [],
          sampleByCollectionName: async () => [],
          searchByTitleAndAuthor: async (title) => {
            if (title.toLowerCase().includes('cromm')) {
              return [
                {
                  source: 'bnf',
                  isbn13: '9782845653108',
                  title: 'Le Cromm-Cruach',
                  seriesName: 'Merlin',
                  volumeNumber: '3',
                  authors: ['Jean-Luc Istin', 'Éric Lambert'],
                  scriptwriters: ['Jean-Luc Istin'],
                  illustrators: ['Éric Lambert'],
                  publisher: 'Soleil',
                  language: 'fr',
                  rawSubjects: ['Bandes dessinées']
                }
              ];
            }
            if (title.toLowerCase().includes('swerg')) {
              return [
                {
                  source: 'bnf',
                  isbn13: '9782302003408',
                  title: 'Swerg le maudit',
                  seriesName: 'Merlin',
                  volumeNumber: '3',
                  authors: ['Jean-Luc Istin', 'Nicolas Demare'],
                  scriptwriters: ['Jean-Luc Istin'],
                  illustrators: ['Nicolas Demare'],
                  publisher: 'Soleil',
                  language: 'fr',
                  rawSubjects: ['Bandes dessinées']
                }
              ];
            }
            return [];
          },
          searchAnywhere: async () => [],
          searchBySeriesName: async () => ({ works: [], discoveredEnsembleIds: [] }),
          searchSeriesVolume: async () => [],
          searchSeriesIntegrals: async () => []
        }
      });

      const ctx = createApp({
        db,
        config: loadServerConfig({
          NODE_ENV: 'test',
          DATA_DIR: tmpDir,
          COVERS_DIR: path.join(tmpDir, 'covers'),
          CRON_ENABLED: 'false'
        }),
        connectors,
        coverFetchImpl: async () => new Response(null, { status: 404 })
      });

      const regRes = await ctx.app.request('/api/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'TestUser',
          email: 'test@example.com',
          password: 'Password123!',
          gdprAccepted: true
        })
      });
      expect(regRes.status).toBe(201);
      const rawCookie = regRes.headers.get('set-cookie') ?? '';
      const cookie = rawCookie.match(/biblio_session=([^;]+)/)![0];

      // 1. Pré-peuple une œuvre officielle sans ISBN dans le Catalogue Central (ex. Luc Orient T.6 pré-1975)
      const now = new Date().toISOString();
      const lucFr = ctx.repos.catalogRepo.createFranchise({
        id: 'fr_luc',
        canonicalName: 'Luc Orient',
        normalizedKey: 'luc orient',
        wikidataQid: null,
        now
      });
      const lucSer = ctx.repos.catalogRepo.createSeries({
        id: 'ser_luc',
        franchiseId: lucFr.id,
        canonicalName: 'Luc Orient',
        normalizedKey: 'luc orient',
        editionSignature: '',
        aliases: [],
        primaryAuthors: ['Greg', 'Eddy Paape'],
        wikidataQid: null,
        bnfEnsembleIds: [],
        now
      });
      ctx.repos.catalogRepo.upsertBookAutomatic({
        id: 'bk_luc_6_graph',
        workCanonicalId: 'inv:luc-orient-6',
        seriesId: lucSer.id,
        title: 'Le secret des 7 lumières',
        normalizedTitle: 'le secret des 7 lumieres',
        volumeNumber: null,
        volumeLabel: null,
        sortOrder: null,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Greg', 'Eddy Paape'],
        scriptwriters: ['Greg'],
        illustrators: ['Eddy Paape'],
        publisher: null,
        collectionName: null,
        publishYear: '1975',
        pageCount: null,
        description: null,
        language: 'fr',
        mainCategory: 'BD',
        subgenres: [],
        coverKey: null,
        wikidataQid: null,
        inventaireUri: 'inv:luc-orient-6',
        sourceOrigin: 'auto',
        now
      });

      // 2. Import simultané : Merlin T.3 (Lambert) + Merlin T.3 (Demare) + Luc Orient T.6 (sans ISBN, rattrapé via graphe officiel)
      const csv =
        'ISBN;Titre;Série;Tome;Auteur;Éditeur\r\n' +
        ';Le Cromm-Cruach;Merlin;3;Istin, Lambert;Soleil\r\n' +
        ';Swerg le maudit;Merlin;3;Istin, Demare;Soleil\r\n' +
        ';Le secret des sept lumières;Luc orient;6;Greg, Paape;Lombard\r\n';

      const impRes = await ctx.app.request('/api/me/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          filename: 'v2211-regression.csv',
          contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
          defaultStatus: 'owned'
        })
      });
      expect(impRes.status).toBe(202);
      const { job } = (await impRes.json()) as { job: { id: string } };

      while (await ctx.worker.processNextJob()) {
        // Exécute collection_import et les expansions éventuelles
      }

      const repRes = await ctx.app.request(`/api/me/imports/${job.id}/report?bucket=all`, {
        headers: { cookie }
      });
      expect(repRes.status).toBe(200);
      const repBody = (await repRes.json()) as {
        report: {
          summary: { certainCount: number; doubtCount: number; failedCount: number };
          items: Array<{
            rowNumber: number;
            bucket: string;
            resolvedBookId: string | null;
            matched: { title: string; volumeNumber: number | null; seriesName: string | null } | null;
          }>;
        };
      };

      expect(repBody.report.summary).toMatchObject({ certainCount: 3, doubtCount: 0, failedCount: 0 });
      const cromm = repBody.report.items.find((i) => i.rowNumber === 2)!;
      const swerg = repBody.report.items.find((i) => i.rowNumber === 3)!;
      const luc6 = repBody.report.items.find((i) => i.rowNumber === 4)!;

      // Les 2 Merlin T.3 sont bien 2 livres DISTINCTS sans écrasement !
      expect(cromm.resolvedBookId).toBeTruthy();
      expect(swerg.resolvedBookId).toBeTruthy();
      expect(cromm.resolvedBookId).not.toBe(swerg.resolvedBookId);
      expect(cromm.matched?.title).toBe('Le Cromm-Cruach');
      expect(swerg.matched?.title).toBe('Swerg le maudit');

      // Luc Orient T.6 pré-1975 sans ISBN est rattaché proprement au livre du graphe avec tome 6 en Couche 3 !
      expect(luc6.resolvedBookId).toBe('bk_luc_6_graph');
      expect(luc6.matched?.volumeNumber).toBe(6);

      ctx.worker.stop();
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

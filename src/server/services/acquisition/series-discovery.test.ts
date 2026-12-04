// src/server/services/acquisition/series-discovery.test.ts
// Tests unitaires Étage 1B (`SeriesDiscoveryService`) & repli conditionnel Wikidata :
// Couvre anti-sur-fragmentation (Astérix), multi-collections (Fables Urban Nomad vs Vertigo Essentiels),
// multi-découpages prose (Dune 6 vs Pocket 7), unitaires vs intégrales (Fondation Folio SF),
// double média même franchise (Nestor Burma Roman vs BD), et avertissement transparent collection non trouvée.

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { applySqlMigrations } from '../../db/migrator';
import { SqliteDatabaseAdapter } from '../../db/sqlite.adapter';
import { CatalogRepository } from '../../repositories/catalog.repo';
import { LibraryRepository } from '../../repositories/library.repo';
import type { BibliographicConnectors, GraphSeriesWork } from '../../connectors/types';
import { createWikidataConnector } from '../../connectors/wikidata.connector';
import type { HttpClient } from '../../connectors/http-client';
import { SeriesDiscoveryService } from './series-discovery.service';

function makeEmptyConnectors(overrides?: Partial<BibliographicConnectors>): BibliographicConnectors {
  return {
    bnf: {
      async lookupByIsbn() { return null; },
      async searchByEnsembleId() { return []; },
      async searchBySeriesName() { return { works: [], discoveredEnsembleIds: [] }; },
      async searchSeriesVolume() { return []; },
      async searchSeriesIntegrals() { return []; },
      async sampleByCollectionName() { return []; },
      async searchByTitleAndAuthor() { return []; },
      async searchAnywhere() { return []; }
    },
    sudoc: { async lookupByIsbn() { return null; } },
    inventaire: {
      async lookupByIsbn() { return null; },
      async fetchSeriesWorks() { return []; },
      async searchByText() { return []; }
    },
    wikidata: {
      async lookupWorkByQid() { return null; },
      async fetchSeriesWorksByQid() { return []; },
      async searchSeriesQids() { return []; }
    },
    googleBooks: { async lookupByIsbn() { return null; } },
    openLibrary: { async lookupByIsbn() { return null; } },
    ...overrides
  };
}

function setupDb() {
  const db = new SqliteDatabaseAdapter(':memory:');
  applySqlMigrations(db, path.resolve(process.cwd(), 'migrations'));
  return {
    db,
    catalogRepo: new CatalogRepository(db),
    libraryRepo: new LibraryRepository(db)
  };
}

describe('Étage 1B — SeriesDiscoveryService (Tableau Comparatif inversé multi-découpages)', () => {
  it('ne court-circuite JAMAIS sur une série locale d’une autre collection (Fables Vertigo vs Urban Nomad) et expose les 2 découpages', async () => {
    const { db, catalogRepo, libraryRepo } = setupDb();
    try {
      const now = new Date().toISOString();
      const series = catalogRepo.createSeries({
        id: 'ser_fables_vertigo',
        franchiseId: null,
        canonicalName: 'Fables',
        normalizedKey: 'fables',
        editionSignature: '',
        aliases: [],
        primaryAuthors: ['Bill Willingham'],
        wikidataQid: null,
        bnfEnsembleIds: [],
        now
      });
      catalogRepo.mergeSeriesMetadataAutomatic(series.id, { isCompleteExpanded: true, now });

      for (let v = 1; v <= 14; v++) {
        catalogRepo.upsertBookAutomatic({
          id: `bk_fv_${v}`,
          workCanonicalId: `w_fv_${v}`,
          title: `Fables`,
          normalizedTitle: 'fables',
          seriesId: series.id,
          volumeNumber: v,
          volumeLabel: String(v),
          sortOrder: v,
          isHorsSerie: false,
          isIntegral: false,
          includedVolumes: [],
          authors: ['Bill Willingham'],
          scriptwriters: ['Bill Willingham'],
          illustrators: ['Mark Buckingham'],
          colorists: [],
          publisher: 'Urban comics',
          collectionName: 'Collection Vertigo essentiels',
          publishYear: '2018',
          pageCount: 256,
          description: null,
          language: 'fr',
          mainCategory: 'Comics',
          subgenres: [],
          wikidataQid: null,
          inventaireUri: null,
          coverKey: null,
          sourceOrigin: 'auto',
          now
        });
      }

      const nomadWorks: GraphSeriesWork[] = Array.from({ length: 10 }, (_, idx) => ({
        title: `Fables`,
        volumeNumber: idx + 1,
        volumeLabel: String(idx + 1),
        sortOrder: idx + 1,
        authors: ['Bill Willingham'],
        isbn13s: [`9791026829${String(idx + 1).padStart(2, '0')}0`],
        publisher: 'Urban Comics',
        collectionName: 'Urban Nomad',
        pageCount: 416,
        contentKind: 'illustrated',
        isIntegral: false,
        source: 'bnf'
      }));

      const connectors = makeEmptyConnectors({
        bnf: {
          ...makeEmptyConnectors().bnf,
          async searchBySeriesName(_name, _author, _max, editionFilter) {
            if (editionFilter?.toLowerCase().includes('urban nomad')) {
              return { works: nomadWorks, discoveredEnsembleIds: [] };
            }
            return { works: [], discoveredEnsembleIds: [] };
          }
        }
      });

      const discovery = new SeriesDiscoveryService({ connectors, catalogRepo, libraryRepo });
      const res = await discovery.discoverSeries({
        seriesName: 'Fables',
        publisher: 'Urban Comics',
        collection: 'Urban Nomad',
        mediaFamily: 'graphic'
      });

      expect(res.skippedExternalNetwork).toBe(false);
      expect(res.verdict).toBe('ambiguous_editions');
      expect(res.warningMessage).toBeNull();
      expect(res.options.length).toBeGreaterThanOrEqual(2);
      // L'option #1 est bien Urban Nomad (10 tomes, 416 p.)
      expect(res.options[0].matchesRequestedEdition).toBe(true);
      expect(res.options[0].collectionName).toBe('Urban Nomad');
      expect(res.options[0].volumes).toHaveLength(10);
      // L'option #2 expose le découpage local Vertigo Essentiels (14 tomes)
      expect(res.options[1].source).toBe('local');
      expect(res.options[1].collectionName).toBe('Collection Vertigo essentiels');
      expect(res.options[1].volumes).toHaveLength(14);
    } finally {
      db.close();
    }
  });

  it('anti-sur-fragmentation : fusionne Astérix Dargaud et Hachette (même découpage, mêmes titres) en 1 seule option', async () => {
    const { db, catalogRepo } = setupDb();
    try {
      const dargaud: GraphSeriesWork[] = [
        {
          title: 'Astérix le Gaulois',
          volumeNumber: 1,
          volumeLabel: '1',
          authors: ['René Goscinny', 'Albert Uderzo'],
          isbn13s: ['9782012101333'],
          publisher: 'Dargaud',
          pageCount: 48,
          bnfEnsembleId: '1001',
          contentKind: 'illustrated',
          source: 'bnf'
        },
        {
          title: 'La Serpe d’or',
          volumeNumber: 2,
          volumeLabel: '2',
          authors: ['René Goscinny', 'Albert Uderzo'],
          isbn13s: ['9782012101340'],
          publisher: 'Dargaud',
          pageCount: 48,
          bnfEnsembleId: '1001',
          contentKind: 'illustrated',
          source: 'bnf'
        }
      ];
      const hachette: GraphSeriesWork[] = [
        {
          title: 'Astérix le Gaulois',
          volumeNumber: 1,
          volumeLabel: '1',
          authors: ['René Goscinny', 'Albert Uderzo'],
          isbn13s: ['9782864971535'],
          publisher: 'Hachette',
          pageCount: 48,
          bnfEnsembleId: '2002',
          contentKind: 'illustrated',
          source: 'bnf'
        },
        {
          title: 'La Serpe d’or',
          volumeNumber: 2,
          volumeLabel: '2',
          authors: ['René Goscinny', 'Albert Uderzo'],
          isbn13s: ['9782864971542'],
          publisher: 'Hachette',
          pageCount: 48,
          bnfEnsembleId: '2002',
          contentKind: 'illustrated',
          source: 'bnf'
        }
      ];

      const connectors = makeEmptyConnectors({
        bnf: {
          ...makeEmptyConnectors().bnf,
          async searchBySeriesName() {
            return { works: [...dargaud, ...hachette], discoveredEnsembleIds: [] };
          }
        }
      });

      const discovery = new SeriesDiscoveryService({ connectors, catalogRepo });
      const res = await discovery.discoverSeries({ seriesName: 'Astérix', mediaFamily: 'graphic' });

      expect(res.verdict).toBe('unambiguous');
      expect(res.options).toHaveLength(1);
      expect(res.options[0].volumes).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it('sépare proprement les tomes unitaires des Intégrales (Fondation : 7 romans unitaires vs 2 Intégrales Folio SF)', async () => {
    const { db, catalogRepo } = setupDb();
    try {
      const wdFondation: GraphSeriesWork[] = [
        { title: 'Prélude à Fondation', volumeNumber: 1, volumeLabel: '1', authors: ['Isaac Asimov'], isbn13s: [], source: 'wikidata' },
        { title: "L'Aube de Fondation", volumeNumber: 2, volumeLabel: '2', authors: ['Isaac Asimov'], isbn13s: [], source: 'wikidata' },
        { title: 'Fondation', volumeNumber: 3, volumeLabel: '3', authors: ['Isaac Asimov'], isbn13s: [], source: 'wikidata' },
        { title: 'Fondation et Empire', volumeNumber: 4, volumeLabel: '4', authors: ['Isaac Asimov'], isbn13s: [], source: 'wikidata' },
        { title: 'Seconde Fondation', volumeNumber: 5, volumeLabel: '5', authors: ['Isaac Asimov'], isbn13s: [], source: 'wikidata' },
        { title: 'Fondation foudroyée', volumeNumber: 6, volumeLabel: '6', authors: ['Isaac Asimov'], isbn13s: [], source: 'wikidata' },
        { title: 'Terre et Fondation', volumeNumber: 7, volumeLabel: '7', authors: ['Isaac Asimov'], isbn13s: [], source: 'wikidata' }
      ];
      const bnfIntegrals: GraphSeriesWork[] = [
        {
          title: 'Le cycle de Fondation Intégrale Tome 1',
          volumeNumber: 1,
          volumeLabel: '1',
          authors: ['Isaac Asimov'],
          isbn13s: ['9782070463619'],
          publisher: 'Gallimard',
          collectionName: 'Folio. Science-fiction',
          isIntegral: true,
          includedVolumes: ['1', '2', '3'],
          contentKind: 'text_only',
          source: 'bnf'
        },
        {
          title: 'Le cycle de Fondation Intégrale Tome 2',
          volumeNumber: 2,
          volumeLabel: '2',
          authors: ['Isaac Asimov'],
          isbn13s: ['9782070463626'],
          publisher: 'Gallimard',
          collectionName: 'Folio. Science-fiction',
          isIntegral: true,
          includedVolumes: ['4', '5', '6', '7'],
          contentKind: 'text_only',
          source: 'bnf'
        }
      ];

      const connectors = makeEmptyConnectors({
        wikidata: {
          ...makeEmptyConnectors().wikidata,
          async searchSeriesQids(_name, _fam, author) {
            return author?.toLowerCase().includes('asimov') ? ['Q271602'] : [];
          },
          async fetchSeriesWorksByQid(qid) {
            return qid === 'Q271602' ? wdFondation : [];
          }
        },
        bnf: {
          ...makeEmptyConnectors().bnf,
          async searchBySeriesName() {
            return { works: bnfIntegrals, discoveredEnsembleIds: [] };
          }
        }
      });

      const discovery = new SeriesDiscoveryService({ connectors, catalogRepo });
      const res = await discovery.discoverSeries({
        seriesName: 'Fondation',
        author: 'Asimov',
        mediaFamily: 'prose'
      });

      expect(res.verdict).toBe('ambiguous_editions');
      expect(res.options).toHaveLength(2);
      // Option #1 : 7 romans unitaires avec sampleTitles lisibles
      expect(res.options[0].isIntegralGroup).toBe(false);
      expect(res.options[0].volumes).toHaveLength(7);
      expect(res.options[0].sampleTitles?.[0]).toContain('Prélude à Fondation');
      // Option #2 : 2 Intégrales Folio SF séparées
      expect(res.options[1].isIntegralGroup).toBe(true);
      expect(res.options[1].volumes).toHaveLength(2);
      expect(res.options[1].volumes[0].isbn13).toBe('9782070463619');
    } finally {
      db.close();
    }
  });

  it('sépare les découpages divergents en romans (Dune 6 tomes originaux vs Pocket 7 tomes) et avertit si collection introuvable', async () => {
    const { db, catalogRepo } = setupDb();
    try {
      const wdDune6: GraphSeriesWork[] = [
        { title: 'Dune', volumeNumber: 1, volumeLabel: '1', authors: ['Frank Herbert'], isbn13s: [], source: 'wikidata' },
        { title: 'Le Messie de Dune', volumeNumber: 2, volumeLabel: '2', authors: ['Frank Herbert'], isbn13s: [], source: 'wikidata' },
        { title: 'Les Enfants de Dune', volumeNumber: 3, volumeLabel: '3', authors: ['Frank Herbert'], isbn13s: [], source: 'wikidata' },
        { title: "L'Empereur-Dieu de Dune", volumeNumber: 4, volumeLabel: '4', authors: ['Frank Herbert'], isbn13s: [], source: 'wikidata' },
        { title: 'Les Hérétiques de Dune', volumeNumber: 5, volumeLabel: '5', authors: ['Frank Herbert'], isbn13s: [], source: 'wikidata' },
        { title: 'La Maison des mères', volumeNumber: 6, volumeLabel: '6', authors: ['Frank Herbert'], isbn13s: [], source: 'wikidata' }
      ];
      const bnfPocket7: GraphSeriesWork[] = [
        { title: 'Dune, tome 1', volumeNumber: 1, volumeLabel: '1', authors: ['Frank Herbert'], isbn13s: ['9782266155489'], publisher: 'Pocket', collectionName: 'Pocket Science-fiction', contentKind: 'text_only', source: 'bnf' },
        { title: 'Dune, tome 2', volumeNumber: 2, volumeLabel: '2', authors: ['Frank Herbert'], isbn13s: ['9782266155496'], publisher: 'Pocket', collectionName: 'Pocket Science-fiction', contentKind: 'text_only', source: 'bnf' },
        { title: 'Le Messie de Dune', volumeNumber: 3, volumeLabel: '3', authors: ['Frank Herbert'], isbn13s: ['9782266155502'], publisher: 'Pocket', collectionName: 'Pocket Science-fiction', contentKind: 'text_only', source: 'bnf' },
        { title: 'Les Enfants de Dune', volumeNumber: 4, volumeLabel: '4', authors: ['Frank Herbert'], isbn13s: ['9782266155519'], publisher: 'Pocket', collectionName: 'Pocket Science-fiction', contentKind: 'text_only', source: 'bnf' },
        { title: "L'Empereur-Dieu de Dune", volumeNumber: 5, volumeLabel: '5', authors: ['Frank Herbert'], isbn13s: ['9782266155526'], publisher: 'Pocket', collectionName: 'Pocket Science-fiction', contentKind: 'text_only', source: 'bnf' },
        { title: 'Les Hérétiques de Dune', volumeNumber: 6, volumeLabel: '6', authors: ['Frank Herbert'], isbn13s: ['9782266155533'], publisher: 'Pocket', collectionName: 'Pocket Science-fiction', contentKind: 'text_only', source: 'bnf' },
        { title: 'La Maison des mères', volumeNumber: 7, volumeLabel: '7', authors: ['Frank Herbert'], isbn13s: ['9782266155540'], publisher: 'Pocket', collectionName: 'Pocket Science-fiction', contentKind: 'text_only', source: 'bnf' }
      ];

      const connectors = makeEmptyConnectors({
        wikidata: {
          ...makeEmptyConnectors().wikidata,
          async searchSeriesQids() { return ['Q190192']; },
          async fetchSeriesWorksByQid() { return wdDune6; }
        },
        bnf: {
          ...makeEmptyConnectors().bnf,
          async searchBySeriesName(_s, _a, _m, editionFilter) {
            return editionFilter?.toLowerCase().includes('pocket')
              ? { works: bnfPocket7, discoveredEnsembleIds: [] }
              : { works: [], discoveredEnsembleIds: [] };
          }
        }
      });

      const discovery = new SeriesDiscoveryService({ connectors, catalogRepo });
      const resPocket = await discovery.discoverSeries({
        seriesName: 'Dune',
        publisher: 'Pocket',
        mediaFamily: 'prose'
      });

      expect(resPocket.verdict).toBe('ambiguous_editions');
      expect(resPocket.options).toHaveLength(2);
      expect(resPocket.options[0].volumes).toHaveLength(7);
      expect(resPocket.options[0].matchesRequestedEdition).toBe(true);
      expect(resPocket.options[1].volumes).toHaveLength(6);

      // Si une collection introuvable est demandée -> avertissement transparent
      const resUnknownCol = await discovery.discoverSeries({
        seriesName: 'Dune',
        collection: 'Collection Fantôme Inexistante',
        mediaFamily: 'prose'
      });
      expect(resUnknownCol.verdict).toBe('ambiguous_editions');
      expect(resUnknownCol.warningMessage).toContain('Collection Fantôme Inexistante');
    } finally {
      db.close();
    }
  });

  it('repli conditionnel Wikidata searchSeriesQids : trouve "Cycle de Fondation" quand la requête brute "Fondation" ne renvoie que des associations', async () => {
    const queried: string[] = [];
    const mockHttp = {
      async fetchJson<T>(opts: { url: string }): Promise<T | null> {
        const u = new URL(opts.url);
        const search = u.searchParams.get('search') || '';
        queried.push(search);
        if (search === 'Fondation') {
          return {
            search: [
              { id: 'Q157031', label: 'fondation', description: 'type de personne morale à but non lucratif' },
              { id: 'Q3075438', label: 'Fondation de France', description: 'organisme philanthropique français' }
            ]
          } as T;
        }
        if (search === 'Fondation Asimov' || search === 'Cycle de Fondation') {
          return {
            search: [
              { id: 'Q271602', label: 'Cycle de Fondation', description: 'cycle littéraire de science-fiction écrit par Isaac Asimov' }
            ]
          } as T;
        }
        return { search: [] } as T;
      }
    } as unknown as HttpClient;

    const wd = createWikidataConnector(mockHttp);
    const qids = await wd.searchSeriesQids!('Fondation', 'prose', 'Asimov');

    expect(qids[0]).toBe('Q271602');
    expect(queried).toContain('Fondation');
    expect(queried.some((q) => q === 'Fondation Asimov' || q === 'Cycle de Fondation')).toBe(true);
  });

  it('matching tous-jetons ("Urban Nomad" -> BnF "Urban comics nomad") et filtrage d’un manuel étranger isolé (Monster Deluxe)', async () => {
    const { db, catalogRepo } = setupDb();
    try {
      const fablesNomad: GraphSeriesWork[] = [1, 2, 3].map((n) => ({
        title: 'Fables',
        volumeNumber: n,
        volumeLabel: String(n),
        authors: ['Bill Willingham'],
        isbn13s: [`97910268202${n}0`],
        publisher: 'Urban comics',
        collectionName: 'Urban comics nomad',
        pageCount: 380,
        contentKind: 'illustrated',
        isIntegral: false,
        source: 'bnf'
      }));
      const monsterKana: GraphSeriesWork[] = [1, 2, 3, 4].map((n) => ({
        title: `Monster`,
        volumeNumber: n,
        volumeLabel: String(n),
        authors: ['Naoki Urasawa'],
        isbn13s: [`97828712936${n}8`],
        publisher: 'Kana',
        collectionName: 'Big Kana',
        pageCount: 208,
        contentKind: 'illustrated',
        isIntegral: false,
        source: 'bnf'
      }));

      const connectors = makeEmptyConnectors({
        bnf: {
          ...makeEmptyConnectors().bnf,
          async searchBySeriesName(seriesName, _author, _max, editionFilter) {
            if (seriesName === 'Fables' && editionFilter?.toLowerCase().includes('urban nomad')) {
              return { works: fablesNomad, discoveredEnsembleIds: [] };
            }
            if (seriesName === 'Monster' && !editionFilter) {
              return { works: monsterKana, discoveredEnsembleIds: [] };
            }
            return { works: [], discoveredEnsembleIds: [] };
          },
          async searchAnywhere(q) {
            if (q.toLowerCase().includes('monster deluxe')) {
              return [
                {
                  source: 'bnf',
                  isbn13: '9783906803821',
                  title: 'The supreme deluxe essential Monster Chetwynd handbook',
                  authors: ['Monster Chetwynd'],
                  scriptwriters: [],
                  illustrators: [],
                  publisher: 'Edition Patrick Frey',
                  collectionName: 'Deluxe',
                  language: 'eng',
                  rawSubjects: []
                }
              ];
            }
            return [];
          }
        }
      });

      const discovery = new SeriesDiscoveryService({ connectors, catalogRepo });

      // 1. "Urban Nomad" doit matcher "Urban comics nomad" sans warning
      const fablesRes = await discovery.discoverSeries({
        seriesName: 'Fables',
        collection: 'Urban Nomad',
        mediaFamily: 'graphic'
      });
      expect(fablesRes.warningMessage).toBeNull();
      expect(fablesRes.options[0].matchesRequestedEdition).toBe(true);
      expect(fablesRes.options[0].collectionName).toBe('Urban comics nomad');

      // 2. Sur Monster Deluxe (Naoki Urasawa), le manuel anglais suisse 1 tome est filtré (langue + auteur + stub 1 tome)
      const monsterRes = await discovery.discoverSeries({
        seriesName: 'Monster',
        author: 'Naoki Urasawa',
        collection: 'Deluxe',
        mediaFamily: 'graphic'
      });
      expect(monsterRes.options.some((o) => o.publisher === 'Edition Patrick Frey')).toBe(false);
      expect(monsterRes.options[0].publisher).toBe('Kana');
    } finally {
      db.close();
    }
  });

  it('étape 4B : replie en 1 seul choix les rééditions au découpage strictement identique (ex. Le Lombard vs France Loisirs) sans demande d’éditeur', async () => {
    const { db, catalogRepo } = setupDb();
    try {
      const now = new Date().toISOString();
      const s1 = catalogRepo.createSeries({
        id: 'ser_thorgal_lombard',
        franchiseId: null,
        canonicalName: 'Thorgal',
        normalizedKey: 'thorgal',
        editionSignature: '',
        aliases: [],
        primaryAuthors: ['Jean Van Hamme', 'Grzegorz Rosinski'],
        wikidataQid: null,
        bnfEnsembleIds: [],
        now
      });
      // Série locale non encore complètement étendue -> BnF est interrogé et renvoie aussi la réédition club au découpage identique
      catalogRepo.mergeSeriesMetadataAutomatic(s1.id, { isCompleteExpanded: false, now });

      const titles = ['La Magicienne trahie', 'L’Île des mers gelées', 'Les Trois Vieillards du pays d’Aran'];
      for (let i = 0; i < titles.length; i++) {
        catalogRepo.upsertBookAutomatic({
          id: `bk_th_${i + 1}`,
          workCanonicalId: `w_th_${i + 1}`,
          title: titles[i],
          normalizedTitle: titles[i].toLowerCase(),
          seriesId: s1.id,
          volumeNumber: i + 1,
          volumeLabel: String(i + 1),
          sortOrder: i + 1,
          isHorsSerie: false,
          isIntegral: false,
          includedVolumes: [],
          authors: ['Jean Van Hamme', 'Grzegorz Rosinski'],
          scriptwriters: ['Jean Van Hamme'],
          illustrators: ['Grzegorz Rosinski'],
          colorists: [],
          publisher: 'Le Lombard',
          collectionName: null,
          publishYear: '1980',
          pageCount: 48,
          description: null,
          language: 'fr',
          mainCategory: 'BD',
          subgenres: [],
          wikidataQid: null,
          inventaireUri: null,
          coverKey: null,
          sourceOrigin: 'auto',
          now
        });
      }

      // Deuxième découpage strictement identique chez un club (France Loisirs, collection Club, 48 p., mêmes 3 tomes)
      const clubWorks: GraphSeriesWork[] = titles.map((t, idx) => ({
        title: t,
        volumeNumber: idx + 1,
        volumeLabel: String(idx + 1),
        sortOrder: idx + 1,
        authors: ['Jean Van Hamme', 'Grzegorz Rosinski'],
        isbn13s: [`97827242000${idx + 1}1`],
        publisher: 'France Loisirs',
        collectionName: 'Club France Loisirs',
        pageCount: 48,
        contentKind: 'illustrated',
        isIntegral: false,
        source: 'bnf'
      }));

      const connectors = makeEmptyConnectors({
        bnf: {
          ...makeEmptyConnectors().bnf,
          async searchBySeriesName() {
            return { works: clubWorks, discoveredEnsembleIds: [] };
          }
        }
      });

      const discovery = new SeriesDiscoveryService({ connectors, catalogRepo });
      const res = await discovery.discoverSeries({
        seriesName: 'Thorgal',
        mediaFamily: 'graphic'
      });

      // Même découpage éditorial -> 1 seule option (pas de sélecteur d'édition superflu en UI)
      expect(res.options).toHaveLength(1);
      expect(res.verdict).toBe('unambiguous');
      expect(res.options[0].publisher).toBe('Le Lombard');
      expect(res.options[0].volumes).toHaveLength(3);
      // Les ISBN manquants ont bien été enrichis depuis le doublon fusionné
      expect(res.options[0].volumes[0].isbn13).toBe('9782724200011');
    } finally {
      db.close();
    }
  });

  it('court-circuite sur la série locale malgré une variante singulier/pluriel et priorise le tome possédé en cas de doublon T.1 (Méta-Barons)', async () => {
    const { db, catalogRepo, libraryRepo } = setupDb();
    try {
      const now = new Date().toISOString();
      db.run(
        `INSERT INTO users (id, username, email, password_hash, is_admin, gdpr_accepted_at, created_at, updated_at)
         VALUES ('usr_mb', 'MbUser', 'mb@test.fr', 'hash', 0, ?, ?, ?)`,
        [now, now, now]
      );
      db.run(
        `INSERT INTO libraries (id, name, owner_user_id, family_invite_code, friend_share_token, created_at, updated_at)
         VALUES ('lib_test_mb', 'Foyer Test', 'usr_mb', 'INVMB', 'SHRMB', ?, ?)`,
        [now, now]
      );

      const series = catalogRepo.createSeries({
        id: 'ser_meta_barons',
        franchiseId: null,
        canonicalName: 'La caste des Méta-Barons',
        normalizedKey: 'la caste des meta barons',
        editionSignature: '',
        aliases: [],
        primaryAuthors: ['Alejandro Jodorowsky', 'Juan Giménez'],
        wikidataQid: 'Q1214806',
        bnfEnsembleIds: [],
        now
      });
      catalogRepo.mergeSeriesMetadataAutomatic(series.id, { isCompleteExpanded: true, now });

      // Insérer les clés de couvertures factices (contrainte FK books.cover_key -> covers.cover_key)
      for (const covKey of ['cov_mb_1_gen', 'cov_mb_1_owned', 'cov_mb_2', 'cov_mb_3', 'cov_mb_4', 'cov_mb_5', 'cov_mb_6']) {
        catalogRepo.upsertCover({
          cover_key: covKey,
          file_path: `${covKey}.webp`,
          source_url: null,
          mime_type: 'image/webp',
          byte_size: 1024,
          sha256: `sha_${covKey}`,
          created_at: now,
          last_referenced_at: now
        });
      }

      // Doublon T.1 générique non possédé (trié AVANT "Othon" par ordre alphabétique : "L" < "O")
      catalogRepo.upsertBookAutomatic({
        id: 'bk_mb_t1_generic',
        workCanonicalId: 'w_mb_1_gen',
        title: 'La caste des Méta-Barons',
        normalizedTitle: 'la caste des meta barons',
        seriesId: series.id,
        volumeNumber: 1,
        volumeLabel: '1',
        sortOrder: 1,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Alejandro Jodorowsky', 'Juan Giménez'],
        scriptwriters: [],
        illustrators: [],
        colorists: [],
        publisher: 'Les Humanoïdes associés',
        collectionName: null,
        publishYear: '1992',
        pageCount: 64,
        description: null,
        language: 'fr',
        mainCategory: 'BD',
        subgenres: [],
        wikidataQid: null,
        inventaireUri: null,
        coverKey: 'cov_mb_1_gen',
        sourceOrigin: 'auto',
        now
      });

      // Vrai T.1 distinctif POSSÉDÉ par le foyer
      catalogRepo.upsertBookAutomatic({
        id: 'bk_mb_t1_owned',
        workCanonicalId: 'w_mb_1_owned',
        title: 'Othon le trisaïeul',
        normalizedTitle: 'othon le trisaieul',
        seriesId: series.id,
        volumeNumber: 1,
        volumeLabel: '1',
        sortOrder: 1,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Alejandro Jodorowsky', 'Juan Giménez'],
        scriptwriters: [],
        illustrators: [],
        colorists: [],
        publisher: 'Les Humanoïdes associés',
        collectionName: null,
        publishYear: '1992',
        pageCount: 64,
        description: null,
        language: 'fr',
        mainCategory: 'BD',
        subgenres: [],
        wikidataQid: null,
        inventaireUri: null,
        coverKey: 'cov_mb_1_owned',
        sourceOrigin: 'auto',
        now
      });

      libraryRepo.upsertLibraryBookStatus({
        libraryId: 'lib_test_mb',
        bookId: 'bk_mb_t1_owned',
        status: 'owned',
        now
      });

      for (let v = 2; v <= 6; v++) {
        catalogRepo.upsertBookAutomatic({
          id: `bk_mb_t${v}`,
          workCanonicalId: `w_mb_${v}`,
          title: `Tome distinctif ${v}`,
          normalizedTitle: `tome distinctif ${v}`,
          seriesId: series.id,
          volumeNumber: v,
          volumeLabel: String(v),
          sortOrder: v,
          isHorsSerie: false,
          isIntegral: false,
          includedVolumes: [],
          authors: ['Alejandro Jodorowsky', 'Juan Giménez'],
          scriptwriters: [],
          illustrators: [],
          colorists: [],
          publisher: 'Les Humanoïdes associés',
          collectionName: null,
          publishYear: String(1992 + v),
          pageCount: 64,
          description: null,
          language: 'fr',
          mainCategory: 'BD',
          subgenres: [],
          wikidataQid: null,
          inventaireUri: null,
          coverKey: `cov_mb_${v}`,
          sourceOrigin: 'auto',
          now
        });
      }

      let externalCalled = false;
      const connectors = makeEmptyConnectors({
        wikidata: {
          ...makeEmptyConnectors().wikidata,
          async searchSeriesQids() {
            externalCalled = true;
            return ['Q1214806'];
          }
        }
      });

      const discovery = new SeriesDiscoveryService({ connectors, catalogRepo, libraryRepo });
      const res = await discovery.discoverSeries({
        seriesName: 'La caste des meta baron',
        libraryId: 'lib_test_mb'
      });

      expect(res.skippedExternalNetwork).toBe(true);
      expect(externalCalled).toBe(false);
      expect(res.options).toHaveLength(1);
      expect(res.options[0].seriesId).toBe('ser_meta_barons');
      const t1 = res.options[0].volumes.find((v) => v.volumeNumber === 1);
      expect(t1?.bookId).toBe('bk_mb_t1_owned');
      expect(t1?.title).toBe('Othon le trisaïeul');
      expect(t1?.alreadyStatus).toBe('owned');
      expect(t1?.coverUrl).toBe('/api/covers/cov_mb_1_owned');
    } finally {
      db.close();
    }
  });

  it('ne classe pas en prose un squelette Wikidata sans métadonnées et réconcilie ses tomes avec les BD locales', async () => {
    const { db, catalogRepo, libraryRepo } = setupDb();
    try {
      const now = new Date().toISOString();
      db.run(
        `INSERT INTO users (id, username, email, password_hash, is_admin, gdpr_accepted_at, created_at, updated_at)
         VALUES ('usr_wd', 'WdUser', 'wd@test.fr', 'hash', 0, ?, ?, ?)`,
        [now, now, now]
      );
      db.run(
        `INSERT INTO libraries (id, name, owner_user_id, family_invite_code, friend_share_token, created_at, updated_at)
         VALUES ('lib_test_wd', 'Foyer WD', 'usr_wd', 'INVWD', 'SHRWD', ?, ?)`,
        [now, now]
      );

      const series = catalogRepo.createSeries({
        id: 'ser_mb_partial',
        franchiseId: null,
        canonicalName: 'La caste des Méta-Barons',
        normalizedKey: 'la caste des meta barons',
        editionSignature: '',
        aliases: [],
        primaryAuthors: ['Alejandro Jodorowsky'],
        wikidataQid: null,
        bnfEnsembleIds: [],
        now
      });
      catalogRepo.upsertCover({
        cover_key: 'cov_othon_local',
        file_path: 'cov_othon_local.webp',
        source_url: null,
        mime_type: 'image/webp',
        byte_size: 1024,
        sha256: 'sha_cov_othon_local',
        created_at: now,
        last_referenced_at: now
      });

      // Série locale volontairement non étendue (1 seul tome) -> force l'interrogation Wikidata
      catalogRepo.upsertBookAutomatic({
        id: 'bk_mb_local_1',
        workCanonicalId: 'w_mb_loc_1',
        title: 'Othon le trisaïeul',
        normalizedTitle: 'othon le trisaieul',
        seriesId: series.id,
        volumeNumber: 1,
        volumeLabel: '1',
        sortOrder: 1,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Alejandro Jodorowsky'],
        scriptwriters: [],
        illustrators: [],
        colorists: [],
        publisher: 'Les Humanoïdes associés',
        collectionName: null,
        publishYear: '1992',
        pageCount: 64,
        description: null,
        language: 'fr',
        mainCategory: 'BD',
        subgenres: [],
        wikidataQid: null,
        inventaireUri: null,
        coverKey: 'cov_othon_local',
        sourceOrigin: 'auto',
        now
      });
      libraryRepo.upsertLibraryBookStatus({
        libraryId: 'lib_test_wd',
        bookId: 'bk_mb_local_1',
        status: 'owned',
        now
      });

      const wdWorks: GraphSeriesWork[] = [
        { title: 'Othon le trisaïeul', volumeNumber: 1, volumeLabel: '1', authors: [], isbn13s: [], source: 'wikidata' },
        { title: 'Honorata la trisaïeule', volumeNumber: 2, volumeLabel: '2', authors: [], isbn13s: [], source: 'wikidata' },
        { title: 'Aghnar le bisaïeul', volumeNumber: 3, volumeLabel: '3', authors: [], isbn13s: [], source: 'wikidata' }
      ];

      const connectors = makeEmptyConnectors({
        wikidata: {
          ...makeEmptyConnectors().wikidata,
          async searchSeriesQids() {
            return ['Q1214806'];
          },
          async fetchSeriesWorksByQid() {
            return wdWorks;
          }
        }
      });

      const discovery = new SeriesDiscoveryService({ connectors, catalogRepo, libraryRepo });
      const res = await discovery.discoverSeries({
        seriesName: 'La caste des Méta-Barons',
        libraryId: 'lib_test_wd'
      });

      const wdOpt = res.options.find((o) => o.source === 'wikidata');
      expect(wdOpt).toBeDefined();
      expect(wdOpt!.mediaFamily).toBe('neutral');
      const t1 = wdOpt!.volumes.find((v) => v.volumeNumber === 1);
      expect(t1?.bookId).toBe('bk_mb_local_1');
      expect(t1?.alreadyStatus).toBe('owned');
      expect(t1?.coverUrl).toBe('/api/covers/cov_othon_local');
    } finally {
      db.close();
    }
  });

  it('priorise l’ISBN de l’édition la plus récente et expose les anciens ISBNs dans fallbackIsbns (Valérian)', async () => {
    const { db, catalogRepo } = setupDb();
    try {
      const bnfWorks: GraphSeriesWork[] = [
        {
          title: 'La Cité des eaux mouvantes',
          volumeNumber: 1,
          volumeLabel: '1',
          authors: ['Pierre Christin', 'Jean-Claude Mézières'],
          isbn13s: ['9782205031508'],
          publisher: 'Dargaud',
          publishYear: '1985',
          pageCount: 48,
          contentKind: 'illustrated',
          isIntegral: false,
          source: 'bnf'
        },
        {
          title: 'La Cité des eaux mouvantes',
          volumeNumber: 1,
          volumeLabel: '1',
          authors: ['Pierre Christin', 'Jean-Claude Mézières'],
          isbn13s: ['9782205067583'],
          publisher: 'Dargaud',
          publishYear: '2011',
          pageCount: 48,
          contentKind: 'illustrated',
          isIntegral: false,
          source: 'bnf'
        },
        {
          title: 'La Cité des eaux mouvantes',
          volumeNumber: 1,
          volumeLabel: '1',
          authors: ['Pierre Christin', 'Jean-Claude Mézières'],
          isbn13s: ['9782266022248'],
          publisher: 'Dargaud',
          publishYear: '1989',
          pageCount: 48,
          contentKind: 'illustrated',
          isIntegral: false,
          source: 'bnf'
        },
        {
          title: 'L’Empire des mille planètes',
          volumeNumber: 2,
          volumeLabel: '2',
          authors: ['Pierre Christin', 'Jean-Claude Mézières'],
          isbn13s: ['9782205046229'],
          publisher: 'Dargaud',
          publishYear: '2000',
          pageCount: 48,
          contentKind: 'illustrated',
          isIntegral: false,
          source: 'bnf'
        }
      ];

      const connectors = makeEmptyConnectors({
        bnf: {
          ...makeEmptyConnectors().bnf,
          async searchBySeriesName() {
            return { works: bnfWorks, discoveredEnsembleIds: [] };
          }
        }
      });

      const discovery = new SeriesDiscoveryService({ connectors, catalogRepo });
      const res = await discovery.discoverSeries({ seriesName: 'Valérian' });

      expect(res.options).toHaveLength(1);
      const t1 = res.options[0].volumes.find((v) => v.volumeNumber === 1);
      expect(t1?.isbn13).toBe('9782205067583');
      expect(t1?.fallbackIsbns).toEqual(['9782266022248', '9782205031508']);
    } finally {
      db.close();
    }
  });
});

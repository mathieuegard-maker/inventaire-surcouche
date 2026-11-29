// src/server/services/acquisition/text-book-resolver.test.ts
// Tests unitaires de l'Étage 1A unifié (`TextBookResolverService`) :
// vérifie le court-circuit local strict sur collection, la séparation Intégrale vs Tome unitaire,
// la prise en charge native de `mediaHint` et `collection`, et les verdicts d'arbitrage.

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { applySqlMigrations } from '../../db/migrator';
import { SqliteDatabaseAdapter } from '../../db/sqlite.adapter';
import { CatalogRepository } from '../../repositories/catalog.repo';
import type { BibliographicConnectors } from '../../connectors/types';
import { TextBookResolverService } from './text-book-resolver.service';

function makeConnectors(overrides?: Partial<BibliographicConnectors>): BibliographicConnectors {
  return {
    bnf: {
      async lookupByIsbn() { return null; },
      async searchByEnsembleId() { return []; },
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

describe('Étage 1A — TextBookResolverService (moteur texte -> ISBN unifié)', () => {
  it('sépare une notice titrée "Intégrale" (même sans isIntegralHint) d’un tome unitaire et favorise l’unitaire', async () => {
    const db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, path.resolve(process.cwd(), 'migrations'));
    try {
      const catalogRepo = new CatalogRepository(db);
      const connectors = makeConnectors({
        bnf: {
          ...makeConnectors().bnf,
          async searchByTitleAndAuthor() {
            return [
              {
                source: 'bnf',
                isbn13: '9782070463619',
                title: 'Le cycle de Fondation Intégrale Tome 1',
                seriesName: 'Fondation',
                volumeNumber: '1',
                authors: ['Isaac Asimov'],
                scriptwriters: [],
                illustrators: [],
                publisher: 'Gallimard',
                collectionName: 'Folio. Science-fiction',
                language: 'fr',
                rawSubjects: [],
                isIntegralHint: false // volontairement absent (comme une notice Inventaire)
              },
              {
                source: 'bnf',
                isbn13: '9782070360536',
                title: 'Fondation',
                seriesName: 'Fondation',
                volumeNumber: '1',
                authors: ['Isaac Asimov'],
                scriptwriters: [],
                illustrators: [],
                publisher: 'Gallimard',
                collectionName: 'Folio. Science-fiction',
                language: 'fr',
                rawSubjects: []
              }
            ];
          }
        }
      });

      const resolver = new TextBookResolverService({ connectors, catalogRepo });
      const res = await resolver.resolve({
        title: 'Fondation',
        author: 'Asimov',
        mediaHint: 'Roman',
        skipCoverHydration: true
      });

      expect(res.options).toHaveLength(2);
      expect(res.options[0].isbn13).toBe('9782070360536');
      expect(res.options[0].isIntegral).toBe(false);
      expect(res.options[1].isbn13).toBe('9782070463619');
      expect(res.options[1].isIntegral).toBe(true);
    } finally {
      db.close();
    }
  });

  it('ne court-circuite PAS sur un livre local quand l’utilisateur demande explicitement une autre collection', async () => {
    const db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, path.resolve(process.cwd(), 'migrations'));
    try {
      const catalogRepo = new CatalogRepository(db);
      const now = new Date().toISOString();
      const series = catalogRepo.createSeries({
        id: 'ser_fables',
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
      const localBook = catalogRepo.upsertBookAutomatic({
        id: 'bk_fables_1',
        workCanonicalId: 'w_fables_1',
        title: 'Fables',
        normalizedTitle: 'fables',
        seriesId: series.id,
        volumeNumber: 1,
        volumeLabel: '1',
        sortOrder: 1,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Bill Willingham'],
        scriptwriters: [],
        illustrators: [],
        colorists: [],
        publisher: 'Urban Comics',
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
      catalogRepo.upsertBookEdition({
        isbn13: '9791026813910',
        bookId: localBook.id,
        publisher: 'Urban Comics',
        collectionName: 'Collection Vertigo essentiels',
        publishYear: '2018',
        pageCount: 256,
        coverKey: null,
        source: 'bnf',
        now
      });

      let anywhereCalled = false;
      const connectors = makeConnectors({
        bnf: {
          ...makeConnectors().bnf,
          async searchAnywhere(q) {
            if (q.toLowerCase().includes('urban nomad')) {
              anywhereCalled = true;
              return [
                {
                  source: 'bnf',
                  isbn13: '9791026829010',
                  title: 'Fables',
                  seriesName: 'Fables',
                  volumeNumber: '1',
                  authors: ['Bill Willingham'],
                  scriptwriters: [],
                  illustrators: [],
                  publisher: 'Urban Comics',
                  collectionName: 'Urban Nomad',
                  language: 'fr',
                  rawSubjects: ['Comics']
                }
              ];
            }
            return [];
          }
        }
      });

      const resolver = new TextBookResolverService({ connectors, catalogRepo });
      const res = await resolver.resolve({
        title: 'Fables',
        series: 'Fables',
        volumeNumber: '1',
        publisher: 'Urban Comics',
        collection: 'Urban Nomad',
        mediaHint: 'Comics',
        skipCoverHydration: true
      });

      expect(res.skippedExternalNetwork).toBe(false);
      expect(anywhereCalled).toBe(true);
      expect(res.options[0].isbn13).toBe('9791026829010');
      expect(res.options[0].collectionName).toBe('Urban Nomad');
    } finally {
      db.close();
    }
  });
});

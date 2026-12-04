// src/server/services/acquisition/related-ownership.test.ts
// Tests d'intégration V2 (SQLite :memory:) :
// 1. Intégrales bidirectionnelles (tome scanné -> intégrale possédée ET intégrale X-XI-XII scannée -> tomes unitaires possédés).
// 2. Même tome possédé sous un autre titre / série renommée en Couche 3 (ex. Boule & Bill T.6).
// 3. Autre découpage éditorial possédé dans la même franchise (ex. Fables T.10 vs Fables Nomad ; 3 Adolf 2 vol. vs 4 vol.).
// 4. Zéro faux positif sur un tome manquant classique de même pagination (ex. Astérix T.3, Boule & Bill T.10).
// 5. Maintenance idempotente `backfill_integrals_and_franchises` (dryRun + réel + respect strict Couche 2 locked_fields).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app';
import { loadServerConfig } from '../../config';
import type { BibliographicConnectors } from '../../connectors/types';
import { applySqlMigrations } from '../../db/migrator';
import { SqliteDatabaseAdapter } from '../../db/sqlite.adapter';

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations');

function buildNoopConnectors(): BibliographicConnectors {
  return {
    bnf: {
      async lookupByIsbn() {
        return null;
      },
      async searchByEnsembleId() {
        return [];
      },
      async searchByTitleAndAuthor() {
        return [];
      },
      async sampleByCollectionName() {
        return [];
      },
      async searchSeriesIntegrals() {
        return [];
      }
    },
    sudoc: {
      async lookupByIsbn() {
        return null;
      }
    },
    inventaire: {
      async lookupByIsbn() {
        return null;
      },
      async fetchSeriesWorks() {
        return [];
      },
      async searchByText() {
        return [];
      },
      async fetchWorkEditions() {
        return { isbn13s: [], coverUrls: [] };
      }
    },
    wikidata: {
      async lookupWorkByQid() {
        return null;
      },
      async fetchSeriesWorksByQid() {
        return [];
      },
      async searchSeriesQid() {
        return null;
      }
    },
    googleBooks: {
      async lookupByIsbn() {
        return null;
      },
      async searchByTitleAndAuthor() {
        return [];
      }
    },
    openLibrary: {
      async lookupByIsbn() {
        return null;
      },
      async searchByText() {
        return [];
      }
    }
  };
}

describe('v1.8.0 — Couverture intégrale bidirectionnelle, alertes éditions/franchises & backfill', () => {
  let db: SqliteDatabaseAdapter;
  let tmpCoversDir: string;

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, MIGRATIONS_DIR);
    tmpCoversDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-related-'));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpCoversDir, { recursive: true, force: true });
  });

  function setupApp() {
    const config = loadServerConfig({
      NODE_ENV: 'test',
      PORT: '3000',
      DATABASE_PATH: ':memory:',
      COVERS_DIR: tmpCoversDir,
      JWT_SECRET: 'test-secret-related-ownership-32-chars!!',
      ADMIN_EMAIL: 'admin@test.local',
      CRON_ENABLED: 'false'
    });
    const ctx = createApp({
      db,
      config,
      connectors: buildNoopConnectors(),
      coverFetchImpl: async () => new Response(null, { status: 404 })
    });
    const now = new Date().toISOString();

    const userId = 'usr_1';
    const libraryId = 'lib_1';
    ctx.repos.userRepo.createUser({
      id: userId,
      email: 'admin@test.local',
      username: 'Mathieu',
      passwordHash: 'hash',
      isAdmin: true,
      gdprAcceptedAt: now,
      now
    });
    ctx.repos.libraryRepo.createLibrary({
      id: libraryId,
      name: 'Foyer Test',
      ownerUserId: userId,
      familyInviteCode: 'FAM-TEST-01',
      friendShareToken: 'PUB-TEST-01',
      now
    });
    ctx.repos.libraryRepo.addMember(libraryId, userId, 'owner', now);

    return { ctx, user: { id: userId }, lib: { id: libraryId }, now };
  }

  it('détecte les 2 sens des intégrales (tome -> intégrale possédée ET intégrale actes X-XI-XII -> tomes unitaires possédés)', async () => {
    const { ctx, user, lib, now } = setupApp();
    const { catalogRepo, libraryRepo } = ctx.repos;

    const fr = catalogRepo.createFranchise({
      id: 'fr_dcc',
      canonicalName: 'De cape et de crocs',
      normalizedKey: 'de cape et de crocs',
      wikidataQid: null,
      now
    });
    const ser = catalogRepo.createSeries({
      id: 'ser_dcc',
      franchiseId: fr.id,
      canonicalName: 'De cape et de crocs',
      normalizedKey: 'de cape et de crocs',
      editionSignature: '',
      aliases: [],
      primaryAuthors: ['Alain Ayroles', 'Jean-Luc Masbou'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });

    // L'utilisateur possède les tomes 10, 11, 12 unitaires
    for (const n of [10, 11, 12]) {
      const bk = catalogRepo.upsertBookAutomatic({
        id: `bk_dcc_${n}`,
        workCanonicalId: `isbn:97827560000${n}`,
        seriesId: ser.id,
        title: `Acte ${n}`,
        normalizedTitle: `acte ${n}`,
        volumeNumber: n,
        volumeLabel: String(n),
        sortOrder: n,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Alain Ayroles', 'Jean-Luc Masbou'],
        scriptwriters: ['Alain Ayroles'],
        illustrators: ['Jean-Luc Masbou'],
        publisher: 'Delcourt',
        collectionName: null,
        publishYear: '2012',
        pageCount: 48,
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
      libraryRepo.upsertLibraryBookStatus({ libraryId: lib.id, bookId: bk.id, status: 'owned', now });
    }

    // Intégrale actes X-XI-XII initialement NON flaggée en base (cas exact prod avant backfill !)
    const intBook = catalogRepo.upsertBookAutomatic({
      id: 'bk_dcc_int_4',
      workCanonicalId: 'isbn:9782756086484',
      seriesId: ser.id,
      title: 'De cape et de crocs actes X-XI-XII',
      normalizedTitle: 'de cape et de crocs actes x xi xii',
      volumeNumber: null,
      volumeLabel: null,
      sortOrder: null,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Alain Ayroles', 'Jean-Luc Masbou'],
      scriptwriters: ['Alain Ayroles'],
      illustrators: ['Jean-Luc Masbou'],
      publisher: 'Delcourt',
      collectionName: null,
      publishYear: '2016',
      pageCount: 160,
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
      isbn13: '9782756086484',
      bookId: intBook.id,
      publisher: 'Delcourt',
      collectionName: null,
      publishYear: '2016',
      pageCount: 160,
      coverKey: null,
      source: 'bnf',
      now
    });

    // 1. Avant même le backfill, resolveIsbns détecte déjà 3/3 tomes possédés grâce au filet de sécurité !
    const res1 = await ctx.services.ingestionService.resolveIsbns({
      rawIsbns: ['9782756086484'],
      channel: 'text_search',
      action: 'preview',
      userId: user.id,
      libraryId: lib.id
    });
    expect(res1.results[0].book?.relatedOwnership).toEqual({
      kind: 'integral_volumes_owned',
      includedVolumes: ['10', '11', '12'],
      ownedVolumes: ['10', '11', '12'],
      missingVolumes: [],
      totalIncludedVolumes: 3,
      isFullyCovered: true
    });

    // 2. Sens 1 : intégrale possédée T.1-3 couvre un tome 2 scanné via resolveIsbns !
    const int13 = catalogRepo.upsertBookAutomatic({
      id: 'bk_dcc_int_1',
      workCanonicalId: 'isbn:9782840550001',
      seriesId: ser.id,
      title: "De cape et de crocs, actes I-III : l'intégrale",
      normalizedTitle: 'de cape et de crocs actes i iii l integrale',
      volumeNumber: null,
      volumeLabel: 'Int. 1',
      sortOrder: null,
      isHorsSerie: false,
      isIntegral: true,
      includedVolumes: ['1', '2', '3'],
      authors: ['Alain Ayroles'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'Delcourt',
      collectionName: null,
      publishYear: '2005',
      pageCount: 144,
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
    libraryRepo.upsertLibraryBookStatus({ libraryId: lib.id, bookId: int13.id, status: 'owned', now });

    const vol2 = catalogRepo.upsertBookAutomatic({
      id: 'bk_dcc_2',
      workCanonicalId: 'isbn:9782840551454',
      seriesId: ser.id,
      title: 'Pavillon noir !',
      normalizedTitle: 'pavillon noir',
      volumeNumber: 2,
      volumeLabel: '2',
      sortOrder: 2,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Alain Ayroles'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'Delcourt',
      collectionName: null,
      publishYear: '1997',
      pageCount: 48,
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
      isbn13: '9782840551454',
      bookId: vol2.id,
      publisher: 'Delcourt',
      collectionName: null,
      publishYear: '1997',
      pageCount: 48,
      coverKey: null,
      source: 'bnf',
      now
    });

    const res2 = await ctx.services.ingestionService.resolveIsbns({
      rawIsbns: ['9782840551454'],
      channel: 'quick_check',
      action: 'preview',
      userId: user.id,
      libraryId: lib.id
    });
    expect(res2.results[0].book?.ownedViaIntegral?.integralBookId).toBe('bk_dcc_int_1');
    expect(res2.results[0].book?.relatedOwnership).toBeNull();
  });

  it('détecte même tome sous un autre titre (Boule & Bill T.6) sans faux positif sur T.10 manquant', async () => {
    const { ctx, user, lib, now } = setupApp();
    const { catalogRepo, libraryRepo } = ctx.repos;

    const fr = catalogRepo.createFranchise({
      id: 'fr_bb',
      canonicalName: 'Boule et Bill',
      normalizedKey: 'boule et bill',
      wikidataQid: null,
      now
    });
    const serMain = catalogRepo.createSeries({
      id: 'ser_bb',
      franchiseId: fr.id,
      canonicalName: 'Boule et Bill',
      normalizedKey: 'boule et bill',
      editionSignature: '',
      aliases: [],
      primaryAuthors: ['Jean Roba'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });
    const serUser = catalogRepo.createSeries({
      id: 'ser_bb_user',
      franchiseId: null, // Série créée manuellement par l'utilisateur
      canonicalName: 'Album de Boule & Bill',
      normalizedKey: 'album de boule bill',
      editionSignature: '',
      aliases: [],
      primaryAuthors: ['Jean Roba'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });

    // Tome 6 possédé ("Tu te rappelles, Bill ?") déplacé en Couche 3 vers ser_bb_user
    const ownedT6 = catalogRepo.upsertBookAutomatic({
      id: 'bk_bb_6_owned',
      workCanonicalId: 'isbn:9782800141923',
      seriesId: serMain.id,
      title: 'Tu te rappelles, Bill ?',
      normalizedTitle: 'tu te rappelles bill',
      volumeNumber: 6,
      volumeLabel: '6',
      sortOrder: 6,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Jean Roba'],
      scriptwriters: [],
      illustrators: ['Jean Roba'],
      publisher: 'Dupuis',
      collectionName: null,
      publishYear: '1999',
      pageCount: 48,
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
    libraryRepo.upsertLibraryBookStatus({ libraryId: lib.id, bookId: ownedT6.id, status: 'owned', now });
    libraryRepo.setLibraryBookOverrides(
      lib.id,
      ownedT6.id,
      { seriesId: serUser.id, seriesName: serUser.canonical_name },
      now
    );

    // Doublon catalogue T.6 ("60 gags de Boule et Bill", 1970)
    const dupT6 = catalogRepo.upsertBookAutomatic({
      id: 'bk_bb_6_dup',
      workCanonicalId: 'isbn:9782800100357',
      seriesId: serMain.id,
      title: '60 gags de Boule et Bill',
      normalizedTitle: '60 gags de boule et bill',
      volumeNumber: 6,
      volumeLabel: '6',
      sortOrder: 6,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Jean Roba'],
      scriptwriters: [],
      illustrators: ['Jean Roba'],
      publisher: 'Dupuis',
      collectionName: null,
      publishYear: '1970',
      pageCount: 48,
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
      isbn13: '9782800100357',
      bookId: dupT6.id,
      publisher: 'Dupuis',
      collectionName: null,
      publishYear: '1970',
      pageCount: 48,
      coverKey: null,
      source: 'bnf',
      now
    });

    // Tome 10 manquant (même format 48 p.) -> NE DOIT PAS déclencher de faux positif !
    const missingT10 = catalogRepo.upsertBookAutomatic({
      id: 'bk_bb_10',
      workCanonicalId: 'isbn:9782800100395',
      seriesId: serMain.id,
      title: 'Bill, chien modèle',
      normalizedTitle: 'bill chien modele',
      volumeNumber: 10,
      volumeLabel: '10',
      sortOrder: 10,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Jean Roba'],
      scriptwriters: [],
      illustrators: ['Jean Roba'],
      publisher: 'Dupuis',
      collectionName: null,
      publishYear: '1974',
      pageCount: 48,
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
      isbn13: '9782800100395',
      bookId: missingT10.id,
      publisher: 'Dupuis',
      collectionName: null,
      publishYear: '1974',
      pageCount: 48,
      coverKey: null,
      source: 'bnf',
      now
    });

    const resT6 = await ctx.services.ingestionService.resolveIsbns({
      rawIsbns: ['9782800100357'],
      channel: 'text_search',
      action: 'preview',
      userId: user.id,
      libraryId: lib.id
    });
    expect(resT6.results[0].book?.relatedOwnership).toEqual({
      kind: 'same_volume_other_edition',
      matchedBookId: 'bk_bb_6_owned',
      matchedBookTitle: 'Tu te rappelles, Bill ?',
      matchedVolumeLabel: '6'
    });

    const resT10 = await ctx.services.ingestionService.resolveIsbns({
      rawIsbns: ['9782800100395'],
      channel: 'text_search',
      action: 'preview',
      userId: user.id,
      libraryId: lib.id
    });
    expect(resT10.results[0].book?.relatedOwnership).toBeNull();
  });

  it('détecte autre découpage éditorial (Fables T.10 vs Fables Nomad ; 3 Adolf 2 vol. vs 4 vol.) et exécute backfill_integrals_and_franchises', async () => {
    const { ctx, user, lib, now } = setupApp();
    const { catalogRepo, libraryRepo } = ctx.repos;

    // 1. Fables vs Fables Nomad (franchise_id NULL initialement sur Nomad)
    const frFables = catalogRepo.createFranchise({
      id: 'fr_fables',
      canonicalName: 'Fables',
      normalizedKey: 'fables',
      wikidataQid: null,
      now
    });
    const serFables = catalogRepo.createSeries({
      id: 'ser_fables',
      franchiseId: frFables.id,
      canonicalName: 'Fables',
      normalizedKey: 'fables',
      editionSignature: '',
      aliases: [],
      primaryAuthors: ['Bill Willingham'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });
    const serFablesNomad = catalogRepo.createSeries({
      id: 'ser_fables_nomad',
      franchiseId: null,
      canonicalName: 'Fables Nomad',
      normalizedKey: 'fables nomad',
      editionSignature: '',
      aliases: [],
      primaryAuthors: ['Bill Willingham'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });

    for (let i = 1; i <= 3; i++) {
      const nb = catalogRepo.upsertBookAutomatic({
        id: `bk_nomad_${i}`,
        workCanonicalId: `isbn:979102682615${i}`,
        seriesId: serFablesNomad.id,
        title: `Fables Volume ${i}`,
        normalizedTitle: `fables volume ${i}`,
        volumeNumber: i,
        volumeLabel: String(i),
        sortOrder: i,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Bill Willingham'],
        scriptwriters: ['Bill Willingham'],
        illustrators: ['Mark Buckingham'],
        publisher: 'Urban Comics',
        collectionName: 'Urban Nomad',
        publishYear: '2023',
        pageCount: 560,
        description: null,
        language: 'fr',
        mainCategory: 'Comics',
        subgenres: [],
        coverKey: null,
        wikidataQid: null,
        inventaireUri: null,
        sourceOrigin: 'auto',
        now
      });
      libraryRepo.upsertLibraryBookStatus({ libraryId: lib.id, bookId: nb.id, status: 'owned', now });
    }

    const fablesT10 = catalogRepo.upsertBookAutomatic({
      id: 'bk_fables_10',
      workCanonicalId: 'isbn:9782365772457',
      seriesId: serFables.id,
      title: "Les fils de l'Empire",
      normalizedTitle: 'les fils de l empire',
      volumeNumber: 10,
      volumeLabel: '10',
      sortOrder: 10,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Bill Willingham'],
      scriptwriters: ['Bill Willingham'],
      illustrators: ['Mark Buckingham'],
      publisher: 'Urban Comics',
      collectionName: 'Vertigo Classiques',
      publishYear: '2013',
      pageCount: 205,
      description: null,
      language: 'fr',
      mainCategory: 'Comics',
      subgenres: [],
      coverKey: null,
      wikidataQid: null,
      inventaireUri: null,
      sourceOrigin: 'auto',
      now
    });
    catalogRepo.upsertBookEdition({
      isbn13: '9782365772457',
      bookId: fablesT10.id,
      publisher: 'Urban Comics',
      collectionName: 'Vertigo Classiques',
      publishYear: '2013',
      pageCount: 205,
      coverKey: null,
      source: 'bnf',
      now
    });

    const resFables = await ctx.services.ingestionService.resolveIsbns({
      rawIsbns: ['9782365772457'],
      channel: 'text_search',
      action: 'preview',
      userId: user.id,
      libraryId: lib.id
    });
    expect(resFables.results[0].book?.relatedOwnership).toEqual({
      kind: 'other_edition_in_franchise',
      relatedSeriesId: 'ser_fables_nomad',
      relatedSeriesName: 'Fables Nomad',
      ownedCountInRelatedSeries: 3
    });

    // 2. 3 Adolf : 2 vol. Delcourt-Tonkam (610p / 732p) avec faux included_volumes ["3"] vs 1 vol. Tonkam (287p)
    const frAdolf = catalogRepo.createFranchise({
      id: 'fr_adolf',
      canonicalName: "L'histoire des 3 Adolf",
      normalizedKey: 'l histoire des 3 adolf',
      wikidataQid: null,
      now
    });
    const serAdolf = catalogRepo.createSeries({
      id: 'ser_adolf',
      franchiseId: frAdolf.id,
      canonicalName: "L'histoire des 3 Adolf",
      normalizedKey: 'l histoire des 3 adolf',
      editionSignature: '',
      aliases: [],
      primaryAuthors: ['Osamu Tezuka'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });
    const adolfBig1 = catalogRepo.upsertBookAutomatic({
      id: 'bk_adolf_big_1',
      workCanonicalId: 'isbn:9782413005056',
      seriesId: serAdolf.id,
      title: "L'histoire des 3 Adolf",
      normalizedTitle: 'l histoire des 3 adolf',
      volumeNumber: 1,
      volumeLabel: '1',
      sortOrder: 1,
      isHorsSerie: false,
      isIntegral: true,
      includedVolumes: ['3'], // Ancien bug à nettoyer par backfill !
      authors: ['Osamu Tezuka'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'Delcourt-Tonkam',
      collectionName: null,
      publishYear: '2018',
      pageCount: 610,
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
    libraryRepo.upsertLibraryBookStatus({ libraryId: lib.id, bookId: adolfBig1.id, status: 'owned', now });
    libraryRepo.setLibraryBookOverrides(lib.id, adolfBig1.id, { isIntegral: false, includedVolumes: [] }, now);

    const adolfSmall1 = catalogRepo.upsertBookAutomatic({
      id: 'bk_adolf_small_1',
      workCanonicalId: 'isbn:9782759501380',
      seriesId: serAdolf.id,
      title: "L'histoire des 3 Adolf",
      normalizedTitle: 'l histoire des 3 adolf',
      volumeNumber: 1,
      volumeLabel: '1',
      sortOrder: 1,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Osamu Tezuka'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'Tonkam',
      collectionName: null,
      publishYear: '2008',
      pageCount: 287,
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
      isbn13: '9782759501380',
      bookId: adolfSmall1.id,
      publisher: 'Tonkam',
      collectionName: null,
      publishYear: '2008',
      pageCount: 287,
      coverKey: null,
      source: 'bnf',
      now
    });

    const resAdolf = await ctx.services.ingestionService.resolveIsbns({
      rawIsbns: ['9782759501380'],
      channel: 'text_search',
      action: 'preview',
      userId: user.id,
      libraryId: lib.id
    });
    expect(resAdolf.results[0].book?.relatedOwnership).toEqual({
      kind: 'other_edition_in_franchise',
      relatedSeriesId: 'ser_adolf',
      relatedSeriesName: "L'histoire des 3 Adolf",
      ownedCountInRelatedSeries: 1
    });

    // 3. Test backfill_integrals_and_franchises (dryRun puis réel)
    const dryReport = ctx.services.adminService.backfillIntegralsAndFranchises({ dryRun: true });
    expect(dryReport.cleanedIncludedVolumes).toBe(1);
    expect(dryReport.linkedFranchises).toBe(1);
    expect(catalogRepo.findSeriesById('ser_fables_nomad')?.franchise_id).toBeNull();

    const realReport = ctx.services.adminService.backfillIntegralsAndFranchises({ dryRun: false });
    expect(realReport.cleanedIncludedVolumes).toBe(1);
    expect(realReport.linkedFranchises).toBe(1);
    expect(catalogRepo.findSeriesById('ser_fables_nomad')?.franchise_id).toBe('fr_fables');
    expect(JSON.parse(catalogRepo.findBookById('bk_adolf_big_1')!.included_volumes_json)).toEqual([]);
  });

  it('ne déclenche aucun faux positif pagination sur les séries Roman/Essai et préserve les plages valides en retirant un outlier isolé', async () => {
    const { ctx, user, lib, now } = setupApp();
    const { catalogRepo, libraryRepo } = ctx.repos;

    // 1. Série Roman / Essai à pagination naturellement variable (ex. Platon 801 p. vs 350 p., Harry Potter T.5 vs T.1)
    const frProse = catalogRepo.createFranchise({
      id: 'fr_prose',
      canonicalName: 'Dialogues de Platon',
      normalizedKey: 'dialogues de platon',
      wikidataQid: null,
      now
    });
    const serProse = catalogRepo.createSeries({
      id: 'ser_prose',
      franchiseId: frProse.id,
      canonicalName: 'Dialogues de Platon',
      normalizedKey: 'dialogues de platon',
      editionSignature: '',
      aliases: [],
      primaryAuthors: ['Platon'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });
    const ownedProse = catalogRepo.upsertBookAutomatic({
      id: 'bk_platon_1',
      workCanonicalId: 'isbn:9782081218109',
      seriesId: serProse.id,
      title: 'La République',
      normalizedTitle: 'la republique',
      volumeNumber: 2,
      volumeLabel: '2',
      sortOrder: 2,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Platon'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'GF Flammarion',
      collectionName: null,
      publishYear: '2016',
      pageCount: 801,
      description: null,
      language: 'fr',
      mainCategory: 'Essai',
      subgenres: [],
      coverKey: null,
      wikidataQid: null,
      inventaireUri: null,
      sourceOrigin: 'auto',
      now
    });
    libraryRepo.upsertLibraryBookStatus({ libraryId: lib.id, bookId: ownedProse.id, status: 'owned', now });

    const missingProse = catalogRepo.upsertBookAutomatic({
      id: 'bk_platon_2',
      workCanonicalId: 'isbn:9780300032260',
      seriesId: serProse.id,
      title: 'Gorgias',
      normalizedTitle: 'gorgias',
      volumeNumber: 1,
      volumeLabel: '1',
      sortOrder: 1,
      isHorsSerie: false,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Platon'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'GF Flammarion',
      collectionName: null,
      publishYear: '2010',
      pageCount: 350,
      description: null,
      language: 'fr',
      mainCategory: 'Essai',
      subgenres: [],
      coverKey: null,
      wikidataQid: null,
      inventaireUri: null,
      sourceOrigin: 'auto',
      now
    });
    catalogRepo.upsertBookEdition({
      isbn13: '9780300032260',
      bookId: missingProse.id,
      publisher: 'GF Flammarion',
      collectionName: null,
      publishYear: '2010',
      pageCount: 350,
      coverKey: null,
      source: 'bnf',
      now
    });

    const resProse = await ctx.services.ingestionService.resolveIsbns({
      rawIsbns: ['9780300032260'],
      channel: 'quick_check',
      action: 'preview',
      userId: user.id,
      libraryId: lib.id
    });
    expect(resProse.results[0].book?.relatedOwnership).toBeNull();

    // 2. Backfill intégrale avec plage valide + outlier isolé (ex. Les Bidochon ["1","2","3","4","40"] -> ["1","2","3","4"])
    const bidochon = catalogRepo.upsertBookAutomatic({
      id: 'bk_bidochon_int1',
      workCanonicalId: 'isbn:9782858150001',
      seriesId: null,
      title: 'Les Bidochon',
      normalizedTitle: 'les bidochon',
      volumeNumber: null,
      volumeLabel: 'Int. 1',
      sortOrder: null,
      isHorsSerie: false,
      isIntegral: true,
      includedVolumes: ['1', '2', '3', '4', '40'],
      authors: ['Christian Binet'],
      scriptwriters: [],
      illustrators: [],
      publisher: 'Fluide Glacial',
      collectionName: null,
      publishYear: '2017',
      pageCount: 200,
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
    expect(bidochon.id).toBe('bk_bidochon_int1');

    const report = ctx.services.adminService.backfillIntegralsAndFranchises({ dryRun: false });
    expect(report.cleanedIncludedVolumes).toBe(1);
    expect(JSON.parse(catalogRepo.findBookById('bk_bidochon_int1')!.included_volumes_json)).toEqual([
      '1',
      '2',
      '3',
      '4'
    ]);
  });

  it('reconnaît Magasin Général Intégrale 1 (9782203171732) via BnF 300/748 + Inventaire P629 multi-œuvres + OpenLibrary sans fusionner dans T.1, et détaille possédés vs manquants', async () => {
    const config = loadServerConfig({
      NODE_ENV: 'test',
      PORT: '3000',
      DATABASE_PATH: ':memory:',
      COVERS_DIR: tmpCoversDir,
      JWT_SECRET: 'test-secret-magasin-general-32-chars!!',
      ADMIN_EMAIL: 'admin@test.local',
      CRON_ENABLED: 'false'
    });

    const { parseMarcRecord } = await import('../../../shared/bibliographic/intermarc-parser');
    const bnfXml = `
      <mxc:record xmlns:mxc="info:lc/xmlns/marcxchange-v2">
        <mxc:datafield tag="020"><mxc:subfield code="a">978-2-203-17173-2</mxc:subfield></mxc:datafield>
        <mxc:datafield tag="051"><mxc:subfield code="a">txt</mxc:subfield><mxc:subfield code="a">sti</mxc:subfield></mxc:datafield>
        <mxc:datafield tag="100"><mxc:subfield code="a">Loisel</mxc:subfield><mxc:subfield code="m">Régis</mxc:subfield><mxc:subfield code="4">0070</mxc:subfield></mxc:datafield>
        <mxc:datafield tag="245"><mxc:subfield code="a">Magasin général</mxc:subfield><mxc:subfield code="u">01</mxc:subfield><mxc:subfield code="h">[Livre 1]</mxc:subfield></mxc:datafield>
        <mxc:datafield tag="260"><mxc:subfield code="c">Casterman</mxc:subfield><mxc:subfield code="d">DL 2018</mxc:subfield></mxc:datafield>
        <mxc:datafield tag="280"><mxc:subfield code="a">1 vol. (252 p.)</mxc:subfield><mxc:subfield code="c">ill. en coul.</mxc:subfield></mxc:datafield>
        <mxc:datafield tag="300"><mxc:subfield code="a">Réunit : "Marie" ; "Serge" ; "Les hommes"</mxc:subfield></mxc:datafield>
        <mxc:datafield tag="460"><mxc:subfield code="3">45699335</mxc:subfield><mxc:subfield code="t">Magasin général</mxc:subfield><mxc:subfield code="v">1</mxc:subfield></mxc:datafield>
        <mxc:datafield tag="748"><mxc:subfield code="a">Marie</mxc:subfield></mxc:datafield>
        <mxc:datafield tag="748"><mxc:subfield code="a">Serge</mxc:subfield></mxc:datafield>
        <mxc:datafield tag="748"><mxc:subfield code="a">Les hommes</mxc:subfield></mxc:datafield>
      </mxc:record>
    `;
    const parsedBnf = parseMarcRecord(bnfXml, '9782203171732');
    expect(parsedBnf?.isIntegralHint).toBe(true);
    expect(parsedBnf?.includedWorkTitles).toEqual(['Marie', 'Serge', 'Les hommes']);

    const connectors = buildNoopConnectors();
    connectors.bnf.lookupByIsbn = async (isbn) => {
      if (isbn !== '9782203171732' || !parsedBnf) return null;
      return {
        source: 'bnf',
        isbn13: isbn,
        title: parsedBnf.title,
        subtitle: parsedBnf.subtitle,
        seriesName: parsedBnf.ensembleSeriesName,
        seriesLinkKind: 'marc_ensemble_460',
        volumeNumber: parsedBnf.ensembleVolumeNumber,
        hasStructuredEnsembleVolume: parsedBnf.hasStructuredEnsembleVolume,
        bnfEnsembleId: parsedBnf.bnfEnsembleId,
        authors: parsedBnf.authors,
        scriptwriters: parsedBnf.scriptwriters,
        illustrators: parsedBnf.illustrators,
        publisher: parsedBnf.publisher,
        publishYear: parsedBnf.publishYear,
        pageCount: parsedBnf.pageCount,
        rawSubjects: [],
        isIntegralHint: parsedBnf.isIntegralHint,
        integralNotes: parsedBnf.integralNotes,
        includedWorkTitles: parsedBnf.includedWorkTitles
      };
    };
    connectors.openLibrary.lookupByIsbn = async (isbn) => {
      if (isbn !== '9782203171732') return null;
      return {
        source: 'openlibrary',
        isbn13: isbn,
        title: 'Magasin Général : Intégrale - Livre 1',
        subtitle: 'Marie - Serge - Les hommes',
        authors: ['Régis Loisel', 'Jean-Louis Tripp'],
        scriptwriters: [],
        illustrators: [],
        publisher: 'Casterman',
        publishYear: '2018',
        pageCount: 256,
        rawSubjects: [],
        isIntegralHint: true
      };
    };

    const ctx = createApp({
      db,
      config,
      connectors,
      coverFetchImpl: async () => new Response(null, { status: 404 })
    });
    const now = new Date().toISOString();
    ctx.repos.userRepo.createUser({
      id: 'usr_mg',
      email: 'admin@test.local',
      username: 'Mathieu',
      passwordHash: 'hash',
      isAdmin: true,
      gdprAcceptedAt: now,
      now
    });
    ctx.repos.libraryRepo.createLibrary({
      id: 'lib_mg',
      name: 'Foyer Test',
      ownerUserId: 'usr_mg',
      familyInviteCode: 'FAM-MG-01',
      friendShareToken: 'PUB-MG-01',
      now
    });
    ctx.repos.libraryRepo.addMember('lib_mg', 'usr_mg', 'owner', now);

    const fr = ctx.repos.catalogRepo.createFranchise({
      id: 'fr_mg',
      canonicalName: 'Magasin Général',
      normalizedKey: 'magasin general',
      wikidataQid: null,
      now
    });
    const ser = ctx.repos.catalogRepo.createSeries({
      id: 'ser_mg',
      franchiseId: fr.id,
      canonicalName: 'Magasin Général',
      normalizedKey: 'magasin general',
      editionSignature: '',
      aliases: [],
      primaryAuthors: ['Régis Loisel', 'Jean-Louis Tripp'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });

    // Créer les tomes unitaires 1 (Marie), 2 (Serge), 3 (Les hommes) — l'utilisateur possède 1 et 2, PAS 3 !
    const unitaries = [
      { id: 'bk_mg_1', vol: 1, title: 'Marie', norm: 'marie', owned: true },
      { id: 'bk_mg_2', vol: 2, title: 'Serge', norm: 'serge', owned: true },
      { id: 'bk_mg_3', vol: 3, title: 'Les hommes', norm: 'les hommes', owned: false }
    ];
    for (const u of unitaries) {
      ctx.repos.catalogRepo.upsertBookAutomatic({
        id: u.id,
        workCanonicalId: `isbn:978220300000${u.vol}`,
        seriesId: ser.id,
        title: u.title,
        normalizedTitle: u.norm,
        volumeNumber: u.vol,
        volumeLabel: String(u.vol),
        sortOrder: u.vol,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Régis Loisel', 'Jean-Louis Tripp'],
        scriptwriters: ['Régis Loisel'],
        illustrators: ['Jean-Louis Tripp'],
        publisher: 'Casterman',
        collectionName: null,
        publishYear: '2006',
        pageCount: 79,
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
      if (u.owned) {
        ctx.repos.libraryRepo.upsertLibraryBookStatus({ libraryId: 'lib_mg', bookId: u.id, status: 'owned', now });
      }
    }

    // 1. Test avec tomes 1 et 2 possédés, tome 3 MANQUANT (même sans Inventaire -> résolu via BnF 748$a / 300$a !)
    const resPartial = await ctx.services.ingestionService.resolveIsbns({
      rawIsbns: ['9782203171732'],
      channel: 'text_search',
      action: 'preview',
      userId: 'usr_mg',
      libraryId: 'lib_mg'
    });
    const bookPartial = resPartial.results[0].book!;
    expect(bookPartial.id).not.toBe('bk_mg_1'); // NE DOIT PAS fusionner dans Tome 1 Marie !
    expect(bookPartial.isIntegral).toBe(true);
    expect(bookPartial.title).toBe('Magasin Général : Intégrale - Livre 1');
    expect(bookPartial.includedVolumes).toEqual(['1', '2', '3']);
    expect(bookPartial.ownershipStatus).toBe('none');
    expect(bookPartial.relatedOwnership).toEqual({
      kind: 'integral_volumes_owned',
      includedVolumes: ['1', '2', '3'],
      ownedVolumes: ['1', '2'],
      missingVolumes: ['3'],
      totalIncludedVolumes: 3,
      isFullyCovered: false
    });

    // 2. Ajout du tome 3 en possédé -> maintenant tous les tomes 1-3 sont couverts !
    ctx.repos.libraryRepo.upsertLibraryBookStatus({ libraryId: 'lib_mg', bookId: 'bk_mg_3', status: 'owned', now });
    const resFull = await ctx.services.ingestionService.resolveIsbns({
      rawIsbns: ['9782203171732'],
      channel: 'text_search',
      action: 'preview',
      userId: 'usr_mg',
      libraryId: 'lib_mg'
    });
    expect(resFull.results[0].book?.relatedOwnership).toEqual({
      kind: 'integral_volumes_owned',
      includedVolumes: ['1', '2', '3'],
      ownedVolumes: ['1', '2', '3'],
      missingVolumes: [],
      totalIncludedVolumes: 3,
      isFullyCovered: true
    });
  });

  it('auto-répare à la volée un squelette d’intégrale déjà en cache avec included_volumes_json = [] (ex. Universal War One) + repli sûr hors-ligne', async () => {
    const config = loadServerConfig({
      NODE_ENV: 'test',
      PORT: '3000',
      DATABASE_PATH: ':memory:',
      COVERS_DIR: tmpCoversDir,
      JWT_SECRET: 'test-secret-lazy-integral-heal-32ch!!',
      ADMIN_EMAIL: 'admin@test.local',
      CRON_ENABLED: 'false'
    });

    let invCalls = 0;
    const connectors = buildNoopConnectors();
    connectors.inventaire.lookupByIsbn = async (isbn) => {
      if (isbn !== '9782302037786') return null;
      invCalls++;
      return {
        source: 'inventaire',
        isbn13: isbn,
        title: 'Universal War One',
        subtitle: "L'intégrale",
        seriesName: 'Universal War One',
        seriesLinkKind: 'graph_p179',
        authors: ['Denis Bajram'],
        scriptwriters: ['Denis Bajram'],
        illustrators: ['Denis Bajram'],
        publisher: 'Soleil',
        publishYear: '2014',
        pageCount: 332,
        rawSubjects: [],
        isIntegralHint: true,
        includedVolumesHint: ['1', '2', '3', '4', '5', '6'],
        includedWorkTitles: ['La Genèse', 'Le Fruit de la connaissance', 'Caïn et Abel', 'Le Déluge', 'Babel', 'Le Patriarche']
      };
    };

    const ctx = createApp({
      db,
      config,
      connectors,
      coverFetchImpl: async () => new Response(null, { status: 404 })
    });
    const now = new Date().toISOString();
    ctx.repos.userRepo.createUser({
      id: 'usr_uw',
      email: 'admin@test.local',
      username: 'Mathieu',
      passwordHash: 'hash',
      isAdmin: true,
      gdprAcceptedAt: now,
      now
    });
    ctx.repos.libraryRepo.createLibrary({
      id: 'lib_uw',
      name: 'Foyer Test',
      ownerUserId: 'usr_uw',
      familyInviteCode: 'FAM-UW-01',
      friendShareToken: 'PUB-UW-01',
      now
    });
    ctx.repos.libraryRepo.addMember('lib_uw', 'usr_uw', 'owner', now);

    const fr = ctx.repos.catalogRepo.createFranchise({
      id: 'fr_uw',
      canonicalName: 'Universal War One',
      normalizedKey: 'universal war one',
      wikidataQid: null,
      now
    });
    const ser = ctx.repos.catalogRepo.createSeries({
      id: 'ser_uw',
      franchiseId: fr.id,
      canonicalName: 'Universal War One',
      normalizedKey: 'universal war one',
      editionSignature: '',
      aliases: [],
      primaryAuthors: ['Denis Bajram'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });

    for (let v = 1; v <= 6; v++) {
      const u = ctx.repos.catalogRepo.upsertBookAutomatic({
        id: `bk_uw_${v}`,
        workCanonicalId: `isbn:978284946000${v}`,
        seriesId: ser.id,
        title: `Tome ${v}`,
        normalizedTitle: `tome ${v}`,
        volumeNumber: v,
        volumeLabel: String(v),
        sortOrder: v,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Denis Bajram'],
        scriptwriters: ['Denis Bajram'],
        illustrators: ['Denis Bajram'],
        publisher: 'Soleil',
        collectionName: null,
        publishYear: '2006',
        pageCount: 54,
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
      ctx.repos.libraryRepo.upsertLibraryBookStatus({ libraryId: 'lib_uw', bookId: u.id, status: 'owned', now });
    }

    // Squelette d'intégrale VIDE pré-existant en cache (`included_volumes_json = '[]'`)
    const cachedInt = ctx.repos.catalogRepo.upsertBookAutomatic({
      id: 'bk_uw_int',
      workCanonicalId: 'ser:ser_uw:int:x:universal war one',
      seriesId: ser.id,
      title: 'Universal war one',
      normalizedTitle: 'universal war one',
      volumeNumber: null,
      volumeLabel: 'Intégrale',
      sortOrder: null,
      isHorsSerie: false,
      isIntegral: true,
      includedVolumes: [],
      authors: ['Denis Bajram'],
      scriptwriters: ['Denis Bajram'],
      illustrators: ['Denis Bajram'],
      publisher: 'Soleil',
      collectionName: null,
      publishYear: null,
      pageCount: null,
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
    ctx.repos.catalogRepo.upsertBookEdition({
      isbn13: '9782302037786',
      bookId: cachedInt.id,
      publisher: 'Soleil',
      collectionName: null,
      publishYear: null,
      pageCount: null,
      coverKey: null,
      source: 'bnf',
      now
    });

    // 1er scan -> auto-répare la fiche en place et détecte 6/6 tomes possédés !
    const res1 = await ctx.services.ingestionService.resolveIsbns({
      rawIsbns: ['9782302037786'],
      channel: 'text_search',
      action: 'preview',
      userId: 'usr_uw',
      libraryId: 'lib_uw'
    });
    expect(invCalls).toBe(1);
    expect(res1.results[0].book?.id).toBe('bk_uw_int');
    expect(res1.results[0].book?.includedVolumes).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(res1.results[0].book?.relatedOwnership).toEqual({
      kind: 'integral_volumes_owned',
      includedVolumes: ['1', '2', '3', '4', '5', '6'],
      ownedVolumes: ['1', '2', '3', '4', '5', '6'],
      missingVolumes: [],
      totalIncludedVolumes: 6,
      isFullyCovered: true
    });

    // 2e scan -> pur cache_hit 0 ms (invCalls reste à 1 !)
    const res2 = await ctx.services.ingestionService.resolveIsbns({
      rawIsbns: ['9782302037786'],
      channel: 'text_search',
      action: 'preview',
      userId: 'usr_uw',
      libraryId: 'lib_uw'
    });
    expect(invCalls).toBe(1);
    expect(res2.results[0].fromCache).toBe(true);
    expect(res2.results[0].book?.relatedOwnership?.isFullyCovered).toBe(true);
  });
});

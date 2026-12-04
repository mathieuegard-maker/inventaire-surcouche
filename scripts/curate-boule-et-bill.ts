// scripts/curate-boule-et-bill.ts
// Script idempotent de curation Couche 2 (Catalogue Central) pour unifier et verrouiller
// la série « Boule et Bill » (numérotation officielle Dupuis/Dargaud T.1-46 + Hors-séries + Intégrales
// + découpage distinct « Boule et Bill (Pocket) ») sans aucune perte pour aucun foyer.
//
// Usage :
//   npx tsx scripts/curate-boule-et-bill.ts --db /data/biblio.sqlite --dry-run
//   npx tsx scripts/curate-boule-et-bill.ts --db /data/biblio.sqlite

import crypto from 'node:crypto';
import path from 'node:path';
import { SqliteDatabaseAdapter } from '../src/server/db/sqlite.adapter';
import { CatalogRepository } from '../src/server/repositories/catalog.repo';
import { compactAlnumKey, normalizeTextKey } from '../src/shared/bibliographic/text-normalize.util';

interface CanonicalVolumeSpec {
  volumeNumber: number;
  title: string;
  /** Variantes connues de titre (anciennes éditions, ponctuation, etc.) */
  titleAliases?: string[];
  /** ISBN connus appartenant strictement à ce tome (pour démêler d'anciennes collisions génériques) */
  knownIsbns?: string[];
  /** ISBN de référence à garantir dans book_editions si manquant */
  ensureEdition?: { isbn13: string; publisher: string; publishYear: string };
}

const CANONICAL_BOULE_ET_BILL_VOLUMES: CanonicalVolumeSpec[] = [
  {
    volumeNumber: 1,
    title: 'Tel Boule, tel Bill',
    titleAliases: ['01'],
    knownIsbns: ['9782800128214', '9782800130019', '9782800141879', '9782298002263']
  },
  {
    volumeNumber: 2,
    title: 'Boule et Bill déboulent',
    titleAliases: ['02'],
    knownIsbns: ['9782800128221', '9782800130026', '9782800141886', '9782298003765']
  },
  {
    volumeNumber: 3,
    title: "Les copains d'abord",
    titleAliases: ['03'],
    knownIsbns: ['9782800128238', '9782800130033', '9782800141893', '9782298005370'],
    ensureEdition: { isbn13: '9782800141893', publisher: 'Dupuis', publishYear: '2008' }
  },
  {
    volumeNumber: 4,
    title: 'Système Bill',
    titleAliases: ['04'],
    knownIsbns: ['9782800128245', '9782800130040', '9782800141909', '9782298008586']
  },
  {
    volumeNumber: 5,
    title: 'Bulles et Bill',
    knownIsbns: ['9782800130057', '9782800128252', '9782800139616', '9782800141916', '9782298010305']
  },
  {
    volumeNumber: 6,
    title: 'Tu te rappelles, Bill ?',
    knownIsbns: ['9782800130064', '9782800128269', '9782800141923', '9782800106892']
  },
  {
    volumeNumber: 7,
    title: 'Bill ou face',
    knownIsbns: ['9782800130071', '9782800128276', '9782800141930', '9782298016932']
  },
  {
    volumeNumber: 8,
    title: 'Souvenirs de famille',
    titleAliases: ['08'],
    knownIsbns: ['9782800130088', '9782800128283', '9782800141947', '9782800106601', '9782744154119']
  },
  {
    volumeNumber: 9,
    title: 'Le fauve est lâché',
    knownIsbns: ['9782800130095', '9782800128290', '9782800141954']
  },
  { volumeNumber: 10, title: 'Bill, chien modèle' },
  { volumeNumber: 11, title: 'Bill de match' },
  { volumeNumber: 12, title: 'Sieste sur ordonnance' },
  { volumeNumber: 13, title: 'Papa, maman, Boule et moi !' },
  { volumeNumber: 14, title: 'Une vie de chien' },
  { volumeNumber: 15, title: 'Attention chien marrant !', titleAliases: ['Attention chien marrant'] },
  { volumeNumber: 16, title: 'Jeux de Bill' },
  { volumeNumber: 17, title: 'Ce coquin de cocker' },
  { volumeNumber: 18, title: 'Carnet de Bill' },
  { volumeNumber: 19, title: 'Ras le Bill', titleAliases: ['Ras le Bill !'] },
  { volumeNumber: 20, title: "Bill, nom d'un chien !" },
  { volumeNumber: 21, title: 'Bill est maboul', titleAliases: ['21'] },
  { volumeNumber: 22, title: 'Globe-trotters' },
  { volumeNumber: 23, title: 'Strip-cocker' },
  { volumeNumber: 24, title: 'Billets de Bill' },
  { volumeNumber: 25, title: "Les v'là !" },
  { volumeNumber: 26, title: "'Faut rigoler !", titleAliases: ['Faut rigoler !'] },
  { volumeNumber: 27, title: 'Bwoufallo Bill ?', titleAliases: ['Bwoufallo Bill?', 'Bwouf allô Bill ?'] },
  { volumeNumber: 28, title: 'Les quatre saisons' },
  { volumeNumber: 29, title: 'Quel cirque !' },
  { volumeNumber: 30, title: 'La bande à Bill' },
  { volumeNumber: 31, title: 'Graine de cocker' },
  { volumeNumber: 32, title: 'Mon meilleur ami' },
  { volumeNumber: 33, title: "À l'abordage !!", titleAliases: ["À l'abordage"] },
  { volumeNumber: 34, title: 'Un amour de cocker' },
  { volumeNumber: 35, title: 'Roule ma poule !' },
  { volumeNumber: 36, title: 'Flair de cocker' },
  { volumeNumber: 37, title: 'Bill est un gros rapporteur !' },
  { volumeNumber: 38, title: 'Symphonie en Bill majeur' },
  { volumeNumber: 39, title: "Y a d'la promenade dans l'air" },
  { volumeNumber: 40, title: 'Bill à facettes' },
  { volumeNumber: 41, title: 'Bill se tient à Caro' },
  { volumeNumber: 42, title: 'Royal taquin' },
  { volumeNumber: 43, title: "L'échappée Bill" },
  { volumeNumber: 44, title: "Te fais pas d'Bill" },
  { volumeNumber: 45, title: 'Bill donne sa langue au chat !' },
  { volumeNumber: 46, title: "Peinture à l'os" }
];

const HORS_SERIE_TITLES = [
  "Au fil de l'eau",
  'Best wouf !',
  'Bill & Boule de neige',
  'Bon anniversaaah !',
  'Boule & Bill font la fête',
  'Nonos de neige',
  'Papa, maman, le chien et moi',
  'SOS planète',
  'Super protecteurs des animaux',
  '60 gags de Boule et Bill'
];

export interface CurateBouleEtBillReport {
  dryRun: boolean;
  mainSeriesId: string | null;
  pocketSeriesId: string | null;
  mergedSeriesCount: number;
  reassignedIsbnsCount: number;
  mergedDuplicateBooksCount: number;
  lockedCanonicalVolumesCount: number;
  markedHorsSerieCount: number;
  cleanedIntegralsCount: number;
  finalUnitaryCount: number;
  finalHorsSerieCount: number;
  finalIntegralsCount: number;
  finalPocketCount: number;
  householdsOwnedBefore: Record<string, number>;
  householdsOwnedAfter: Record<string, number>;
  notes: string[];
}

export function curateBouleEtBillInDb(db: SqliteDatabaseAdapter, options?: { dryRun?: boolean }): CurateBouleEtBillReport {
  const dryRun = Boolean(options?.dryRun);
  const catalogRepo = new CatalogRepository(db);
  const now = new Date().toISOString();
  const notes: string[] = [];

  const allSeries = db.all<{
    id: string;
    canonical_name: string;
    normalized_key: string;
    edition_signature: string;
    bnf_ensemble_ids_json: string;
  }>("SELECT id, canonical_name, normalized_key, edition_signature, bnf_ensemble_ids_json FROM series WHERE lower(normalized_key) LIKE '%boule%bill%'");

  const mainSeries =
    allSeries.find((s) => s.normalized_key === 'boule et bill' && s.edition_signature === '') ??
    allSeries.find((s) => s.edition_signature === '') ??
    null;
  const pocketSeries = allSeries.find((s) => s.edition_signature === 'pocket') ?? null;
  const duplicateMainSeries = allSeries.filter(
    (s) => s.id !== mainSeries?.id && s.id !== pocketSeries?.id
  );

  if (!mainSeries) {
    return {
      dryRun,
      mainSeriesId: null,
      pocketSeriesId: pocketSeries?.id ?? null,
      mergedSeriesCount: 0,
      reassignedIsbnsCount: 0,
      mergedDuplicateBooksCount: 0,
      lockedCanonicalVolumesCount: 0,
      markedHorsSerieCount: 0,
      cleanedIntegralsCount: 0,
      finalUnitaryCount: 0,
      finalHorsSerieCount: 0,
      finalIntegralsCount: 0,
      finalPocketCount: 0,
      householdsOwnedBefore: {},
      householdsOwnedAfter: {},
      notes: ['Aucune série Boule et Bill trouvée en base.']
    };
  }

  const allSeriesIds = allSeries.map((s) => s.id);
  const countOwnedByHousehold = (seriesIds: string[]): Record<string, number> => {
    if (seriesIds.length === 0) return {};
    const placeholders = seriesIds.map(() => '?').join(', ');
    const rows = db.all<{ library_id: string; cnt: number }>(
      `SELECT lb.library_id, COUNT(*) AS cnt
       FROM library_books lb
       JOIN books b ON b.id = lb.book_id
       WHERE b.series_id IN (${placeholders})
         AND lb.deleted_at IS NULL
         AND lb.status = 'owned'
       GROUP BY lb.library_id`,
      seriesIds
    );
    return Object.fromEntries(rows.map((r) => [r.library_id, Number(r.cnt)]));
  };

  const householdsOwnedBefore = countOwnedByHousehold(allSeriesIds);

  let mergedSeriesCount = 0;
  let reassignedIsbnsCount = 0;
  let mergedDuplicateBooksCount = 0;
  let lockedCanonicalVolumesCount = 0;
  let markedHorsSerieCount = 0;
  let cleanedIntegralsCount = 0;

  const runWork = () => {
    // 1. Fusionner les séries doublons (ex. « Album de Boule & Bill ») dans la série principale « Boule et Bill »
    for (const dupSer of duplicateMainSeries) {
      const res = catalogRepo.mergeCatalogSeriesAdmin(mainSeries.id, dupSer.id, now);
      if (res.merged) {
        mergedSeriesCount++;
        notes.push(
          `Série fusionnée : "${dupSer.canonical_name}" -> "${mainSeries.canonical_name}" (${res.movedBooks} livres, ${res.updatedLibraryOverrides} overrides réalignés)`
        );
      }
    }

    // 2. Retirer l'ensemble BnF Pocket (34312475) de la série principale pour éviter toute re-contamination
    const mainSerRow = catalogRepo.findSeriesById(mainSeries.id);
    if (mainSerRow) {
      const bnfIds = (JSON.parse(mainSerRow.bnf_ensemble_ids_json || '[]') as string[]).filter(
        (id) => id !== '34312475'
      );
      db.run('UPDATE series SET bnf_ensemble_ids_json = ?, updated_at = ? WHERE id = ?', [
        JSON.stringify(bnfIds),
        now,
        mainSeries.id
      ]);
    }

    // 3. Nettoyer d'abord les collisions Pocket :
    //    - 9782266037167 est Pocket #5 (était coincé sur Pocket #8)
    //    - 9782266006965 est Pocket #11 ("22 ! V'là Boule et Bill !", était #22)
    if (pocketSeries) {
      const pocketBooks = catalogRepo.listBooksBySeriesId(pocketSeries.id);
      const pocket5 = pocketBooks.find((b) => b.volume_number === 5);
      if (pocket5) {
        const ed = catalogRepo.findEditionByIsbn13('9782266037167');
        if (ed && ed.book_id !== pocket5.id) {
          catalogRepo.reassignBookEditionIsbn('9782266037167', pocket5.id);
          reassignedIsbnsCount++;
          notes.push(`ISBN 9782266037167 (Pocket #5) réaffecté -> ${pocket5.id}`);
        }
      }
      const pocket22 = pocketBooks.find(
        (b) => compactAlnumKey(b.title).includes('22vlabouleetbill') || b.volume_number === 22
      );
      if (pocket22 && pocket22.volume_number !== 11) {
        catalogRepo.applyLockedBookFields(
          pocket22.id,
          'admin',
          { volumeNumber: 11, volumeLabel: '11', sortOrder: 11 },
          now
        );
        notes.push(`Pocket "${pocket22.title}" renuméroté #22 -> #11 (numéro officiel BnF Pocket)`);
      }
    }

    // 4. Résoudre, démêler, fusionner et verrouiller Couche 2 les 46 tomes canoniques
    const canonicalBookIdByVol = new Map<number, string>();

    const matchesSpecTitle = (bookTitle: string, spec: CanonicalVolumeSpec): boolean => {
      const candidates = [spec.title, ...(spec.titleAliases ?? [])];
      const bookNorm = normalizeTextKey(bookTitle);
      const bookCompact = compactAlnumKey(bookTitle);
      for (const c of candidates) {
        if (bookNorm === normalizeTextKey(c)) return true;
        const cCompact = compactAlnumKey(c);
        if (cCompact.length >= 6 && bookCompact === cCompact) return true;
      }
      return false;
    };

    const getOwnerCount = (bookId: string): number =>
      Number(
        db.get<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM library_books WHERE book_id = ? AND deleted_at IS NULL AND status IN ('owned','wish')",
          [bookId]
        )?.cnt ?? 0
      );

    // 4a. Choisir ou créer la fiche canonique pour chaque tome 1..46
    for (const spec of CANONICAL_BOULE_ET_BILL_VOLUMES) {
      const currentMainBooks = catalogRepo.listBooksBySeriesId(mainSeries.id).filter((b) => b.is_integral === 0);

      // Candidats par titre distinctif (prioritaire), ou par numéro sur un placeholder générique ("01", "03", "Boule & Bill")
      const titleMatches = currentMainBooks.filter((b) => matchesSpecTitle(b.title, spec));
      const genericNumMatches = currentMainBooks.filter(
        (b) =>
          b.volume_number === spec.volumeNumber &&
          (normalizeTextKey(b.title) === 'boule bill' ||
            normalizeTextKey(b.title) === 'boule et bill' ||
            /^\d{1,2}$/.test(b.title.trim()))
      );
      const allMatchesMap = new Map(
        [...titleMatches, ...genericNumMatches].map((b) => [b.id, b])
      );
      const allMatches = Array.from(allMatchesMap.values());

      // Prioriser : titre exact distinctif -> bon numéro -> possède couverture -> possédé par un foyer -> a des ISBN
      allMatches.sort((a, b) => {
        const aExact = normalizeTextKey(a.title) === normalizeTextKey(spec.title) ? 1 : 0;
        const bExact = normalizeTextKey(b.title) === normalizeTextKey(spec.title) ? 1 : 0;
        if (bExact !== aExact) return bExact - aExact;
        const aVol = a.volume_number === spec.volumeNumber ? 1 : 0;
        const bVol = b.volume_number === spec.volumeNumber ? 1 : 0;
        if (bVol !== aVol) return bVol - aVol;
        const aOwn = getOwnerCount(a.id);
        const bOwn = getOwnerCount(b.id);
        if (bOwn !== aOwn) return bOwn - aOwn;
        const aCov = a.cover_key ? 1 : 0;
        const bCov = b.cover_key ? 1 : 0;
        return bCov - aCov;
      });

      let canonical = allMatches[0] ?? null;

      if (!canonical) {
        // Créer proprement le tome canonique manquant s'il n'existait pas
        const newId = `bk_${crypto.randomBytes(6).toString('hex')}`;
        canonical = catalogRepo.upsertBookAutomatic({
          id: newId,
          workCanonicalId: `curated:boule-et-bill:t${spec.volumeNumber}`,
          seriesId: mainSeries.id,
          title: spec.title,
          normalizedTitle: normalizeTextKey(spec.title),
          volumeNumber: spec.volumeNumber,
          volumeLabel: String(spec.volumeNumber),
          sortOrder: spec.volumeNumber,
          isHorsSerie: false,
          isIntegral: false,
          includedVolumes: [],
          authors: ['Roba'],
          scriptwriters: [],
          illustrators: ['Roba'],
          publisher: spec.volumeNumber <= 24 ? 'Dupuis' : 'Dargaud',
          collectionName: null,
          publishYear: null,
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
        notes.push(`Tome manquant créé : T.${spec.volumeNumber} "${spec.title}" (${newId})`);
      }

      canonicalBookIdByVol.set(spec.volumeNumber, canonical.id);

      // Fusionner tous les doublons du même album (anciennes éditions Dupuis, France Loisirs, placeholders "08"/"21"...)
      for (const dup of allMatches.slice(1)) {
        // Ne pas fusionner un placeholder générique qui contient encore des ISBN d'autres tomes avant démêlage :
        // on laisse le démêlage d'ISBN s'exécuter juste après (étape 4b) et on nettoiera les coquilles ensuite !
        const isGenericShell =
          normalizeTextKey(dup.title) === 'boule bill' || normalizeTextKey(dup.title) === 'boule et bill';
        if (isGenericShell && dup.volume_number !== spec.volumeNumber) continue;
        // Cas spécial T.9 : `bk_dd2ecc8e8697` (#9 "Boule & Bill") porte les ISBN de T.5, T.7 et T.9 -> démêler d'abord !
        if (isGenericShell) continue;

        const res = catalogRepo.mergeCatalogBooksAdmin(canonical.id, dup.id, now);
        if (res.merged) {
          mergedDuplicateBooksCount++;
          notes.push(`Doublon fusionné : "${dup.title}" (#${dup.volume_number ?? 'null'}) -> T.${spec.volumeNumber} "${spec.title}"`);
        }
      }
    }

    // 4b. Démêler TOUS les ISBN connus qui étaient mélangés sur une mauvaise fiche (ex. T.1 dans Pocket #8, T.3 dans T.2, T.5/7/9 dans #9)
    for (const spec of CANONICAL_BOULE_ET_BILL_VOLUMES) {
      const targetBookId = canonicalBookIdByVol.get(spec.volumeNumber);
      if (!targetBookId) continue;

      for (const isbn of spec.knownIsbns ?? []) {
        const ed = catalogRepo.findEditionByIsbn13(isbn);
        if (ed && ed.book_id !== targetBookId) {
          catalogRepo.reassignBookEditionIsbn(isbn, targetBookId);
          reassignedIsbnsCount++;
          notes.push(`ISBN ${isbn} déplacé de ${ed.book_id} -> T.${spec.volumeNumber} "${spec.title}"`);
        }
      }

      if (spec.ensureEdition && !catalogRepo.findEditionByIsbn13(spec.ensureEdition.isbn13)) {
        catalogRepo.upsertBookEdition({
          isbn13: spec.ensureEdition.isbn13,
          bookId: targetBookId,
          publisher: spec.ensureEdition.publisher,
          collectionName: null,
          publishYear: spec.ensureEdition.publishYear,
          pageCount: 48,
          coverKey: null,
          source: 'curated',
          now
        });
      }
    }

    // 4c. Nettoyer les éventuelles coquilles génériques restantes ("Boule & Bill" #9 devenu vide après démêlage)
    const remainingMainAfterDetangle = catalogRepo
      .listBooksBySeriesId(mainSeries.id)
      .filter((b) => b.is_integral === 0);
    for (const b of remainingMainAfterDetangle) {
      if (Array.from(canonicalBookIdByVol.values()).includes(b.id)) continue;
      const isGenericShell =
        normalizeTextKey(b.title) === 'boule bill' || normalizeTextKey(b.title) === 'boule et bill';
      if (isGenericShell && b.volume_number !== null) {
        const targetId = canonicalBookIdByVol.get(b.volume_number);
        if (targetId && targetId !== b.id) {
          const res = catalogRepo.mergeCatalogBooksAdmin(targetId, b.id, now);
          if (res.merged) {
            mergedDuplicateBooksCount++;
            notes.push(`Coquille générique fusionnée : "${b.title}" (#${b.volume_number}) -> ${targetId}`);
          }
        }
      }
    }

    // 4d. Verrouiller en Couche 2 les 46 tomes canoniques (titre officiel, série, numéro 1..46, hors-série=false)
    for (const spec of CANONICAL_BOULE_ET_BILL_VOLUMES) {
      const bookId = canonicalBookIdByVol.get(spec.volumeNumber);
      if (!bookId) continue;
      catalogRepo.applyLockedBookFields(
        bookId,
        'admin',
        {
          title: spec.title,
          seriesId: mainSeries.id,
          volumeNumber: spec.volumeNumber,
          volumeLabel: String(spec.volumeNumber),
          sortOrder: spec.volumeNumber,
          isHorsSerie: false,
          isIntegral: false,
          mainCategory: 'BD'
        },
        now
      );
      lockedCanonicalVolumesCount++;
    }

    // 5. Classer proprement les Hors-séries (`is_hors_serie = 1`, `volume_number = null`) et fusionner leurs doublons (ex. Bon anniversaaah !)
    const hsCompactSet = new Set(HORS_SERIE_TITLES.map((t) => compactAlnumKey(t)));
    const canonicalSet = new Set(canonicalBookIdByVol.values());
    const hsGroups = new Map<string, typeof remainingMainAfterDetangle>();

    for (const b of catalogRepo.listBooksBySeriesId(mainSeries.id)) {
      if (b.is_integral === 1 || canonicalSet.has(b.id)) continue;
      const key = compactAlnumKey(b.title);
      if (!hsCompactSet.has(key)) continue;
      const arr = hsGroups.get(key) ?? [];
      arr.push(b);
      hsGroups.set(key, arr);
    }

    for (const [, group] of hsGroups) {
      // Conserver en priorité celui qui est possédé ou a des ISBN
      group.sort((a, b) => {
        const aOwn = getOwnerCount(a.id);
        const bOwn = getOwnerCount(b.id);
        if (bOwn !== aOwn) return bOwn - aOwn;
        const aEd = catalogRepo.listEditionsByBookId(a.id).length;
        const bEd = catalogRepo.listEditionsByBookId(b.id).length;
        return bEd - aEd;
      });
      const keep = group[0];
      for (const dup of group.slice(1)) {
        const res = catalogRepo.mergeCatalogBooksAdmin(keep.id, dup.id, now);
        if (res.merged) {
          mergedDuplicateBooksCount++;
          notes.push(`Doublon hors-série fusionné : "${dup.title}" -> "${keep.title}"`);
        }
      }
      catalogRepo.applyLockedBookFields(
        keep.id,
        'admin',
        {
          seriesId: mainSeries.id,
          volumeNumber: null,
          volumeLabel: 'HS',
          sortOrder: 900,
          isHorsSerie: true,
          isIntegral: false,
          mainCategory: 'BD'
        },
        now
      );
      markedHorsSerieCount++;
    }

    // 6. Nettoyer les intégrales : fusionner un éventuel squelette vide sans ISBN ("Boule et Bill" Intégrale 2021) dans Int. 1
    const integrals = catalogRepo.listBooksBySeriesId(mainSeries.id).filter((b) => b.is_integral === 1);
    const int1 = integrals.find((b) => b.volume_number === 1 || b.title.includes('1959'));
    for (const integ of integrals) {
      if (int1 && integ.id !== int1.id) {
        const eds = catalogRepo.listEditionsByBookId(integ.id);
        const own = getOwnerCount(integ.id);
        if (eds.length === 0 && own === 0 && normalizeTextKey(integ.title) === 'boule et bill') {
          const res = catalogRepo.mergeCatalogBooksAdmin(int1.id, integ.id, now);
          if (res.merged) {
            cleanedIntegralsCount++;
            notes.push(`Intégrale squelette vide fusionnée -> "${int1.title}"`);
          }
        }
      }
    }

    // 7. Recalculer les compteurs de série + déclencher un full-pull propre des caches PWA (zéro perte serveur)
    catalogRepo.recountSeriesVolumes(mainSeries.id, now);
    if (pocketSeries) catalogRepo.recountSeriesVolumes(pocketSeries.id, now);

    db.run(
      `INSERT INTO cron_runs (job_name, last_run_key, last_run_at, status, summary_json)
       VALUES ('catalog_reset', ?, ?, 'ok', ?)
       ON CONFLICT(job_name) DO UPDATE SET
         last_run_key = excluded.last_run_key,
         last_run_at = excluded.last_run_at,
         status = excluded.status,
         summary_json = excluded.summary_json`,
      [
        `curate_boule_et_bill_${now.slice(0, 10)}`,
        now,
        JSON.stringify({ reason: 'curate_boule_et_bill_pwa_resync' })
      ]
    );
  };

  if (dryRun) {
    // Exécution dans une transaction annulée (SAVEPOINT / ROLLBACK) pour rapporter l'état EXACT sans écrire !
    db.exec('BEGIN');
    try {
      runWork();
      const afterBooks = catalogRepo.listBooksBySeriesId(mainSeries.id);
      const afterPocket = pocketSeries ? catalogRepo.listBooksBySeriesId(pocketSeries.id) : [];
      const afterIds = [mainSeries.id, ...(pocketSeries ? [pocketSeries.id] : [])];
      const householdsOwnedAfter = countOwnedByHousehold(afterIds);
      db.exec('ROLLBACK');
      return {
        dryRun: true,
        mainSeriesId: mainSeries.id,
        pocketSeriesId: pocketSeries?.id ?? null,
        mergedSeriesCount,
        reassignedIsbnsCount,
        mergedDuplicateBooksCount,
        lockedCanonicalVolumesCount,
        markedHorsSerieCount,
        cleanedIntegralsCount,
        finalUnitaryCount: afterBooks.filter((b) => b.is_integral === 0 && b.is_hors_serie === 0).length,
        finalHorsSerieCount: afterBooks.filter((b) => b.is_hors_serie === 1).length,
        finalIntegralsCount: afterBooks.filter((b) => b.is_integral === 1).length,
        finalPocketCount: afterPocket.length,
        householdsOwnedBefore,
        householdsOwnedAfter,
        notes
      };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  db.transaction(() => {
    runWork();
  });

  const afterBooks = catalogRepo.listBooksBySeriesId(mainSeries.id);
  const afterPocket = pocketSeries ? catalogRepo.listBooksBySeriesId(pocketSeries.id) : [];
  const afterIds = [mainSeries.id, ...(pocketSeries ? [pocketSeries.id] : [])];
  const householdsOwnedAfter = countOwnedByHousehold(afterIds);

  return {
    dryRun: false,
    mainSeriesId: mainSeries.id,
    pocketSeriesId: pocketSeries?.id ?? null,
    mergedSeriesCount,
    reassignedIsbnsCount,
    mergedDuplicateBooksCount,
    lockedCanonicalVolumesCount,
    markedHorsSerieCount,
    cleanedIntegralsCount,
    finalUnitaryCount: afterBooks.filter((b) => b.is_integral === 0 && b.is_hors_serie === 0).length,
    finalHorsSerieCount: afterBooks.filter((b) => b.is_hors_serie === 1).length,
    finalIntegralsCount: afterBooks.filter((b) => b.is_integral === 1).length,
    finalPocketCount: afterPocket.length,
    householdsOwnedBefore,
    householdsOwnedAfter,
    notes
  };
}

// Exécution directe en CLI uniquement (jamais lors d'un import par Vitest)
const isMainModule =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  /curate-boule-et-bill\.[cm]?[jt]s$/i.test(path.resolve(process.argv[1]));

if (isMainModule) {
  const args = process.argv.slice(2);
  const dbIdx = args.indexOf('--db');
  const dbPath = dbIdx >= 0 && args[dbIdx + 1] ? args[dbIdx + 1] : '/data/biblio.sqlite';
  const dryRun = args.includes('--dry-run');

  const db = new SqliteDatabaseAdapter(dbPath);
  try {
    const report = curateBouleEtBillInDb(db, { dryRun });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    db.close();
  }
}

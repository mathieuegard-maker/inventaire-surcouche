// src/server/repositories/catalog.repo.ts
// Repository SQL pur pour l'Espace 1 — Catalogue Central (franchises, series, books, book_editions, covers).

import type { DatabaseAdapter } from '../db/database.adapter';
import type { BookMainCategory, BookSourceOrigin, LibraryBookOverrides } from '../../shared/types/domain.types';
import { extractFactualAdminOverrides } from '../../shared/bibliographic/collective-consensus.util';
import { parseIncludedVolumeNumbers } from '../../shared/bibliographic/integral.util';
import {
  extractFranchiseBaseName,
  matchesAuthorName,
  normalizeTextKey,
  stripEditionCutSuffix
} from '../../shared/bibliographic/text-normalize.util';
import { parseJsonStringArray } from '../utils/server-helpers.util';

export interface CoverRow {
  cover_key: string;
  file_path: string;
  source_url: string | null;
  mime_type: string;
  byte_size: number;
  sha256: string | null;
  created_at: string;
  last_referenced_at: string;
}

export interface FranchiseRow {
  id: string;
  canonical_name: string;
  normalized_key: string;
  wikidata_qid: string | null;
  created_at: string;
  updated_at: string;
}

export interface SeriesRow {
  id: string;
  franchise_id: string | null;
  canonical_name: string;
  normalized_key: string;
  edition_signature: string;
  aliases_json: string;
  primary_authors_json: string;
  wikidata_qid: string | null;
  bnf_ensemble_ids_json: string;
  is_complete_expanded: number;
  known_volumes_count: number;
  locked_fields_json: string;
  last_checked_at: string | null;
  private_library_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface BookRow {
  id: string;
  work_canonical_id: string;
  series_id: string | null;
  title: string;
  normalized_title: string;
  volume_number: number | null;
  volume_label: string | null;
  sort_order: number | null;
  is_hors_serie: number;
  is_integral: number;
  included_volumes_json: string;
  authors_json: string;
  scriptwriters_json: string;
  illustrators_json: string;
  colorists_json?: string;
  publisher: string | null;
  collection_name: string | null;
  publish_year: string | null;
  page_count: number | null;
  description: string | null;
  language: string;
  main_category: BookMainCategory;
  subgenres_json: string;
  cover_key: string | null;
  wikidata_qid: string | null;
  inventaire_uri: string | null;
  source_origin: BookSourceOrigin;
  private_library_id?: string | null;
  locked_fields_json: string;
  collective_locked_fields_json?: string;
  created_at: string;
  updated_at: string;
}

export interface LockedBookFieldPatch {
  title?: string;
  authors?: string[];
  scriptwriters?: string[];
  illustrators?: string[];
  colorists?: string[];
  seriesId?: string | null;
  volumeNumber?: number | null;
  volumeLabel?: string | null;
  sortOrder?: number | null;
  isHorsSerie?: boolean;
  isIntegral?: boolean;
  includedVolumes?: string[];
  publisher?: string | null;
  publishYear?: string | null;
  pageCount?: number | null;
  mainCategory?: BookMainCategory;
}

export interface BookEditionRow {
  isbn13: string;
  book_id: string;
  publisher: string | null;
  collection_name: string | null;
  publish_year: string | null;
  page_count: number | null;
  cover_key: string | null;
  source: string;
  created_at: string;
}

export interface UpsertBookAutomaticInput {
  id: string;
  workCanonicalId: string;
  seriesId: string | null;
  title: string;
  normalizedTitle: string;
  volumeNumber: number | null;
  volumeLabel: string | null;
  sortOrder: number | null;
  isHorsSerie: boolean;
  isIntegral: boolean;
  includedVolumes: string[];
  authors: string[];
  scriptwriters: string[];
  illustrators: string[];
  colorists?: string[];
  publisher: string | null;
  collectionName: string | null;
  publishYear: string | null;
  pageCount: number | null;
  description: string | null;
  language: string;
  mainCategory: BookMainCategory;
  subgenres: string[];
  coverKey: string | null;
  wikidataQid: string | null;
  inventaireUri: string | null;
  sourceOrigin: BookSourceOrigin;
  privateLibraryId?: string | null;
  now: string;
}

export class CatalogRepository {
  private readonly db: DatabaseAdapter;

  constructor(db: DatabaseAdapter) {
    this.db = db;
  }

  // ==================== COVERS ====================

  findCoverByKey(coverKey: string): CoverRow | null {
    return this.db.get<CoverRow>('SELECT * FROM covers WHERE cover_key = ? LIMIT 1', [coverKey]);
  }

  findCoverBySha256(sha256: string): CoverRow | null {
    return this.db.get<CoverRow>('SELECT * FROM covers WHERE sha256 = ? LIMIT 1', [sha256]);
  }

  findCoverBySourceUrl(sourceUrl: string): CoverRow | null {
    return this.db.get<CoverRow>('SELECT * FROM covers WHERE source_url = ? LIMIT 1', [sourceUrl]);
  }

  upsertCover(row: CoverRow): void {
    this.db.run(
      `INSERT INTO covers (cover_key, file_path, source_url, mime_type, byte_size, sha256, created_at, last_referenced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cover_key) DO UPDATE SET
         last_referenced_at = excluded.last_referenced_at,
         source_url = COALESCE(covers.source_url, excluded.source_url)`,
      [
        row.cover_key,
        row.file_path,
        row.source_url,
        row.mime_type,
        row.byte_size,
        row.sha256,
        row.created_at,
        row.last_referenced_at
      ]
    );
  }

  touchCoverReference(coverKey: string, now: string): void {
    this.db.run('UPDATE covers SET last_referenced_at = ? WHERE cover_key = ?', [now, coverKey]);
  }

  listCoversOlderThan(cutoffIso: string): CoverRow[] {
    return this.db.all<CoverRow>(
      `SELECT c.* FROM covers c
       WHERE c.last_referenced_at < ?
         AND NOT EXISTS (SELECT 1 FROM books b WHERE b.cover_key = c.cover_key)
         AND NOT EXISTS (SELECT 1 FROM book_editions be WHERE be.cover_key = c.cover_key)`,
      [cutoffIso]
    );
  }

  deleteCover(coverKey: string): void {
    this.db.run('DELETE FROM covers WHERE cover_key = ?', [coverKey]);
  }

  // ==================== FRANCHISES ====================

  findFranchiseById(id: string): FranchiseRow | null {
    return this.db.get<FranchiseRow>('SELECT * FROM franchises WHERE id = ? LIMIT 1', [id]);
  }

  findFranchiseByNormalizedKey(normalizedKey: string): FranchiseRow | null {
    return this.db.get<FranchiseRow>('SELECT * FROM franchises WHERE normalized_key = ? LIMIT 1', [normalizedKey]);
  }

  findFranchiseByWikidataQid(qid: string): FranchiseRow | null {
    return this.db.get<FranchiseRow>('SELECT * FROM franchises WHERE wikidata_qid = ? LIMIT 1', [qid]);
  }

  listAllFranchises(): FranchiseRow[] {
    return this.db.all<FranchiseRow>('SELECT * FROM franchises ORDER BY created_at ASC');
  }

  listAllSeries(): SeriesRow[] {
    return this.db.all<SeriesRow>('SELECT * FROM series ORDER BY created_at ASC');
  }

  createFranchise(input: {
    id: string;
    canonicalName: string;
    normalizedKey: string;
    wikidataQid: string | null;
    now: string;
  }): FranchiseRow {
    this.db.run(
      `INSERT INTO franchises (id, canonical_name, normalized_key, wikidata_qid, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [input.id, input.canonicalName, input.normalizedKey, input.wikidataQid, input.now, input.now]
    );
    return this.findFranchiseById(input.id)!;
  }

  updateFranchiseWikidata(id: string, wikidataQid: string, now: string): void {
    this.db.run(
      'UPDATE franchises SET wikidata_qid = COALESCE(wikidata_qid, ?), updated_at = ? WHERE id = ?',
      [wikidataQid, now, id]
    );
  }

  /**
   * Infère une franchise existante pour une série (création utilisateur, renommage, découpage éditorial
   * comme "Fables Nomad" -> franchise "Fables", ou "Album de Boule & Bill" -> franchise "Boule et Bill").
   * Ne crée jamais de faux lien entre séries homonymes : vérifie la compatibilité d'auteurs lorsque disponibles.
   */
  inferFranchiseIdForSeries(input: {
    seriesName: string;
    authors?: string[];
    sourceFranchiseIds?: Array<string | null | undefined>;
  }): string | null {
    // 1. Héritage direct si tous les ouvrages déplacés proviennent d'une seule franchise existante
    const uniqueSourceFranchises = Array.from(
      new Set((input.sourceFranchiseIds ?? []).filter((id): id is string => Boolean(id)))
    );
    if (uniqueSourceFranchises.length === 1) {
      const inherited = this.findFranchiseById(uniqueSourceFranchises[0]);
      if (inherited) return inherited.id;
    }

    const authors = (input.authors ?? []).filter((a) => a.trim().length > 0);
    const { normalizedKey: baseKey } = extractFranchiseBaseName(input.seriesName);
    const { normalizedKey: cutStrippedKey, editionTag } = stripEditionCutSuffix(input.seriesName);

    const sharesAuthorsWithFranchise = (franchiseId: string): boolean => {
      if (authors.length === 0) return true;
      const cuts = this.findSeriesByFranchiseId(franchiseId);
      const cutAuthors = cuts.flatMap((c) => parseJsonStringArray(c.primary_authors_json));
      if (cutAuthors.length === 0) return true;
      return cutAuthors.some((ca) => authors.some((ia) => matchesAuthorName(ca, ia)));
    };

    // 2. Correspondance exacte sur la clé de franchise (brute ou après retrait d'un suffixe de découpage ex. "Nomad", "Deluxe")
    for (const key of Array.from(new Set([baseKey, cutStrippedKey].filter((k) => k.length >= 2)))) {
      const found = this.findFranchiseByNormalizedKey(key);
      if (found && sharesAuthorsWithFranchise(found.id)) {
        return found.id;
      }
    }

    // 3. Préfixe ou inclusion de nom de franchise + auteurs partagés (ex. "Album de Boule & Bill" -> "Boule et Bill")
    const unifiedName = normalizeTextKey(input.seriesName.replace(/\s*&\s*/g, ' et '));
    if (unifiedName.length >= 4 && (authors.length > 0 || editionTag)) {
      const allFranchises = this.listAllFranchises();
      let bestMatch: { id: string; keyLen: number } | null = null;
      for (const fr of allFranchises) {
        const frKey = fr.normalized_key;
        if (!frKey || frKey.length < 4 || frKey === unifiedName) continue;
        const padded = ` ${unifiedName} `;
        const containsAsWords = padded.includes(` ${frKey} `);
        if (!containsAsWords) continue;
        // Exige soit des auteurs partagés confirmés, soit un suffixe éditorial explicite en fin de libellé
        const cuts = this.findSeriesByFranchiseId(fr.id);
        const cutAuthors = cuts.flatMap((c) => parseJsonStringArray(c.primary_authors_json));
        const hasConfirmedSharedAuthor =
          authors.length > 0 &&
          cutAuthors.length > 0 &&
          cutAuthors.some((ca) => authors.some((ia) => matchesAuthorName(ca, ia)));
        if (hasConfirmedSharedAuthor || (editionTag && cutStrippedKey === frKey)) {
          if (!bestMatch || frKey.length > bestMatch.keyLen) {
            bestMatch = { id: fr.id, keyLen: frKey.length };
          }
        }
      }
      if (bestMatch) return bestMatch.id;
    }

    return null;
  }

  updateSeriesFranchiseId(seriesId: string, franchiseId: string, now: string): void {
    this.db.run(
      'UPDATE series SET franchise_id = COALESCE(franchise_id, ?), updated_at = ? WHERE id = ?',
      [franchiseId, now, seriesId]
    );
  }

  updateBookIntegralFieldsAutomatic(
    bookId: string,
    patch: { isIntegral: boolean; includedVolumes: string[]; now: string }
  ): boolean {
    const existing = this.findBookById(bookId);
    if (!existing) return false;
    const locked = new Set(parseJsonStringArray(existing.locked_fields_json));
    if (locked.has('isIntegral') || locked.has('includedVolumes')) return false;
    const nextIsIntegral = patch.isIntegral ? 1 : 0;
    const nextIncludedJson = JSON.stringify(patch.isIntegral ? patch.includedVolumes : []);
    if (existing.is_integral === nextIsIntegral && existing.included_volumes_json === nextIncludedJson) {
      return false;
    }
    this.db.run(
      'UPDATE books SET is_integral = ?, included_volumes_json = ?, updated_at = ? WHERE id = ?',
      [nextIsIntegral, nextIncludedJson, patch.now, bookId]
    );
    return true;
  }

  // ==================== SERIES ====================

  findSeriesById(id: string): SeriesRow | null {
    return this.db.get<SeriesRow>('SELECT * FROM series WHERE id = ? LIMIT 1', [id]);
  }

  mapSeriesByIds(ids: string[]): Map<string, SeriesRow> {
    const out = new Map<string, SeriesRow>();
    const unique = Array.from(new Set(ids.filter(Boolean)));
    if (unique.length === 0) return out;
    const CHUNK = 400;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db.all<SeriesRow>(`SELECT * FROM series WHERE id IN (${placeholders})`, chunk);
      for (const row of rows) {
        out.set(row.id, row);
      }
    }
    return out;
  }

  findSeriesByKeyAndSignature(
    normalizedKey: string,
    editionSignature: string,
    viewerLibraryId?: string | null
  ): SeriesRow | null {
    if (viewerLibraryId) {
      return this.db.get<SeriesRow>(
        `SELECT * FROM series
         WHERE edition_signature = ?
           AND (
             (normalized_key = ? AND private_library_id IS NULL)
             OR (private_library_id = ? AND normalized_key IN (?, ?))
           )
         ORDER BY CASE WHEN private_library_id IS NULL THEN 0 ELSE 1 END ASC
         LIMIT 1`,
        [editionSignature, normalizedKey, viewerLibraryId, normalizedKey, `priv:${viewerLibraryId}:${normalizedKey}`]
      );
    }
    return this.db.get<SeriesRow>(
      'SELECT * FROM series WHERE normalized_key = ? AND edition_signature = ? AND private_library_id IS NULL LIMIT 1',
      [normalizedKey, editionSignature]
    );
  }

  findSeriesByFranchiseId(franchiseId: string, viewerLibraryId?: string | null): SeriesRow[] {
    if (viewerLibraryId) {
      return this.db.all<SeriesRow>(
        'SELECT * FROM series WHERE franchise_id = ? AND (private_library_id IS NULL OR private_library_id = ?) ORDER BY created_at ASC',
        [franchiseId, viewerLibraryId]
      );
    }
    return this.db.all<SeriesRow>(
      'SELECT * FROM series WHERE franchise_id = ? AND private_library_id IS NULL ORDER BY created_at ASC',
      [franchiseId]
    );
  }

  findSeriesByAliasOrName(normalizedAlias: string, viewerLibraryId?: string | null): SeriesRow[] {
    if (viewerLibraryId) {
      return this.db.all<SeriesRow>(
        `SELECT * FROM series
         WHERE (normalized_key IN (?, ?) OR lower(aliases_json) LIKE ?)
           AND (private_library_id IS NULL OR private_library_id = ?)
         ORDER BY CASE WHEN private_library_id IS NULL THEN 0 ELSE 1 END ASC, created_at ASC`,
        [normalizedAlias, `priv:${viewerLibraryId}:${normalizedAlias}`, `%"${normalizedAlias.toLowerCase()}"%`, viewerLibraryId]
      );
    }
    return this.db.all<SeriesRow>(
      `SELECT * FROM series
       WHERE (normalized_key = ? OR lower(aliases_json) LIKE ?)
         AND private_library_id IS NULL
       ORDER BY created_at ASC`,
      [normalizedAlias, `%"${normalizedAlias.toLowerCase()}"%`]
    );
  }

  createSeries(input: {
    id: string;
    franchiseId: string | null;
    canonicalName: string;
    normalizedKey: string;
    editionSignature: string;
    aliases: string[];
    primaryAuthors: string[];
    wikidataQid: string | null;
    bnfEnsembleIds: string[];
    privateLibraryId?: string | null;
    now: string;
  }): SeriesRow {
    const privateLibId = input.privateLibraryId ?? null;
    const effectiveNormalizedKey = privateLibId
      ? `priv:${privateLibId}:${input.normalizedKey}`
      : input.normalizedKey;
    this.db.run(
      `INSERT INTO series (
         id, franchise_id, canonical_name, normalized_key, edition_signature,
         aliases_json, primary_authors_json, wikidata_qid, bnf_ensemble_ids_json,
         is_complete_expanded, known_volumes_count, locked_fields_json, private_library_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, '[]', ?, ?, ?)`,
      [
        input.id,
        input.franchiseId,
        input.canonicalName,
        effectiveNormalizedKey,
        input.editionSignature,
        JSON.stringify(input.aliases),
        JSON.stringify(input.primaryAuthors),
        input.wikidataQid,
        JSON.stringify(input.bnfEnsembleIds),
        privateLibId,
        input.now,
        input.now
      ]
    );
    return this.findSeriesById(input.id)!;
  }

  mergeSeriesMetadataAutomatic(
    seriesId: string,
    patch: {
      franchiseId?: string | null;
      alias?: string;
      authors?: string[];
      wikidataQid?: string | null;
      bnfEnsembleId?: string | null;
      isCompleteExpanded?: boolean;
      lastCheckedAt?: string;
      now: string;
    }
  ): SeriesRow | null {
    const existing = this.findSeriesById(seriesId);
    if (!existing) return null;

    const locked = new Set(parseJsonStringArray(existing.locked_fields_json));
    const aliases = new Set(parseJsonStringArray(existing.aliases_json));
    if (patch.alias && patch.alias.trim()) aliases.add(patch.alias.trim());

    const authors = new Set(parseJsonStringArray(existing.primary_authors_json));
    if (!locked.has('primaryAuthors') && patch.authors) {
      for (const a of patch.authors) {
        if (a.trim()) authors.add(a.trim());
      }
    }

    const bnfIds = new Set(parseJsonStringArray(existing.bnf_ensemble_ids_json));
    if (patch.bnfEnsembleId && patch.bnfEnsembleId.trim()) {
      bnfIds.add(patch.bnfEnsembleId.trim());
    }

    const nextFranchiseId = existing.franchise_id ?? patch.franchiseId ?? null;
    const nextWikidataQid = locked.has('wikidataQid')
      ? existing.wikidata_qid
      : existing.wikidata_qid ?? patch.wikidataQid ?? null;
    const nextExpanded = patch.isCompleteExpanded ? 1 : existing.is_complete_expanded;
    const nextCheckedAt = patch.lastCheckedAt ?? existing.last_checked_at;

    this.db.run(
      `UPDATE series SET
         franchise_id = ?,
         aliases_json = ?,
         primary_authors_json = ?,
         wikidata_qid = ?,
         bnf_ensemble_ids_json = ?,
         is_complete_expanded = ?,
         last_checked_at = ?,
         updated_at = ?
       WHERE id = ?`,
      [
        nextFranchiseId,
        JSON.stringify(Array.from(aliases)),
        JSON.stringify(Array.from(authors)),
        nextWikidataQid,
        JSON.stringify(Array.from(bnfIds)),
        nextExpanded,
        nextCheckedAt,
        patch.now,
        seriesId
      ]
    );

    return this.findSeriesById(seriesId);
  }

  recountSeriesVolumes(seriesId: string, now: string): number {
    // Exclut les intégrales et les livres manuels privés d'un foyer du total public de la série
    const unitaryRow = this.db.get<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM books WHERE series_id = ? AND private_library_id IS NULL AND is_integral = 0',
      [seriesId]
    );
    const unitaryCnt = Number(unitaryRow?.cnt ?? 0);
    let cnt = unitaryCnt;
    if (cnt === 0) {
      const totalRow = this.db.get<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM books WHERE series_id = ? AND private_library_id IS NULL',
        [seriesId]
      );
      cnt = Number(totalRow?.cnt ?? 0);
    }
    this.db.run('UPDATE series SET known_volumes_count = ?, updated_at = ? WHERE id = ?', [cnt, now, seriesId]);
    return cnt;
  }

  // ==================== BOOKS & EDITIONS ====================

  findBookById(id: string): BookRow | null {
    return this.db.get<BookRow>('SELECT * FROM books WHERE id = ? LIMIT 1', [id]);
  }

  /**
   * Retourne le livre uniquement s'il appartient au Catalogue Central (`private_library_id IS NULL`),
   * au foyer demandeur (`libraryId`) ou si l'appelant est administrateur (`SEC-09` / `BB-01`).
   */
  findAccessibleBookById(id: string, libraryId: string, isAdmin = false): BookRow | null {
    const row = this.findBookById(id);
    if (!row) return null;
    if (!isAdmin && row.private_library_id && row.private_library_id !== libraryId) {
      return null;
    }
    return row;
  }

  mapAccessibleBooksByIds(ids: string[], libraryId: string, isAdmin = false): Map<string, BookRow> {
    const out = new Map<string, BookRow>();
    const unique = Array.from(new Set(ids.filter(Boolean)));
    if (unique.length === 0) return out;
    const CHUNK = 400;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = isAdmin
        ? this.db.all<BookRow>(`SELECT * FROM books WHERE id IN (${placeholders})`, chunk)
        : this.db.all<BookRow>(
            `SELECT * FROM books
             WHERE id IN (${placeholders})
               AND (private_library_id IS NULL OR private_library_id = ?)`,
            [...chunk, libraryId]
          );
      for (const row of rows) {
        out.set(row.id, row);
      }
    }
    return out;
  }

  transferPrivateBookLibrary(bookId: string, fromLibraryId: string, toLibraryId: string, now: string): void {
    this.db.run(
      'UPDATE books SET private_library_id = ?, updated_at = ? WHERE id = ? AND private_library_id = ?',
      [toLibraryId, now, bookId, fromLibraryId]
    );
  }

  findBookByWorkCanonicalId(workCanonicalId: string): BookRow | null {
    return this.db.get<BookRow>(
      'SELECT * FROM books WHERE work_canonical_id = ? AND private_library_id IS NULL LIMIT 1',
      [workCanonicalId]
    );
  }

  findBookByWikidataQid(wikidataQid: string): BookRow | null {
    return this.db.get<BookRow>(
      'SELECT * FROM books WHERE wikidata_qid = ? AND private_library_id IS NULL LIMIT 1',
      [wikidataQid]
    );
  }

  findBookByIsbn13(isbn13: string, viewerLibraryId?: string | null): BookRow | null {
    if (viewerLibraryId) {
      return this.db.get<BookRow>(
        `SELECT b.* FROM books b
         JOIN book_editions be ON be.book_id = b.id
         WHERE be.isbn13 = ?
           AND (b.private_library_id IS NULL OR b.private_library_id = ?)
         LIMIT 1`,
        [isbn13, viewerLibraryId]
      );
    }
    return this.db.get<BookRow>(
      `SELECT b.* FROM books b
       JOIN book_editions be ON be.book_id = b.id
       WHERE be.isbn13 = ?
         AND b.private_library_id IS NULL
       LIMIT 1`,
      [isbn13]
    );
  }

  findEditionByIsbn13(isbn13: string): BookEditionRow | null {
    return this.db.get<BookEditionRow>('SELECT * FROM book_editions WHERE isbn13 = ? LIMIT 1', [isbn13]);
  }

  listEditionsByBookId(bookId: string): BookEditionRow[] {
    return this.db.all<BookEditionRow>(
      'SELECT * FROM book_editions WHERE book_id = ? ORDER BY created_at ASC',
      [bookId]
    );
  }

  mapEditionsByBookIds(bookIds: string[]): Map<string, BookEditionRow[]> {
    const out = new Map<string, BookEditionRow[]>();
    const unique = Array.from(new Set(bookIds.filter(Boolean)));
    if (unique.length === 0) return out;
    const CHUNK = 400;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db.all<BookEditionRow>(
        `SELECT * FROM book_editions WHERE book_id IN (${placeholders}) ORDER BY created_at ASC`,
        chunk
      );
      for (const row of rows) {
        const list = out.get(row.book_id);
        if (list) list.push(row);
        else out.set(row.book_id, [row]);
      }
    }
    return out;
  }

  listBooksBySeriesId(seriesId: string, viewerLibraryId?: string | null): BookRow[] {
    if (viewerLibraryId) {
      return this.db.all<BookRow>(
        `SELECT * FROM books
         WHERE series_id = ?
           AND (private_library_id IS NULL OR private_library_id = ?)
         ORDER BY COALESCE(sort_order, volume_number, 999999) ASC, title ASC`,
        [seriesId, viewerLibraryId]
      );
    }
    return this.db.all<BookRow>(
      `SELECT * FROM books
       WHERE series_id = ?
         AND private_library_id IS NULL
       ORDER BY COALESCE(sort_order, volume_number, 999999) ASC, title ASC`,
      [seriesId]
    );
  }

  mapBooksBySeriesIds(seriesIds: string[], viewerLibraryId?: string | null): Map<string, BookRow[]> {
    const out = new Map<string, BookRow[]>();
    const unique = Array.from(new Set(seriesIds.filter(Boolean)));
    if (unique.length === 0) return out;
    const CHUNK = 400;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = viewerLibraryId
        ? this.db.all<BookRow>(
            `SELECT * FROM books
             WHERE series_id IN (${placeholders})
               AND (private_library_id IS NULL OR private_library_id = ?)
             ORDER BY COALESCE(sort_order, volume_number, 999999) ASC, title ASC`,
            [...chunk, viewerLibraryId]
          )
        : this.db.all<BookRow>(
            `SELECT * FROM books
             WHERE series_id IN (${placeholders})
               AND private_library_id IS NULL
             ORDER BY COALESCE(sort_order, volume_number, 999999) ASC, title ASC`,
            chunk
          );
      for (const row of rows) {
        if (!row.series_id) continue;
        const list = out.get(row.series_id);
        if (list) list.push(row);
        else out.set(row.series_id, [row]);
      }
    }
    return out;
  }

  findBookInSeriesByVolume(seriesId: string, volumeNumber: number): BookRow | null {
    return this.db.get<BookRow>(
      'SELECT * FROM books WHERE series_id = ? AND volume_number = ? AND is_hors_serie = 0 AND is_integral = 0 AND private_library_id IS NULL LIMIT 1',
      [seriesId, volumeNumber]
    );
  }

  findBookInSeriesByNormalizedTitle(seriesId: string, normalizedTitle: string): BookRow | null {
    return this.db.get<BookRow>(
      'SELECT * FROM books WHERE series_id = ? AND normalized_title = ? AND private_library_id IS NULL LIMIT 1',
      [seriesId, normalizedTitle]
    );
  }

  /**
   * Crée ou enrichit une fiche du Catalogue Central (Couche 1) en respectant STRICTEMENT `locked_fields_json` (Couche 2 Admin).
   */
  upsertBookAutomatic(input: UpsertBookAutomaticInput): BookRow {
    const isCompatibleBookMatch = (cand: BookRow | null): cand is BookRow => {
      if (!cand) return false;
      if (Boolean(cand.is_integral) !== Boolean(input.isIntegral)) return false;
      if (
        cand.volume_number !== null &&
        input.volumeNumber !== null &&
        cand.volume_number !== input.volumeNumber
      ) {
        // Autorise uniquement si les titres normalisés concordent exactement (réédition décalée Tintin #1/#2)
        if (!input.normalizedTitle || cand.normalized_title !== input.normalizedTitle) {
          return false;
        }
      }
      return true;
    };

    const byCanonical = this.findBookByWorkCanonicalId(input.workCanonicalId);
    const byWikidata = input.wikidataQid ? this.findBookByWikidataQid(input.wikidataQid) : null;
    const existing =
      this.findBookById(input.id) ??
      (isCompatibleBookMatch(byCanonical) ? byCanonical : null) ??
      (isCompatibleBookMatch(byWikidata) ? byWikidata : null);

    if (!existing) {
      // Si work_canonical_id appartient déjà à un autre tome incompatible (ex. Q-ID de série partagé),
      // qualifier l'identifiant canonique pour préserver la contrainte UNIQUE sans jamais écraser l'autre tome.
      const safeWorkCanonicalId = byCanonical
        ? `${input.workCanonicalId}:${input.volumeNumber ?? input.id}`
        : input.workCanonicalId;
      this.db.run(
        `INSERT INTO books (
           id, work_canonical_id, series_id, title, normalized_title,
           volume_number, volume_label, sort_order, is_hors_serie, is_integral, included_volumes_json,
           authors_json, scriptwriters_json, illustrators_json, colorists_json,
           publisher, collection_name, publish_year, page_count, description, language,
           main_category, subgenres_json, cover_key, wikidata_qid, inventaire_uri,
           source_origin, private_library_id, locked_fields_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?)`,
        [
          input.id,
          safeWorkCanonicalId,
          input.seriesId,
          input.title,
          input.normalizedTitle,
          input.volumeNumber,
          input.volumeLabel,
          input.sortOrder,
          input.isHorsSerie ? 1 : 0,
          input.isIntegral ? 1 : 0,
          JSON.stringify(input.includedVolumes),
          JSON.stringify(input.authors),
          JSON.stringify(input.scriptwriters),
          JSON.stringify(input.illustrators),
          JSON.stringify(input.colorists ?? []),
          input.publisher,
          input.collectionName,
          input.publishYear,
          input.pageCount,
          input.description,
          input.language,
          input.mainCategory,
          JSON.stringify(input.subgenres),
          input.coverKey,
          input.wikidataQid,
          input.inventaireUri,
          input.sourceOrigin,
          input.privateLibraryId ?? null,
          input.now,
          input.now
        ]
      );
      return this.findBookById(input.id)!;
    }

    // Respect strict de Couche 2 Admin (locked_fields_json) et Couche 1.5 Collectif (collective_locked_fields_json) :
    // un champ verrouillé n'est JAMAIS écrasé par les robots (Couche 1).
    const locked = new Set([
      ...parseJsonStringArray(existing.locked_fields_json),
      ...parseJsonStringArray(existing.collective_locked_fields_json)
    ]);

    const pick = <T>(field: string, currentVal: T, incomingVal: T, preferIncomingWhenPresent = true): T => {
      if (locked.has(field)) return currentVal;
      if (!preferIncomingWhenPresent) return currentVal ?? incomingVal;
      if (incomingVal === null || incomingVal === undefined || incomingVal === '') return currentVal;
      return incomingVal;
    };

    const pickArray = (field: string, currentJson: string, incomingArr: string[]): string => {
      if (locked.has(field)) return currentJson;
      const existingArr = parseJsonStringArray(currentJson);
      if (incomingArr.length === 0) return currentJson;
      return JSON.stringify(incomingArr.length >= existingArr.length ? incomingArr : existingArr);
    };

    const nextTitle = pick('title', existing.title, input.title);
    const nextNormTitle = locked.has('title') ? existing.normalized_title : input.normalizedTitle;
    const nextSeriesId = pick('seriesId', existing.series_id, input.seriesId);
    const nextVolumeNumber = pick('volumeNumber', existing.volume_number, input.volumeNumber);
    const nextVolumeLabel = pick('volumeLabel', existing.volume_label, input.volumeLabel);
    const nextSortOrder = pick('sortOrder', existing.sort_order, input.sortOrder);
    const nextIsHorsSerie = locked.has('isHorsSerie')
      ? existing.is_hors_serie
      : input.isHorsSerie
        ? 1
        : existing.is_hors_serie;
    const nextIsIntegral = locked.has('isIntegral')
      ? existing.is_integral
      : input.isIntegral
        ? 1
        : existing.is_integral;
    const nextIncluded = pickArray('includedVolumes', existing.included_volumes_json, input.includedVolumes);
    const nextAuthors = pickArray('authors', existing.authors_json, input.authors);
    const nextScriptwriters = pickArray('scriptwriters', existing.scriptwriters_json, input.scriptwriters);
    const nextIllustrators = pickArray('illustrators', existing.illustrators_json, input.illustrators);
    const nextColorists = pickArray('colorists', existing.colorists_json ?? '[]', input.colorists ?? []);
    const nextPublisher = pick('publisher', existing.publisher, input.publisher);
    const nextCollection = pick('collectionName', existing.collection_name, input.collectionName);
    const nextPublishYear = pick('publishYear', existing.publish_year, input.publishYear);
    const nextPageCount = pick('pageCount', existing.page_count, input.pageCount);
    const nextDescription = pick('description', existing.description, input.description);
    const nextLanguage = pick('language', existing.language, input.language);
    const nextCategory = locked.has('mainCategory')
      ? existing.main_category
      : existing.main_category !== 'Autre' && input.mainCategory === 'Autre'
        ? existing.main_category
        : input.mainCategory;
    const nextSubgenres = pickArray('subgenres', existing.subgenres_json, input.subgenres);
    const nextCoverKey = locked.has('coverKey')
      ? existing.cover_key
      : existing.cover_key ?? input.coverKey;
    const nextWikidataQid = locked.has('wikidataQid')
      ? existing.wikidata_qid
      : existing.wikidata_qid ?? input.wikidataQid;
    const nextInventaireUri = locked.has('inventaireUri')
      ? existing.inventaire_uri
      : existing.inventaire_uri ?? input.inventaireUri;

    this.db.run(
      `UPDATE books SET
         series_id = ?,
         title = ?,
         normalized_title = ?,
         volume_number = ?,
         volume_label = ?,
         sort_order = ?,
         is_hors_serie = ?,
         is_integral = ?,
         included_volumes_json = ?,
         authors_json = ?,
         scriptwriters_json = ?,
         illustrators_json = ?,
         colorists_json = ?,
         publisher = ?,
         collection_name = ?,
         publish_year = ?,
         page_count = ?,
         description = ?,
         language = ?,
         main_category = ?,
         subgenres_json = ?,
         cover_key = ?,
         wikidata_qid = ?,
         inventaire_uri = ?,
         updated_at = ?
       WHERE id = ?`,
      [
        nextSeriesId,
        nextTitle,
        nextNormTitle,
        nextVolumeNumber,
        nextVolumeLabel,
        nextSortOrder,
        nextIsHorsSerie,
        nextIsIntegral,
        nextIncluded,
        nextAuthors,
        nextScriptwriters,
        nextIllustrators,
        nextColorists,
        nextPublisher,
        nextCollection,
        nextPublishYear,
        nextPageCount,
        nextDescription,
        nextLanguage,
        nextCategory,
        nextSubgenres,
        nextCoverKey,
        nextWikidataQid,
        nextInventaireUri,
        input.now,
        existing.id
      ]
    );

    return this.findBookById(existing.id)!;
  }

  /**
   * Verrouille explicitement des champs sur un livre du Catalogue Maître (Couche 2 Admin).
   */
  setBookLockedFields(bookId: string, lockedFields: string[], now: string): void {
    const existing = this.findBookById(bookId);
    if (!existing) return;
    const merged = Array.from(new Set([...parseJsonStringArray(existing.locked_fields_json), ...lockedFields]));
    this.db.run('UPDATE books SET locked_fields_json = ?, updated_at = ? WHERE id = ?', [
      JSON.stringify(merged),
      now,
      bookId
    ]);
  }

  /**
   * Applique proprement un patch factuel sur le Catalogue Central en Couche 2 (Admin) ou Couche 1.5 (Collectif).
   * - Couche 1.5 (`collective`) ne peut JAMAIS écraser un champ déjà verrouillé en Couche 2 (`locked_fields_json`)
   *   ni toucher un livre privé manuel (`private_library_id IS NOT NULL`).
   * - Recalcule automatiquement `known_volumes_count` des séries impactées.
   */
  applyLockedBookFields(
    bookId: string,
    layer: 'admin' | 'collective',
    patch: LockedBookFieldPatch,
    now: string
  ): { updated: boolean; appliedFields: string[]; skippedAdminLockedFields: string[] } {
    const existing = this.findBookById(bookId);
    if (!existing) {
      return { updated: false, appliedFields: [], skippedAdminLockedFields: [] };
    }
    if (existing.private_library_id) {
      return { updated: false, appliedFields: [], skippedAdminLockedFields: [] };
    }

    const adminLocked = new Set(parseJsonStringArray(existing.locked_fields_json));
    const collectiveLocked = new Set(parseJsonStringArray(existing.collective_locked_fields_json));
    const sets: string[] = [];
    const vals: Array<string | number | null> = [];
    const appliedFields: string[] = [];
    const skippedAdminLockedFields: string[] = [];
    const touchedSeriesIds = new Set<string>();

    const canWrite = (field: string): boolean => {
      if (layer === 'collective' && adminLocked.has(field)) {
        skippedAdminLockedFields.push(field);
        return false;
      }
      return true;
    };

    if (patch.title !== undefined && patch.title.trim()) {
      const clean = patch.title.trim();
      if (canWrite('title')) {
        sets.push('title = ?', 'normalized_title = ?');
        vals.push(clean, normalizeTextKey(clean));
        appliedFields.push('title');
      }
    }
    if (patch.authors !== undefined && canWrite('authors')) {
      sets.push('authors_json = ?');
      vals.push(JSON.stringify(patch.authors));
      appliedFields.push('authors');
    }
    if (patch.scriptwriters !== undefined && canWrite('scriptwriters')) {
      sets.push('scriptwriters_json = ?');
      vals.push(JSON.stringify(patch.scriptwriters));
      appliedFields.push('scriptwriters');
    }
    if (patch.illustrators !== undefined && canWrite('illustrators')) {
      sets.push('illustrators_json = ?');
      vals.push(JSON.stringify(patch.illustrators));
      appliedFields.push('illustrators');
    }
    if (patch.colorists !== undefined && canWrite('colorists')) {
      sets.push('colorists_json = ?');
      vals.push(JSON.stringify(patch.colorists));
      appliedFields.push('colorists');
    }
    if (patch.seriesId !== undefined && canWrite('seriesId')) {
      if (existing.series_id) touchedSeriesIds.add(existing.series_id);
      if (patch.seriesId) touchedSeriesIds.add(patch.seriesId);
      sets.push('series_id = ?');
      vals.push(patch.seriesId);
      appliedFields.push('seriesId');
    }
    if (patch.volumeNumber !== undefined && canWrite('volumeNumber')) {
      sets.push('volume_number = ?');
      vals.push(patch.volumeNumber);
      appliedFields.push('volumeNumber');
    }
    if (patch.volumeLabel !== undefined && canWrite('volumeLabel')) {
      sets.push('volume_label = ?');
      vals.push(patch.volumeLabel);
      appliedFields.push('volumeLabel');
    }
    if (patch.sortOrder !== undefined && canWrite('sortOrder')) {
      sets.push('sort_order = ?');
      vals.push(patch.sortOrder);
      appliedFields.push('sortOrder');
    }
    if (patch.isHorsSerie !== undefined && canWrite('isHorsSerie')) {
      sets.push('is_hors_serie = ?');
      vals.push(patch.isHorsSerie ? 1 : 0);
      appliedFields.push('isHorsSerie');
    }
    if (patch.isIntegral !== undefined && canWrite('isIntegral')) {
      if (existing.series_id) touchedSeriesIds.add(existing.series_id);
      if (patch.seriesId) touchedSeriesIds.add(patch.seriesId);
      sets.push('is_integral = ?');
      vals.push(patch.isIntegral ? 1 : 0);
      appliedFields.push('isIntegral');
    }
    if (patch.includedVolumes !== undefined && canWrite('includedVolumes')) {
      sets.push('included_volumes_json = ?');
      vals.push(JSON.stringify(patch.includedVolumes));
      appliedFields.push('includedVolumes');
    }
    if (patch.publisher !== undefined && canWrite('publisher')) {
      sets.push('publisher = ?');
      vals.push(patch.publisher);
      appliedFields.push('publisher');
    }
    if (patch.publishYear !== undefined && canWrite('publishYear')) {
      sets.push('publish_year = ?');
      vals.push(patch.publishYear);
      appliedFields.push('publishYear');
    }
    if (patch.pageCount !== undefined && canWrite('pageCount')) {
      sets.push('page_count = ?');
      vals.push(patch.pageCount);
      appliedFields.push('pageCount');
    }
    if (patch.mainCategory !== undefined && canWrite('mainCategory')) {
      sets.push('main_category = ?');
      vals.push(patch.mainCategory);
      appliedFields.push('mainCategory');
    }

    if (appliedFields.length === 0) {
      return { updated: false, appliedFields: [], skippedAdminLockedFields };
    }

    if (layer === 'admin') {
      for (const f of appliedFields) adminLocked.add(f);
      sets.push('locked_fields_json = ?');
      vals.push(JSON.stringify(Array.from(adminLocked)));
    } else {
      for (const f of appliedFields) collectiveLocked.add(f);
      sets.push('collective_locked_fields_json = ?');
      vals.push(JSON.stringify(Array.from(collectiveLocked)));
    }

    sets.push('updated_at = ?');
    vals.push(now, bookId);

    this.db.run(`UPDATE books SET ${sets.join(', ')} WHERE id = ?`, vals);
    for (const sid of touchedSeriesIds) {
      this.recountSeriesVolumes(sid, now);
    }

    return { updated: true, appliedFields, skippedAdminLockedFields };
  }

  /**
   * Calcule le différentiel strict des seuls champs bibliographiques FACTUELS entre une fiche
   * du Catalogue Central (`bookRow`) et un ensemble d'overrides (exclut strictement couverture,
   * sous-genres et `hiddenSeriesIds`, ainsi que tout `seriesId` introuvable).
   * Garantit qu'on ne verrouille en Couche 2 QUE les champs réellement modifiés par l'Admin.
   */
  computeFactualBookDiff(
    bookRow: BookRow,
    overrides: Partial<LibraryBookOverrides>
  ): { patch: LockedBookFieldPatch; changedFields: string[] } {
    const factual = extractFactualAdminOverrides(overrides);
    const patch: LockedBookFieldPatch = {};
    const changedFields: string[] = [];

    if (factual.title !== undefined && factual.title.trim() && factual.title.trim() !== bookRow.title) {
      patch.title = factual.title.trim();
      changedFields.push('title');
    }
    if (factual.authors !== undefined && JSON.stringify(factual.authors) !== bookRow.authors_json) {
      patch.authors = factual.authors;
      changedFields.push('authors');
    }
    if (factual.scriptwriters !== undefined && JSON.stringify(factual.scriptwriters) !== bookRow.scriptwriters_json) {
      patch.scriptwriters = factual.scriptwriters;
      changedFields.push('scriptwriters');
    }
    if (factual.illustrators !== undefined && JSON.stringify(factual.illustrators) !== bookRow.illustrators_json) {
      patch.illustrators = factual.illustrators;
      changedFields.push('illustrators');
    }
    if (factual.colorists !== undefined && JSON.stringify(factual.colorists) !== (bookRow.colorists_json ?? '[]')) {
      patch.colorists = factual.colorists;
      changedFields.push('colorists');
    }

    let nextSeriesId: string | null | undefined = undefined;
    if (factual.oneShotForced === true) {
      nextSeriesId = null;
    } else if (factual.seriesId !== undefined) {
      if (factual.seriesId === null) {
        nextSeriesId = null;
      } else if (this.findSeriesById(factual.seriesId)) {
        nextSeriesId = factual.seriesId;
      }
    }
    if (nextSeriesId !== undefined && nextSeriesId !== bookRow.series_id) {
      patch.seriesId = nextSeriesId;
      changedFields.push('seriesId');
    }

    if (factual.volumeNumber !== undefined && factual.volumeNumber !== bookRow.volume_number) {
      patch.volumeNumber = factual.volumeNumber;
      changedFields.push('volumeNumber');
    }
    if (factual.volumeLabel !== undefined && factual.volumeLabel !== bookRow.volume_label) {
      patch.volumeLabel = factual.volumeLabel;
      changedFields.push('volumeLabel');
    }
    if (factual.sortOrder !== undefined && factual.sortOrder !== bookRow.sort_order) {
      patch.sortOrder = factual.sortOrder;
      changedFields.push('sortOrder');
    }
    if (factual.isHorsSerie !== undefined && Boolean(factual.isHorsSerie) !== (bookRow.is_hors_serie === 1)) {
      patch.isHorsSerie = Boolean(factual.isHorsSerie);
      changedFields.push('isHorsSerie');
    }
    if (factual.isIntegral !== undefined && Boolean(factual.isIntegral) !== (bookRow.is_integral === 1)) {
      patch.isIntegral = Boolean(factual.isIntegral);
      changedFields.push('isIntegral');
    }
    if (factual.includedVolumes !== undefined || factual.isIntegral === false) {
      const effectiveIsIntegral =
        factual.isIntegral !== undefined ? Boolean(factual.isIntegral) : bookRow.is_integral === 1;
      const nextVols = !effectiveIsIntegral ? [] : parseIncludedVolumeNumbers(factual.includedVolumes ?? []);
      const currentVols = parseIncludedVolumeNumbers(parseJsonStringArray(bookRow.included_volumes_json));
      // Garde-fou anti-régression (ex. Abélard Intégrale 1) : ne jamais écraser une plage renseignée
      // par `[]` lorsqu'un ancien override laisse `isIntegral = true` avec `includedVolumes: []`.
      const wouldEraseIntegralRange = effectiveIsIntegral && nextVols.length === 0 && currentVols.length > 0;
      if (!wouldEraseIntegralRange && JSON.stringify(nextVols) !== JSON.stringify(currentVols)) {
        patch.includedVolumes = nextVols;
        changedFields.push('includedVolumes');
      }
    }
    if (factual.publisher !== undefined && factual.publisher !== bookRow.publisher) {
      patch.publisher = factual.publisher;
      changedFields.push('publisher');
    }
    if (factual.publishYear !== undefined && factual.publishYear !== bookRow.publish_year) {
      patch.publishYear = factual.publishYear;
      changedFields.push('publishYear');
    }
    if (factual.pageCount !== undefined && factual.pageCount !== bookRow.page_count) {
      patch.pageCount = factual.pageCount;
      changedFields.push('pageCount');
    }
    if (factual.mainCategory !== undefined && factual.mainCategory !== bookRow.main_category) {
      patch.mainCategory = factual.mainCategory;
      changedFields.push('mainCategory');
    }

    return { patch, changedFields };
  }

  /**
   * Réaffecte un ISBN d'édition (`book_editions`) vers un autre ouvrage du Catalogue Central
   * (utile pour démêler des ISBN de tomes différents fusionnés à tort sous un ancien titre générique).
   */
  reassignBookEditionIsbn(isbn13: string, targetBookId: string): boolean {
    const res = this.db.run('UPDATE book_editions SET book_id = ? WHERE isbn13 = ?', [targetBookId, isbn13]);
    return res.changes > 0;
  }

  /**
   * Fusionne définitivement deux œuvres doublons du Catalogue Central (`dropBookId` -> `keepBookId`)
   * sans AUCUNE perte pour aucun foyer : transfère éditions ISBN, statuts/surcharges foyers
   * (`owned > wish > none`, couvertures perso & sous-genres préservés), prêts, lectures,
   * réservations cadeaux, alertes nouveautés et correspondances manuelles.
   */
  mergeCatalogBooksAdmin(
    keepBookId: string,
    dropBookId: string,
    now: string
  ): { merged: boolean; movedEditions: number; mergedLibraries: number } {
    if (!keepBookId || !dropBookId || keepBookId === dropBookId) {
      return { merged: false, movedEditions: 0, mergedLibraries: 0 };
    }
    const keep = this.findBookById(keepBookId);
    const drop = this.findBookById(dropBookId);
    if (!keep || !drop) {
      return { merged: false, movedEditions: 0, mergedLibraries: 0 };
    }

    const movedEditions = this.db.run('UPDATE book_editions SET book_id = ? WHERE book_id = ?', [
      keepBookId,
      dropBookId
    ]).changes;

    // Hérite les identifiants/couverture manquants sur la fiche conservée si absents
    const nextCoverKey = keep.cover_key ?? drop.cover_key;
    const nextWikidataQid = keep.wikidata_qid ?? drop.wikidata_qid;
    const nextInventaireUri = keep.inventaire_uri ?? drop.inventaire_uri;
    if (
      nextCoverKey !== keep.cover_key ||
      nextWikidataQid !== keep.wikidata_qid ||
      nextInventaireUri !== keep.inventaire_uri
    ) {
      this.db.run(
        'UPDATE books SET cover_key = ?, wikidata_qid = ?, inventaire_uri = ?, updated_at = ? WHERE id = ?',
        [nextCoverKey, nextWikidataQid, nextInventaireUri, now, keepBookId]
      );
    }

    // Fusion sans perte de `library_books` pour tous les foyers
    const dropLibRows = this.db.all<{
      library_id: string;
      status: 'none' | 'wish' | 'owned';
      wished_by_user_id: string | null;
      overrides_json: string;
      overrides_updated_at: string | null;
      added_at: string;
      deleted_at: string | null;
    }>('SELECT * FROM library_books WHERE book_id = ?', [dropBookId]);

    let mergedLibraries = 0;
    const parseOv = (raw: string | null | undefined): LibraryBookOverrides => {
      if (!raw) return {};
      try {
        const p = JSON.parse(raw);
        return p && typeof p === 'object' ? (p as LibraryBookOverrides) : {};
      } catch {
        return {};
      }
    };
    const statusRank = (st: string, del: string | null): number => {
      if (del || st === 'none') return 0;
      if (st === 'wish') return 1;
      return 2;
    };

    for (const dlb of dropLibRows) {
      const klb = this.db.get<{
        library_id: string;
        status: 'none' | 'wish' | 'owned';
        wished_by_user_id: string | null;
        overrides_json: string;
        overrides_updated_at: string | null;
        added_at: string;
        deleted_at: string | null;
      }>('SELECT * FROM library_books WHERE library_id = ? AND book_id = ? LIMIT 1', [
        dlb.library_id,
        keepBookId
      ]);

      const dOv = parseOv(dlb.overrides_json);
      if (!klb) {
        this.db.run(
          `INSERT INTO library_books (
             library_id, book_id, status, wished_by_user_id, overrides_json, overrides_updated_at, added_at, updated_at, deleted_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            dlb.library_id,
            keepBookId,
            dlb.status,
            dlb.wished_by_user_id,
            dlb.overrides_json,
            dlb.overrides_updated_at,
            dlb.added_at,
            now,
            dlb.deleted_at
          ]
        );
      } else {
        const kOv = parseOv(klb.overrides_json);
        const kRank = statusRank(klb.status, klb.deleted_at);
        const dRank = statusRank(dlb.status, dlb.deleted_at);
        const bestStatus = kRank >= dRank ? (kRank === 0 ? 'none' : klb.status) : dlb.status;
        const bestDeleted = bestStatus === 'none' ? (klb.deleted_at ?? dlb.deleted_at) : null;
        const bestWishedBy =
          bestStatus === 'wish' ? (klb.wished_by_user_id ?? dlb.wished_by_user_id) : null;
        const mergedGenres = Array.from(new Set([...(kOv.genres ?? []), ...(dOv.genres ?? [])]));
        const mergedOv: LibraryBookOverrides = {
          ...dOv,
          ...kOv,
          ...(kOv.coverKey !== undefined ? { coverKey: kOv.coverKey } : dOv.coverKey !== undefined ? { coverKey: dOv.coverKey } : {}),
          ...(mergedGenres.length > 0 ? { genres: mergedGenres } : {})
        };
        // Garde-fou : un ouvrage possédé/souhaité ne doit jamais rester masqué de sa propre série après fusion d'un doublon
        if ((bestStatus === 'owned' || bestStatus === 'wish') && keep.series_id && Array.isArray(mergedOv.hiddenSeriesIds)) {
          mergedOv.hiddenSeriesIds = mergedOv.hiddenSeriesIds.filter((sid) => sid !== keep.series_id);
        }
        const mergedOvJson = JSON.stringify(mergedOv);
        this.db.run(
          `UPDATE library_books
           SET status = ?,
               wished_by_user_id = ?,
               overrides_json = ?,
               overrides_updated_at = COALESCE(?, overrides_updated_at),
               deleted_at = ?,
               updated_at = ?
           WHERE library_id = ? AND book_id = ?`,
          [
            bestStatus,
            bestWishedBy,
            mergedOvJson,
            mergedOvJson !== '{}' ? now : null,
            bestDeleted,
            now,
            dlb.library_id,
            keepBookId
          ]
        );
      }
      mergedLibraries++;
    }
    this.db.run('DELETE FROM library_books WHERE book_id = ?', [dropBookId]);

    // Prêts
    this.db.run('UPDATE loans SET book_id = ?, updated_at = ? WHERE book_id = ?', [keepBookId, now, dropBookId]);

    // États de lecture personnels (PK user_id, book_id)
    this.db.run(
      `INSERT INTO user_reading_states (user_id, book_id, status, rating, notes, updated_at)
       SELECT user_id, ?, status, rating, notes, updated_at
       FROM user_reading_states
       WHERE book_id = ?
       ON CONFLICT (user_id, book_id) DO NOTHING`,
      [keepBookId, dropBookId]
    );
    this.db.run('DELETE FROM user_reading_states WHERE book_id = ?', [dropBookId]);

    // Réservations cadeaux wishlist (PK library_id, book_id)
    this.db.run(
      `INSERT INTO wishlist_reservations (library_id, book_id, reserved_by_user_id, reserved_at)
       SELECT library_id, ?, reserved_by_user_id, reserved_at
       FROM wishlist_reservations
       WHERE book_id = ?
       ON CONFLICT (library_id, book_id) DO NOTHING`,
      [keepBookId, dropBookId]
    );
    this.db.run('DELETE FROM wishlist_reservations WHERE book_id = ?', [dropBookId]);

    // Alertes nouveautés (UNIQUE library_id, book_id)
    this.db.run(
      `DELETE FROM series_release_alerts
       WHERE book_id = ?
         AND EXISTS (
           SELECT 1 FROM series_release_alerts ex
           WHERE ex.library_id = series_release_alerts.library_id AND ex.book_id = ?
         )`,
      [dropBookId, keepBookId]
    );
    this.db.run('UPDATE series_release_alerts SET book_id = ? WHERE book_id = ?', [keepBookId, dropBookId]);

    // Rattrapage manuel (PK library_id, manual_book_id)
    this.db.run(
      `DELETE FROM manual_book_matches
       WHERE manual_book_id = ?
         AND EXISTS (
           SELECT 1 FROM manual_book_matches ex
           WHERE ex.library_id = manual_book_matches.library_id AND ex.manual_book_id = ?
         )`,
      [dropBookId, keepBookId]
    );
    this.db.run('UPDATE manual_book_matches SET manual_book_id = ?, updated_at = ? WHERE manual_book_id = ?', [
      keepBookId,
      now,
      dropBookId
    ]);

    this.db.run("DELETE FROM collective_proposals WHERE target_type = 'book' AND target_id = ?", [dropBookId]);
    this.db.run("DELETE FROM collective_signals WHERE target_type = 'book' AND target_id = ?", [dropBookId]);
    this.db.run('DELETE FROM books WHERE id = ?', [dropBookId]);

    if (keep.series_id) this.recountSeriesVolumes(keep.series_id, now);
    if (drop.series_id && drop.series_id !== keep.series_id) {
      this.recountSeriesVolumes(drop.series_id, now);
    }

    return { merged: true, movedEditions, mergedLibraries };
  }

  /**
   * Fusionne définitivement deux séries doublons du Catalogue Central (`dropSeriesId` -> `keepSeriesId`),
   * réaligne proprement les surcharges Couche 3 des foyers qui référençaient `dropSeriesId`
   * (en conservant 100 % des couvertures perso, sous-genres et statuts) et supprime la série/franchise vide.
   */
  mergeCatalogSeriesAdmin(
    keepSeriesId: string,
    dropSeriesId: string,
    now: string
  ): { merged: boolean; movedBooks: number; updatedLibraryOverrides: number } {
    if (!keepSeriesId || !dropSeriesId || keepSeriesId === dropSeriesId) {
      return { merged: false, movedBooks: 0, updatedLibraryOverrides: 0 };
    }
    const keep = this.findSeriesById(keepSeriesId);
    const drop = this.findSeriesById(dropSeriesId);
    if (!keep || !drop) {
      return { merged: false, movedBooks: 0, updatedLibraryOverrides: 0 };
    }

    const aliases = Array.from(
      new Set([
        ...parseJsonStringArray(keep.aliases_json),
        ...parseJsonStringArray(drop.aliases_json),
        drop.canonical_name
      ].filter((a) => a && a !== keep.canonical_name))
    );
    const authors = Array.from(
      new Set([...parseJsonStringArray(keep.primary_authors_json), ...parseJsonStringArray(drop.primary_authors_json)])
    );
    const bnfIds = Array.from(
      new Set([...parseJsonStringArray(keep.bnf_ensemble_ids_json), ...parseJsonStringArray(drop.bnf_ensemble_ids_json)])
    );
    const nextWikidataQid = keep.wikidata_qid ?? drop.wikidata_qid;

    this.db.run(
      `UPDATE series
       SET aliases_json = ?,
           primary_authors_json = ?,
           bnf_ensemble_ids_json = ?,
           wikidata_qid = ?,
           updated_at = ?
       WHERE id = ?`,
      [JSON.stringify(aliases), JSON.stringify(authors), JSON.stringify(bnfIds), nextWikidataQid, now, keepSeriesId]
    );

    const movedBooks = this.db.run('UPDATE books SET series_id = ?, updated_at = ? WHERE series_id = ?', [
      keepSeriesId,
      now,
      dropSeriesId
    ]).changes;

    // Réaligne les overrides Couche 3 des foyers pointant encore vers `dropSeriesId`
    const affectedOverrides = this.db.all<{ library_id: string; book_id: string; overrides_json: string }>(
      `SELECT library_id, book_id, overrides_json
       FROM library_books
       WHERE overrides_json LIKE ?`,
      [`%${dropSeriesId}%`]
    );
    let updatedLibraryOverrides = 0;
    for (const row of affectedOverrides) {
      try {
        const ov = JSON.parse(row.overrides_json) as LibraryBookOverrides;
        let touched = false;
        const book = this.findBookById(row.book_id);
        if (ov.seriesId === dropSeriesId) {
          if (book && book.series_id === keepSeriesId) {
            delete ov.seriesId;
            delete ov.seriesName;
            if (ov.oneShotForced === false) delete ov.oneShotForced;
          } else {
            ov.seriesId = keepSeriesId;
            ov.seriesName = keep.canonical_name;
          }
          touched = true;
        }
        if (Array.isArray(ov.hiddenSeriesIds) && ov.hiddenSeriesIds.includes(dropSeriesId)) {
          ov.hiddenSeriesIds = Array.from(
            new Set(ov.hiddenSeriesIds.map((id) => (id === dropSeriesId ? keepSeriesId : id)))
          );
          touched = true;
        }
        if (touched) {
          this.db.run(
            'UPDATE library_books SET overrides_json = ?, updated_at = ? WHERE library_id = ? AND book_id = ?',
            [JSON.stringify(ov), now, row.library_id, row.book_id]
          );
          updatedLibraryOverrides++;
        }
      } catch {
        // ignorer JSON invalide
      }
    }

    this.db.run('UPDATE series_release_alerts SET series_id = ? WHERE series_id = ?', [keepSeriesId, dropSeriesId]);
    this.db.run("DELETE FROM collective_proposals WHERE target_type = 'series' AND target_id = ?", [dropSeriesId]);
    this.db.run("DELETE FROM collective_signals WHERE target_type = 'series' AND target_id = ?", [dropSeriesId]);
    this.db.run('DELETE FROM series WHERE id = ?', [dropSeriesId]);

    if (drop.franchise_id && drop.franchise_id !== keep.franchise_id) {
      const rem = Number(
        this.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM series WHERE franchise_id = ?', [drop.franchise_id])
          ?.cnt ?? 0
      );
      if (rem === 0) {
        this.db.run('DELETE FROM franchises WHERE id = ?', [drop.franchise_id]);
      }
    }

    this.recountSeriesVolumes(keepSeriesId, now);
    return { merged: true, movedBooks, updatedLibraryOverrides };
  }

  /**
   * Harmonise la couverture par défaut d'un livre vers celle de l'édition dominante de sa série
   * uniquement si `coverKey` n'est pas verrouillé en Couche 2 Admin ou Couche 1.5 Collectif.
   */
  updateBookCoverAutomaticIfUnlocked(bookId: string, coverKey: string, now: string): boolean {
    const existing = this.findBookById(bookId);
    if (!existing || existing.cover_key === coverKey) return false;
    const locked = new Set([
      ...parseJsonStringArray(existing.locked_fields_json),
      ...parseJsonStringArray(existing.collective_locked_fields_json)
    ]);
    if (locked.has('coverKey')) return false;
    this.db.run('UPDATE books SET cover_key = ?, updated_at = ? WHERE id = ?', [coverKey, now, bookId]);
    return true;
  }

  upsertBookEdition(input: {
    isbn13: string;
    bookId: string;
    publisher: string | null;
    collectionName: string | null;
    publishYear: string | null;
    pageCount: number | null;
    coverKey: string | null;
    source: string;
    now: string;
  }): void {
    this.db.run(
      `INSERT INTO book_editions (
         isbn13, book_id, publisher, collection_name, publish_year, page_count, cover_key, source, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(isbn13) DO UPDATE SET
         book_id = CASE WHEN book_editions.source = 'manual' AND excluded.source != 'manual' THEN excluded.book_id ELSE book_editions.book_id END,
         source = CASE WHEN book_editions.source = 'manual' AND excluded.source != 'manual' THEN excluded.source ELSE book_editions.source END,
         publisher = COALESCE(book_editions.publisher, excluded.publisher),
         collection_name = COALESCE(book_editions.collection_name, excluded.collection_name),
         publish_year = COALESCE(book_editions.publish_year, excluded.publish_year),
         page_count = COALESCE(book_editions.page_count, excluded.page_count),
         cover_key = COALESCE(book_editions.cover_key, excluded.cover_key)`,
      [
        input.isbn13,
        input.bookId,
        input.publisher,
        input.collectionName,
        input.publishYear,
        input.pageCount,
        input.coverKey,
        input.source,
        input.now
      ]
    );
  }

  /**
   * Détache temporairement une édition manuelle avant ingestion officielle de son ISBN-13
   * afin d'éviter que `findBookByIsbn13` ne court-circuite sur l'ancienne fiche manuelle.
   */
  detachManualEdition(isbn13: string, bookId: string): BookEditionRow | null {
    const existing = this.db.get<BookEditionRow>(
      "SELECT * FROM book_editions WHERE isbn13 = ? AND book_id = ? AND source = 'manual' LIMIT 1",
      [isbn13, bookId]
    );
    if (!existing) return null;
    this.db.run("DELETE FROM book_editions WHERE isbn13 = ? AND book_id = ? AND source = 'manual'", [
      isbn13,
      bookId
    ]);
    return existing;
  }

  /**
   * Supprime proprement une fiche créée manuellement (`source_origin = 'manual'`) devenue orpheline
   * après fusion/remplacement (aucun foyer actif ni prêt actif ne la référence).
   */
  deleteOrphanManualBook(bookId: string, now: string): boolean {
    const book = this.findBookById(bookId);
    if (!book || book.source_origin !== 'manual') return false;

    const activeLib = this.db.get<{ cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM library_books WHERE book_id = ? AND status != 'none' AND deleted_at IS NULL",
      [bookId]
    );
    if ((activeLib?.cnt ?? 0) > 0) return false;

    const activeLoans = this.db.get<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM loans WHERE book_id = ? AND returned_at IS NULL',
      [bookId]
    );
    if ((activeLoans?.cnt ?? 0) > 0) return false;

    const seriesId = book.series_id;
    const res = this.db.run("DELETE FROM books WHERE id = ? AND source_origin = 'manual'", [bookId]);
    if (res.changes > 0 && seriesId) {
      this.recountSeriesVolumes(seriesId, now);
    }
    return res.changes > 0;
  }

  /**
   * Recherche SQLite exhaustive et propre sur le Catalogue Central (`books` + `book_editions` + `series`).
   * Filtre strictement les livres manuels privés d'autres foyers (SEC-09) : seuls les livres centraux
   * (`private_library_id IS NULL`) et ceux du foyer appelant (`viewerLibraryId`) sont visibles.
   */
  searchLocalCatalog(criteria: {
    titleNorm?: string;
    seriesNorm?: string;
    volumeNumber?: number | null;
    authorNorm?: string;
    collectionNorm?: string;
    publisherNorm?: string;
    viewerLibraryId?: string | null;
    limit?: number;
  }): { series: SeriesRow[]; books: BookRow[] } {
    const limit = criteria.limit ?? 40;
    const viewerLib = criteria.viewerLibraryId ?? null;

    // 1. Recherche Séries (unifie & et et via extractFranchiseBaseName)
    const seriesClauses: string[] = [];
    const seriesParams: Array<string | number> = [];

    // Masque les séries privées d'autres foyers et celles qui ne contiennent que des livres manuels privés d'autres foyers
    if (viewerLib) {
      seriesClauses.push(
        `((private_library_id IS NULL OR private_library_id = ?) AND (is_complete_expanded = 1 OR wikidata_qid IS NOT NULL OR bnf_ensemble_ids_json != '[]' OR private_library_id = ? OR EXISTS (SELECT 1 FROM books b_vis WHERE b_vis.series_id = series.id AND (b_vis.private_library_id IS NULL OR b_vis.private_library_id = ?)) OR NOT EXISTS (SELECT 1 FROM books b_any WHERE b_any.series_id = series.id)))`
      );
      seriesParams.push(viewerLib, viewerLib, viewerLib);
    } else {
      seriesClauses.push(
        `(private_library_id IS NULL AND (is_complete_expanded = 1 OR wikidata_qid IS NOT NULL OR bnf_ensemble_ids_json != '[]' OR EXISTS (SELECT 1 FROM books b_vis WHERE b_vis.series_id = series.id AND b_vis.private_library_id IS NULL) OR NOT EXISTS (SELECT 1 FROM books b_any WHERE b_any.series_id = series.id)))`
      );
    }

    const rawSeriesNeedle = criteria.seriesNorm || criteria.titleNorm;
    const seriesNeedle = rawSeriesNeedle
      ? rawSeriesNeedle.replace(/\s*&\s*/g, ' et ').replace(/\s+/g, ' ').trim()
      : undefined;
    const hasSeriesFilter = Boolean(seriesNeedle);
    if (seriesNeedle) {
      seriesClauses.push('(normalized_key LIKE ? OR lower(canonical_name) LIKE ? OR lower(aliases_json) LIKE ?)');
      const pat = `%${seriesNeedle}%`;
      seriesParams.push(pat, pat, pat);
    }

    let seriesRows: SeriesRow[] = [];
    if (hasSeriesFilter) {
      seriesRows = this.db.all<SeriesRow>(
        `SELECT * FROM series WHERE ${seriesClauses.join(' AND ')} ORDER BY known_volumes_count DESC, canonical_name ASC LIMIT ?`,
        [...seriesParams, criteria.authorNorm ? 200 : 20]
      );
    } else if (criteria.authorNorm) {
      seriesRows = this.db.all<SeriesRow>(
        `SELECT * FROM series WHERE ${seriesClauses.join(' AND ')} ORDER BY known_volumes_count DESC, canonical_name ASC LIMIT 500`,
        seriesParams
      );
    }

    if (criteria.authorNorm) {
      const targetAuthor = criteria.authorNorm;
      seriesRows = seriesRows
        .filter((s) => parseJsonStringArray(s.primary_authors_json).some((a) => matchesAuthorName(a, targetAuthor)))
        .slice(0, 40);
    }

    // 2. Recherche Livres (jointure optionnelle sur series & editions)
    const bookClauses: string[] = [];
    const bookParams: Array<string | number> = [];
    const matchedSeriesIds = seriesRows.map((s) => s.id);

    // Si l'utilisateur a tapé un nom de série dans le champ "Titre" (ex. Titre="Lucky Luke", Tome=10),
    // inclure aussi les livres appartenant aux séries locales correspondantes !
    if (criteria.titleNorm && !criteria.seriesNorm && matchedSeriesIds.length > 0) {
      const placeholders = matchedSeriesIds.map(() => '?').join(', ');
      bookClauses.push(`(b.normalized_title LIKE ? OR lower(b.title) LIKE ? OR b.series_id IN (${placeholders}))`);
      const pat = `%${criteria.titleNorm}%`;
      bookParams.push(pat, pat, ...matchedSeriesIds);
    } else if (criteria.titleNorm) {
      bookClauses.push('(b.normalized_title LIKE ? OR lower(b.title) LIKE ?)');
      const pat = `%${criteria.titleNorm}%`;
      bookParams.push(pat, pat);
    }
    if (criteria.seriesNorm) {
      const sPat = `%${criteria.seriesNorm.replace(/\s*&\s*/g, ' et ').trim()}%`;
      bookClauses.push('(s.normalized_key LIKE ? OR lower(s.canonical_name) LIKE ? OR lower(s.aliases_json) LIKE ?)');
      bookParams.push(sPat, sPat, sPat);
    }
    if (criteria.volumeNumber !== undefined && criteria.volumeNumber !== null) {
      // Retourne le tome unitaire exact ET toute intégrale qui inclut ce numéro de tome !
      const volStr = String(criteria.volumeNumber);
      bookClauses.push(
        `(b.volume_number = ? OR (b.is_integral = 1 AND b.included_volumes_json LIKE ?))`
      );
      bookParams.push(criteria.volumeNumber, `%"${volStr}"%`);
    }
    if (criteria.collectionNorm) {
      bookClauses.push('(lower(COALESCE(b.collection_name, \'\')) LIKE ? OR EXISTS (SELECT 1 FROM book_editions be WHERE be.book_id = b.id AND lower(COALESCE(be.collection_name, \'\')) LIKE ?))');
      const pat = `%${criteria.collectionNorm}%`;
      bookParams.push(pat, pat);
    }
    if (criteria.publisherNorm) {
      bookClauses.push('(lower(COALESCE(b.publisher, \'\')) LIKE ? OR EXISTS (SELECT 1 FROM book_editions be WHERE be.book_id = b.id AND lower(COALESCE(be.publisher, \'\')) LIKE ?))');
      const pat = `%${criteria.publisherNorm}%`;
      bookParams.push(pat, pat);
    }

    const visibilityClause = viewerLib
      ? '(b.private_library_id IS NULL OR b.private_library_id = ?)'
      : 'b.private_library_id IS NULL';

    let bookRows: BookRow[] = [];
    if (bookClauses.length > 0) {
      const whereSql = `${visibilityClause} AND ${bookClauses.join(' AND ')}`;
      const queryParams = viewerLib ? [viewerLib, ...bookParams] : bookParams;
      bookRows = this.db.all<BookRow>(
        `SELECT b.*
         FROM books b
         LEFT JOIN series s ON s.id = b.series_id
         WHERE ${whereSql}
         ORDER BY b.updated_at DESC
         LIMIT ?`,
        [...queryParams, criteria.authorNorm ? Math.max(limit * 4, 300) : limit]
      );
    } else if (criteria.authorNorm) {
      // Filtrage auteur en TypeScript via matchesAuthorName (insensible aux accents/tirets/ordre, ex: Hergé, Jean-Pierre Gibrat)
      bookRows = viewerLib
        ? this.db.all<BookRow>(
            'SELECT * FROM books WHERE private_library_id IS NULL OR private_library_id = ? ORDER BY updated_at DESC LIMIT 2000',
            [viewerLib]
          )
        : this.db.all<BookRow>(
            'SELECT * FROM books WHERE private_library_id IS NULL ORDER BY updated_at DESC LIMIT 2000'
          );
    }

    if (criteria.authorNorm) {
      const targetAuthor = criteria.authorNorm;
      bookRows = bookRows
        .filter((b) => {
          const allCreators = [
            ...parseJsonStringArray(b.authors_json),
            ...parseJsonStringArray(b.scriptwriters_json),
            ...parseJsonStringArray(b.illustrators_json),
            ...parseJsonStringArray(b.colorists_json)
          ];
          return allCreators.some((a) => matchesAuthorName(a, targetAuthor));
        })
        .slice(0, limit);
    }

    return { series: seriesRows, books: bookRows };
  }

  /**
   * Recherche O(1) d'une couverture WebP déjà présente sur un autre découpage de la même franchise
   * pour le même titre normalisé et le même type (tome unitaire vs intégrale).
   */
  findFranchiseCoverByNormalizedTitle(
    franchiseId: string,
    normalizedTitle: string,
    isIntegral: boolean,
    excludeBookId?: string
  ): string | null {
    if (!franchiseId || !normalizedTitle) return null;
    const integralFlag = isIntegral ? 1 : 0;
    const row = excludeBookId
      ? this.db.get<{ cover_key: string }>(
          `SELECT b.cover_key
           FROM books b
           JOIN series s ON s.id = b.series_id
           WHERE s.franchise_id = ?
             AND b.normalized_title = ?
             AND b.is_integral = ?
             AND b.cover_key IS NOT NULL
             AND b.private_library_id IS NULL
             AND b.id != ?
           ORDER BY b.updated_at DESC
           LIMIT 1`,
          [franchiseId, normalizedTitle, integralFlag, excludeBookId]
        )
      : this.db.get<{ cover_key: string }>(
          `SELECT b.cover_key
           FROM books b
           JOIN series s ON s.id = b.series_id
           WHERE s.franchise_id = ?
             AND b.normalized_title = ?
             AND b.is_integral = ?
             AND b.cover_key IS NOT NULL
             AND b.private_library_id IS NULL
           ORDER BY b.updated_at DESC
           LIMIT 1`,
          [franchiseId, normalizedTitle, integralFlag]
        );
    return row?.cover_key ?? null;
  }

  /**
   * Liste légère des ouvrages disposant déjà d'une couverture dans une franchise donnée.
   */
  listCoveredBooksInFranchise(
    franchiseId: string
  ): Array<{ id: string; title: string; normalized_title: string; is_integral: number; cover_key: string }> {
    if (!franchiseId) return [];
    return this.db.all<{ id: string; title: string; normalized_title: string; is_integral: number; cover_key: string }>(
      `SELECT b.id, b.title, b.normalized_title, b.is_integral, b.cover_key
       FROM books b
       JOIN series s ON s.id = b.series_id
       WHERE s.franchise_id = ?
         AND b.cover_key IS NOT NULL
         AND b.private_library_id IS NULL
       ORDER BY b.updated_at DESC
       LIMIT 300`,
      [franchiseId]
    );
  }

  /**
   * Recherche locale d'ouvrages déjà couverts portant le même titre normalisé (ex. réédition kiosque
   * vs série canonique sous un autre libellé de franchise), filtrés ensuite par auteur / série.
   */
  listCoveredBooksByNormalizedTitle(
    normalizedTitle: string,
    isIntegral: boolean,
    excludeBookId?: string
  ): Array<{ id: string; series_id: string | null; title: string; authors_json: string; cover_key: string }> {
    if (!normalizedTitle) return [];
    const integralFlag = isIntegral ? 1 : 0;
    if (excludeBookId) {
      return this.db.all<{
        id: string;
        series_id: string | null;
        title: string;
        authors_json: string;
        cover_key: string;
      }>(
        `SELECT id, series_id, title, authors_json, cover_key
         FROM books
         WHERE normalized_title = ?
           AND is_integral = ?
           AND cover_key IS NOT NULL
           AND private_library_id IS NULL
           AND id != ?
         ORDER BY updated_at DESC
         LIMIT 15`,
        [normalizedTitle, integralFlag, excludeBookId]
      );
    }
    return this.db.all<{
      id: string;
      series_id: string | null;
      title: string;
      authors_json: string;
      cover_key: string;
    }>(
      `SELECT id, series_id, title, authors_json, cover_key
       FROM books
       WHERE normalized_title = ?
         AND is_integral = ?
         AND cover_key IS NOT NULL
         AND private_library_id IS NULL
       ORDER BY updated_at DESC
       LIMIT 15`,
      [normalizedTitle, integralFlag]
    );
  }

  /**
   * Retourne les identifiants de séries comportant encore des tomes sans couverture (rattrapage nocturne CRON).
   */
  listSeriesIdsWithMissingCovers(limit = 5): string[] {
    const rows = this.db.all<{ series_id: string }>(
      `SELECT b.series_id
       FROM books b
       WHERE b.series_id IS NOT NULL
         AND b.cover_key IS NULL
         AND b.private_library_id IS NULL
       GROUP BY b.series_id
       ORDER BY COUNT(*) DESC
       LIMIT ?`,
      [limit]
    );
    return rows.map((r) => r.series_id);
  }
}

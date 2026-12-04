// src/server/repositories/admin.repo.ts
// Repository SQL standard dédié aux requêtes d'administration (Console Admin Couche 2, vue d'ensemble, comptes, logs).

import type {
  AdminCatalogSortKey,
  AdminRecentActivityType,
  BackgroundJobStatus,
  BookMainCategory
} from '../../shared/types/domain.types';
import type { DatabaseAdapter } from '../db/database.adapter';
import type { BackgroundJobRow } from './job.repo';

export interface AdminOverviewRow {
  usersCount: number;
  librariesCount: number;
  booksCount: number;
  editionsCount: number;
  seriesCount: number;
  franchisesCount: number;
  coversCount: number;
  coversTotalBytes: number;
  jobsCount: number;
  logsCount: number;
  cronRuns: Array<{ job_name: string; last_run_key: string; last_run_at: string; status: string }>;
}

export interface AdminRollingActivityRow {
  newCatalogBooks24h: number;
  newCatalogBooks7d: number;
  newCatalogBooks30d: number;
  newHouseholdAdditions24h: number;
  newHouseholdAdditions7d: number;
  newHouseholdAdditions30d: number;
  newUsers7d: number;
  newUsers30d: number;
  activeLibraries7d: number;
  activeLibraries30d: number;
}

export interface AdminCatalogHealthRow {
  ownedTotalAcrossLibraries: number;
  wishedTotalAcrossLibraries: number;
  activeCatalogBooksCount: number;
  booksWithCoverCount: number;
  booksInSeriesCount: number;
  sharedBooksCount: number;
}

export interface AdminRecentActivityJobRow {
  id: string;
  type: AdminRecentActivityType;
  user_id: string | null;
  username: string | null;
  library_name: string | null;
  status: BackgroundJobStatus;
  progress_done: number;
  progress_total: number;
  result_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface AdminUserLatestImportRow {
  user_id: string;
  status: BackgroundJobStatus;
  progress_done: number;
  progress_total: number;
  result_json: string | null;
  created_at: string;
}

export interface AdminCatalogBookRow {
  id: string;
  title: string;
  series_id: string | null;
  series_name: string | null;
  volume_number: number | null;
  authors_json: string;
  scriptwriters_json: string;
  illustrators_json: string;
  colorists_json: string;
  publisher: string | null;
  publish_year: string | null;
  main_category: BookMainCategory;
  subgenres_json: string;
  cover_key: string | null;
  locked_fields_json: string;
  households_count: number;
  created_at: string;
  updated_at: string;
}

export interface AdminUserRow {
  id: string;
  username: string;
  email: string;
  is_admin: number;
  banned_at: string | null;
  created_at: string;
  library_id: string | null;
  library_name: string | null;
  month_key: string | null;
  month_used: number | null;
  day_key: string | null;
  day_used: number | null;
  total_used: number | null;
  owned_count: number;
  wished_count: number;
  imports_count: number;
  last_library_activity_at: string | null;
  last_job_activity_at: string | null;
}

export interface AdminPipelineLogRow {
  id: number;
  trace_id: string;
  channel: string;
  stage: string;
  step: string;
  status: string;
  duration_ms: number | null;
  summary: string;
  payload_json: string | null;
  created_at: string;
}

export interface AdminCatalogBookPatchFields {
  title?: string;
  normalizedTitle?: string;
  authorsJson?: string;
  scriptwritersJson?: string;
  illustratorsJson?: string;
  coloristsJson?: string;
  seriesId?: string | null;
  volumeNumber?: number | null;
  volumeLabel?: string | null;
  sortOrder?: number | null;
  publisher?: string | null;
  publishYear?: string | null;
  mainCategory?: BookMainCategory;
  subgenresJson?: string;
  coverKey?: string | null;
  lockedFieldsJson: string;
  updatedAt: string;
}

export interface AdminCreatorBackfillBookRow {
  id: string;
  title: string;
  main_category: BookMainCategory;
  authors_json: string;
  scriptwriters_json: string;
  illustrators_json: string;
  colorists_json: string;
  wikidata_qid: string | null;
  locked_fields_json: string;
  isbns_csv: string | null;
}

export class AdminRepository {
  private readonly db: DatabaseAdapter;

  constructor(db: DatabaseAdapter) {
    this.db = db;
  }

  getOverviewCounts(): AdminOverviewRow {
    const count = (table: string) =>
      Number(this.db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ${table}`)?.cnt ?? 0);
    const coverBytes = Number(
      this.db.get<{ total: number }>('SELECT COALESCE(SUM(byte_size), 0) AS total FROM covers')?.total ?? 0
    );
    const cronRuns = this.db.all<{ job_name: string; last_run_key: string; last_run_at: string; status: string }>(
      'SELECT job_name, last_run_key, last_run_at, status FROM cron_runs ORDER BY job_name ASC'
    );

    return {
      usersCount: count('users'),
      librariesCount: count('libraries'),
      booksCount: count('books'),
      editionsCount: count('book_editions'),
      seriesCount: count('series'),
      franchisesCount: count('franchises'),
      coversCount: count('covers'),
      coversTotalBytes: coverBytes,
      jobsCount: count('background_jobs'),
      logsCount: count('pipeline_logs'),
      cronRuns
    };
  }

  getRollingActivityCounts(cutoffs: {
    since24h: string;
    since7d: string;
    since30d: string;
  }): AdminRollingActivityRow {
    const scalar = (sql: string, params: Array<string | number>) =>
      Number(this.db.get<{ cnt: number }>(sql, params)?.cnt ?? 0);

    return {
      newCatalogBooks24h: scalar('SELECT COUNT(*) AS cnt FROM books WHERE created_at >= ?', [cutoffs.since24h]),
      newCatalogBooks7d: scalar('SELECT COUNT(*) AS cnt FROM books WHERE created_at >= ?', [cutoffs.since7d]),
      newCatalogBooks30d: scalar('SELECT COUNT(*) AS cnt FROM books WHERE created_at >= ?', [cutoffs.since30d]),
      newHouseholdAdditions24h: scalar(
        "SELECT COUNT(*) AS cnt FROM library_books WHERE deleted_at IS NULL AND status IN ('owned', 'wish') AND added_at >= ?",
        [cutoffs.since24h]
      ),
      newHouseholdAdditions7d: scalar(
        "SELECT COUNT(*) AS cnt FROM library_books WHERE deleted_at IS NULL AND status IN ('owned', 'wish') AND added_at >= ?",
        [cutoffs.since7d]
      ),
      newHouseholdAdditions30d: scalar(
        "SELECT COUNT(*) AS cnt FROM library_books WHERE deleted_at IS NULL AND status IN ('owned', 'wish') AND added_at >= ?",
        [cutoffs.since30d]
      ),
      newUsers7d: scalar('SELECT COUNT(*) AS cnt FROM users WHERE created_at >= ?', [cutoffs.since7d]),
      newUsers30d: scalar('SELECT COUNT(*) AS cnt FROM users WHERE created_at >= ?', [cutoffs.since30d]),
      activeLibraries7d: scalar(
        "SELECT COUNT(DISTINCT library_id) AS cnt FROM library_books WHERE deleted_at IS NULL AND updated_at >= ?",
        [cutoffs.since7d]
      ),
      activeLibraries30d: scalar(
        "SELECT COUNT(DISTINCT library_id) AS cnt FROM library_books WHERE deleted_at IS NULL AND updated_at >= ?",
        [cutoffs.since30d]
      )
    };
  }

  getCatalogHealthCounts(): AdminCatalogHealthRow {
    const scalar = (sql: string) => Number(this.db.get<{ cnt: number }>(sql)?.cnt ?? 0);
    return {
      ownedTotalAcrossLibraries: scalar(
        "SELECT COUNT(*) AS cnt FROM library_books WHERE deleted_at IS NULL AND status = 'owned'"
      ),
      wishedTotalAcrossLibraries: scalar(
        "SELECT COUNT(*) AS cnt FROM library_books WHERE deleted_at IS NULL AND status = 'wish'"
      ),
      activeCatalogBooksCount: scalar(
        "SELECT COUNT(DISTINCT book_id) AS cnt FROM library_books WHERE deleted_at IS NULL AND status IN ('owned', 'wish')"
      ),
      booksWithCoverCount: scalar('SELECT COUNT(*) AS cnt FROM books WHERE cover_key IS NOT NULL'),
      booksInSeriesCount: scalar('SELECT COUNT(*) AS cnt FROM books WHERE series_id IS NOT NULL'),
      sharedBooksCount: scalar(
        `SELECT COUNT(*) AS cnt FROM (
           SELECT book_id
           FROM library_books
           WHERE deleted_at IS NULL AND status IN ('owned', 'wish')
           GROUP BY book_id
           HAVING COUNT(DISTINCT library_id) >= 2
         ) shared_books`
      )
    };
  }

  listCatalogCategoryBreakdown(): Array<{ main_category: BookMainCategory; cnt: number }> {
    return this.db.all<{ main_category: BookMainCategory; cnt: number }>(
      `SELECT main_category, COUNT(*) AS cnt
       FROM books
       GROUP BY main_category
       ORDER BY cnt DESC, main_category ASC`
    );
  }

  getCatalogEvolutionRaw(sinceIso: string): {
    baselineCatalogBooks: number;
    catalogDailyCounts: Array<{ day: string; cnt: number }>;
    householdDailyCounts: Array<{ day: string; cnt: number }>;
  } {
    const baselineCatalogBooks = Number(
      this.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM books WHERE created_at < ?', [sinceIso])?.cnt ?? 0
    );
    const catalogDailyCounts = this.db.all<{ day: string; cnt: number }>(
      `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS cnt
       FROM books
       WHERE created_at >= ?
       GROUP BY substr(created_at, 1, 10)
       ORDER BY day ASC`,
      [sinceIso]
    );
    const householdDailyCounts = this.db.all<{ day: string; cnt: number }>(
      `SELECT substr(added_at, 1, 10) AS day, COUNT(*) AS cnt
       FROM library_books
       WHERE deleted_at IS NULL AND status IN ('owned', 'wish') AND added_at >= ?
       GROUP BY substr(added_at, 1, 10)
       ORDER BY day ASC`,
      [sinceIso]
    );
    return { baselineCatalogBooks, catalogDailyCounts, householdDailyCounts };
  }

  listRecentBulkActivityJobs(limit = 20): AdminRecentActivityJobRow[] {
    return this.db.all<AdminRecentActivityJobRow>(
      `SELECT j.id, j.type, j.user_id, u.username, l.name AS library_name,
              j.status, j.progress_done, j.progress_total, j.result_json,
              j.created_at, j.updated_at
       FROM background_jobs j
       LEFT JOIN users u ON u.id = j.user_id
       LEFT JOIN libraries l ON l.id = j.library_id
       WHERE j.type IN ('collection_import', 'photo_commit', 'voice_commit', 'series_batch_commit')
       ORDER BY CASE WHEN j.status IN ('running', 'pending') THEN 0 ELSE 1 END ASC,
                j.created_at DESC
       LIMIT ?`,
      [limit]
    );
  }

  countActiveCollectionImports(): number {
    return Number(
      this.db.get<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM background_jobs WHERE type = 'collection_import' AND status IN ('pending', 'running')"
      )?.cnt ?? 0
    );
  }

  listLatestImportByUser(): AdminUserLatestImportRow[] {
    return this.db.all<AdminUserLatestImportRow>(
      `SELECT j.user_id, j.status, j.progress_done, j.progress_total, j.result_json, j.created_at
       FROM background_jobs j
       WHERE j.type = 'collection_import' AND j.user_id IS NOT NULL
       ORDER BY j.created_at DESC`
    );
  }

  countEditions(): number {
    return Number(this.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM book_editions')?.cnt ?? 0);
  }

  listBooksForCreatorRolesBackfill(): AdminCreatorBackfillBookRow[] {
    return this.db.all<AdminCreatorBackfillBookRow>(
      `SELECT b.id, b.title, b.main_category, b.authors_json,
              b.scriptwriters_json, b.illustrators_json, b.colorists_json,
              b.wikidata_qid, b.locked_fields_json,
              GROUP_CONCAT(be.isbn13, ',') AS isbns_csv
       FROM books b
       LEFT JOIN book_editions be ON be.book_id = b.id
       GROUP BY b.id
       ORDER BY b.id ASC`
    );
  }

  listAllCatalogBooksForBackfill(): Array<{
    id: string;
    title: string;
    is_integral: number;
    included_volumes_json: string;
    description: string | null;
    locked_fields_json: string;
    collective_locked_fields_json: string;
  }> {
    return this.db.all(
      `SELECT id, title, is_integral, included_volumes_json, description, locked_fields_json, collective_locked_fields_json
       FROM books
       ORDER BY id ASC`
    );
  }

  updateBookCreatorRoles(
    bookId: string,
    fields: { scriptwritersJson: string; illustratorsJson: string; coloristsJson: string; updatedAt: string }
  ): void {
    this.db.run(
      `UPDATE books
       SET scriptwriters_json = ?, illustrators_json = ?, colorists_json = ?, updated_at = ?
       WHERE id = ?`,
      [fields.scriptwritersJson, fields.illustratorsJson, fields.coloristsJson, fields.updatedAt, bookId]
    );
  }

  listExternalCacheBySource(source: string): Array<{ cache_key: string; response_json: string }> {
    return this.db.all<{ cache_key: string; response_json: string }>(
      `SELECT cache_key, response_json
       FROM external_cache
       WHERE source = ?`,
      [source]
    );
  }

  listCatalogBooks(input: {
    searchNormalized?: string;
    searchRaw?: string;
    filter?: 'all' | 'no_cover' | 'no_series';
    category?: string;
    sort?: AdminCatalogSortKey;
    limit: number;
    offset: number;
  }): { total: number; rows: AdminCatalogBookRow[] } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (input.searchNormalized && input.searchRaw) {
      const needle = `%${input.searchNormalized}%`;
      clauses.push(
        "(b.normalized_title LIKE ? OR lower(b.authors_json) LIKE ? OR lower(COALESCE(s.canonical_name, '')) LIKE ? OR EXISTS (SELECT 1 FROM book_editions be WHERE be.book_id = b.id AND be.isbn13 LIKE ?))"
      );
      params.push(needle, needle, needle, `%${input.searchRaw}%`);
    }
    if (input.filter === 'no_cover') {
      clauses.push('b.cover_key IS NULL');
    } else if (input.filter === 'no_series') {
      clauses.push('b.series_id IS NULL');
    }
    if (input.category) {
      clauses.push('b.main_category = ?');
      params.push(input.category);
    }

    let orderBySql: string;
    switch (input.sort) {
      case 'created_desc':
        orderBySql = 'b.created_at DESC, b.id DESC';
        break;
      case 'created_asc':
        orderBySql = 'b.created_at ASC, b.id ASC';
        break;
      case 'publish_year_desc':
        orderBySql =
          "CASE WHEN b.publish_year IS NULL OR TRIM(b.publish_year) = '' THEN 1 ELSE 0 END ASC, CAST(b.publish_year AS INTEGER) DESC, b.publish_year DESC, b.normalized_title ASC";
        break;
      case 'publish_year_asc':
        orderBySql =
          "CASE WHEN b.publish_year IS NULL OR TRIM(b.publish_year) = '' THEN 1 ELSE 0 END ASC, CAST(b.publish_year AS INTEGER) ASC, b.publish_year ASC, b.normalized_title ASC";
        break;
      case 'category_asc':
        orderBySql = 'b.main_category ASC, b.normalized_title ASC, b.id ASC';
        break;
      case 'title_asc':
        orderBySql = 'b.normalized_title ASC, b.id ASC';
        break;
      case 'title_desc':
        orderBySql = 'b.normalized_title DESC, b.id DESC';
        break;
      case 'series_asc':
        orderBySql =
          "CASE WHEN s.canonical_name IS NULL OR TRIM(s.canonical_name) = '' THEN 1 ELSE 0 END ASC, lower(COALESCE(s.canonical_name, '')) ASC, CASE WHEN b.sort_order IS NULL THEN 1 ELSE 0 END ASC, b.sort_order ASC, b.volume_number ASC, b.normalized_title ASC";
        break;
      case 'households_desc':
        orderBySql = 'households_count DESC, b.updated_at DESC, b.id DESC';
        break;
      case 'updated_desc':
      default:
        orderBySql = 'b.updated_at DESC, b.id DESC';
        break;
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const totalRow = this.db.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM books b LEFT JOIN series s ON s.id = b.series_id ${whereSql}`,
      params
    );

    const rows = this.db.all<AdminCatalogBookRow>(
      `SELECT b.id, b.title, b.series_id, s.canonical_name AS series_name, b.volume_number,
              b.authors_json, b.scriptwriters_json, b.illustrators_json, b.colorists_json,
              b.publisher, b.publish_year, b.main_category, b.subgenres_json,
              b.cover_key, b.locked_fields_json,
              (SELECT COUNT(*) FROM library_books lb WHERE lb.book_id = b.id AND lb.deleted_at IS NULL AND lb.status IN ('owned', 'wish')) AS households_count,
              b.created_at,
              b.updated_at
       FROM books b
       LEFT JOIN series s ON s.id = b.series_id
       ${whereSql}
       ORDER BY ${orderBySql}
       LIMIT ? OFFSET ?`,
      [...params, input.limit, input.offset]
    );

    return { total: Number(totalRow?.cnt ?? 0), rows };
  }

  updateCatalogBookLocked(bookId: string, fields: AdminCatalogBookPatchFields): void {
    const sets: string[] = [];
    const vals: Array<string | number | null> = [];

    if (fields.title !== undefined && fields.normalizedTitle !== undefined) {
      sets.push('title = ?', 'normalized_title = ?');
      vals.push(fields.title, fields.normalizedTitle);
    }
    if (fields.authorsJson !== undefined) {
      sets.push('authors_json = ?');
      vals.push(fields.authorsJson);
    }
    if (fields.scriptwritersJson !== undefined) {
      sets.push('scriptwriters_json = ?');
      vals.push(fields.scriptwritersJson);
    }
    if (fields.illustratorsJson !== undefined) {
      sets.push('illustrators_json = ?');
      vals.push(fields.illustratorsJson);
    }
    if (fields.coloristsJson !== undefined) {
      sets.push('colorists_json = ?');
      vals.push(fields.coloristsJson);
    }
    if (fields.seriesId !== undefined) {
      sets.push('series_id = ?');
      vals.push(fields.seriesId);
    }
    if (fields.volumeNumber !== undefined) {
      sets.push('volume_number = ?', 'volume_label = ?', 'sort_order = ?');
      vals.push(fields.volumeNumber, fields.volumeLabel ?? null, fields.sortOrder ?? null);
    }
    if (fields.publisher !== undefined) {
      sets.push('publisher = ?');
      vals.push(fields.publisher);
    }
    if (fields.publishYear !== undefined) {
      sets.push('publish_year = ?');
      vals.push(fields.publishYear);
    }
    if (fields.mainCategory !== undefined) {
      sets.push('main_category = ?');
      vals.push(fields.mainCategory);
    }
    if (fields.subgenresJson !== undefined) {
      sets.push('subgenres_json = ?');
      vals.push(fields.subgenresJson);
    }
    if (fields.coverKey !== undefined) {
      sets.push('cover_key = ?');
      vals.push(fields.coverKey);
    }

    sets.push('locked_fields_json = ?', 'updated_at = ?');
    vals.push(fields.lockedFieldsJson, fields.updatedAt, bookId);

    this.db.run(`UPDATE books SET ${sets.join(', ')} WHERE id = ?`, vals);
  }

  deleteCatalogBooksByIds(bookIds: string[]): {
    deletedBooksCount: number;
    touchedSeriesIds: string[];
    deletedIsbns: string[];
  } {
    const touchedSeries = new Set<string>();
    const deletedIsbns = new Set<string>();
    let deletedBooksCount = 0;

    for (const bookId of bookIds) {
      const bookRow = this.db.get<{ id: string; series_id: string | null }>(
        'SELECT id, series_id FROM books WHERE id = ? LIMIT 1',
        [bookId]
      );
      if (!bookRow) continue;
      if (bookRow.series_id) touchedSeries.add(bookRow.series_id);

      const eds = this.db.all<{ isbn13: string }>(
        'SELECT isbn13 FROM book_editions WHERE book_id = ?',
        [bookId]
      );
      for (const ed of eds) {
        if (ed.isbn13) deletedIsbns.add(ed.isbn13);
      }

      const res = this.db.run('DELETE FROM books WHERE id = ?', [bookId]);
      deletedBooksCount += res.changes;
      this.db.run("DELETE FROM collective_proposals WHERE target_type = 'book' AND target_id = ?", [bookId]);
      this.db.run("DELETE FROM collective_signals WHERE target_type = 'book' AND target_id = ?", [bookId]);
    }

    return {
      deletedBooksCount,
      touchedSeriesIds: Array.from(touchedSeries),
      deletedIsbns: Array.from(deletedIsbns)
    };
  }

  cleanupOrphanSeriesAndFranchises(candidateSeriesIds: string[]): {
    deletedSeriesCount: number;
    deletedFranchisesCount: number;
  } {
    const candidateFranchiseIds = new Set<string>();
    let deletedSeriesCount = 0;

    for (const seriesId of candidateSeriesIds) {
      const remaining = Number(
        this.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM books WHERE series_id = ?', [seriesId])?.cnt ?? 0
      );
      if (remaining === 0) {
        const serRow = this.db.get<{ franchise_id: string | null }>(
          'SELECT franchise_id FROM series WHERE id = ? LIMIT 1',
          [seriesId]
        );
        if (serRow?.franchise_id) candidateFranchiseIds.add(serRow.franchise_id);
        deletedSeriesCount += this.db.run('DELETE FROM series WHERE id = ?', [seriesId]).changes;
        this.db.run("DELETE FROM collective_proposals WHERE target_type = 'series' AND target_id = ?", [seriesId]);
        this.db.run("DELETE FROM collective_signals WHERE target_type = 'series' AND target_id = ?", [seriesId]);
      } else {
        this.db.run('UPDATE series SET known_volumes_count = ? WHERE id = ?', [remaining, seriesId]);
      }
    }

    let deletedFranchisesCount = 0;
    for (const franchiseId of candidateFranchiseIds) {
      const remainingSeries = Number(
        this.db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM series WHERE franchise_id = ?', [franchiseId])
          ?.cnt ?? 0
      );
      if (remainingSeries === 0) {
        deletedFranchisesCount += this.db.run('DELETE FROM franchises WHERE id = ?', [franchiseId]).changes;
      }
    }

    return { deletedSeriesCount, deletedFranchisesCount };
  }

  purgeExternalCacheByIsbns(isbns: string[]): number {
    let purged = 0;
    for (const isbn of isbns) {
      if (!isbn) continue;
      purged += this.db.run('DELETE FROM external_cache WHERE cache_key LIKE ?', [`%${isbn}%`]).changes;
    }
    return purged;
  }

  listUsersWithLibraryAndAi(): AdminUserRow[] {
    return this.db.all<AdminUserRow>(
      `SELECT u.id, u.username, u.email, u.is_admin, u.banned_at, u.created_at,
              l.id AS library_id,
              l.name AS library_name,
              ai.month_key, ai.month_used, ai.day_key, ai.day_used, ai.total_used,
              COALESCE((SELECT COUNT(*) FROM library_books lb WHERE lb.library_id = l.id AND lb.deleted_at IS NULL AND lb.status = 'owned'), 0) AS owned_count,
              COALESCE((SELECT COUNT(*) FROM library_books lb WHERE lb.library_id = l.id AND lb.deleted_at IS NULL AND lb.status = 'wish'), 0) AS wished_count,
              COALESCE((SELECT COUNT(*) FROM background_jobs j WHERE j.user_id = u.id AND j.type = 'collection_import'), 0) AS imports_count,
              (SELECT MAX(lb.updated_at) FROM library_books lb WHERE lb.library_id = l.id AND lb.deleted_at IS NULL) AS last_library_activity_at,
              (SELECT MAX(j.updated_at) FROM background_jobs j WHERE j.user_id = u.id AND j.type IN ('collection_import', 'photo_commit', 'voice_commit', 'series_batch_commit')) AS last_job_activity_at
       FROM users u
       LEFT JOIN library_members lm ON lm.user_id = u.id
       LEFT JOIN libraries l ON l.id = lm.library_id
       LEFT JOIN user_ai_usage ai ON ai.user_id = u.id
       ORDER BY u.created_at DESC`
    );
  }

  listPipelineLogs(input: {
    channel?: string;
    stage?: string;
    status?: string;
    query?: string;
    limit: number;
  }): AdminPipelineLogRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (input.channel) {
      clauses.push('channel = ?');
      params.push(input.channel);
    }
    if (input.stage) {
      clauses.push('stage = ?');
      params.push(input.stage);
    }
    if (input.status) {
      clauses.push('status = ?');
      params.push(input.status);
    }
    if (input.query) {
      const pat = `%${input.query}%`;
      clauses.push('(trace_id LIKE ? OR channel LIKE ? OR summary LIKE ? OR COALESCE(payload_json, \'\') LIKE ?)');
      params.push(pat, pat, pat, pat);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.all<AdminPipelineLogRow>(
      `SELECT * FROM pipeline_logs ${whereSql} ORDER BY id DESC LIMIT ?`,
      [...params, input.limit]
    );
  }

  listCollectionImportJobs(limit = 20): BackgroundJobRow[] {
    return this.db.all<BackgroundJobRow>(
      `SELECT * FROM background_jobs
       WHERE type = 'collection_import'
       ORDER BY created_at DESC
       LIMIT ?`,
      [limit]
    );
  }

  findCollectionImportJobById(jobId: string): BackgroundJobRow | null {
    return this.db.get<BackgroundJobRow>(
      `SELECT * FROM background_jobs
       WHERE id = ? AND type = 'collection_import'
       LIMIT 1`,
      [jobId]
    );
  }

  countActiveSeriesBackgroundJobs(): number {
    const row = this.db.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM background_jobs
       WHERE type IN ('series_expand', 'series_enrich_volumes', 'book_enrich')
         AND status IN ('pending', 'running')`
    );
    return Number(row?.cnt ?? 0);
  }

  /**
   * Vide intégralement les tables livres / séries / couvertures / jobs / cache externe / logs
   * tout en préservant les comptes utilisateurs, sessions, foyers, amis et préférences.
   * Horodate `catalog_reset` dans `cron_runs` pour purger automatiquement les caches IndexedDB clients.
   */
  listBookIdsMutatedByUser(userId: string): Set<string> {
    const rows = this.db.all<{ payload_json: string | null; summary: string }>(
      `SELECT payload_json, summary
       FROM pipeline_logs
       WHERE user_id = ?
         AND status = 'ok'
         AND stage IN ('library', 'books', 'series')`,
      [userId]
    );
    const out = new Set<string>();
    const BOOK_ID_RE = /\bbk_[a-zA-Z0-9_-]+\b/g;
    for (const r of rows) {
      for (const src of [r.payload_json ?? '', r.summary ?? '']) {
        const matches = src.match(BOOK_ID_RE);
        if (matches) {
          for (const m of matches) out.add(m);
        }
      }
    }
    return out;
  }

  clearBookCatalogKeepingAccounts(nowIso: string): { deletedBooks: number; deletedSeries: number } {
    this.db.run('DELETE FROM collective_proposals');
    this.db.run('DELETE FROM collective_signals');
    this.db.run('DELETE FROM wishlist_reservations');
    this.db.run('DELETE FROM series_release_alerts');
    this.db.run('DELETE FROM loans');
    this.db.run('DELETE FROM user_reading_states');
    this.db.run('DELETE FROM library_books');
    this.db.run('DELETE FROM book_editions');
    const deletedBooks = this.db.run('DELETE FROM books').changes;
    const deletedSeries = this.db.run('DELETE FROM series').changes;
    this.db.run('DELETE FROM franchises');
    this.db.run('DELETE FROM covers');
    this.db.run('DELETE FROM background_jobs');
    this.db.run('DELETE FROM external_cache');
    this.db.run('DELETE FROM pipeline_logs');

    this.db.run(
      `INSERT INTO cron_runs (job_name, last_run_key, last_run_at, status, summary_json)
       VALUES ('catalog_reset', ?, ?, 'ok', ?)
       ON CONFLICT(job_name) DO UPDATE SET
         last_run_key = excluded.last_run_key,
         last_run_at = excluded.last_run_at,
         status = excluded.status,
         summary_json = excluded.summary_json`,
      [
        `reset_${nowIso}`,
        nowIso,
        JSON.stringify({ reason: 'admin_benchmark_reset', deletedBooks, deletedSeries })
      ]
    );

    return { deletedBooks, deletedSeries };
  }
}

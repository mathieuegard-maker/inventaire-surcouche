// src/server/repositories/manual-match.repo.ts
// Repository SQL pur pour `manual_book_matches` (rattrapage nocturne 60 jours des fiches créées manuellement).

import type { DatabaseAdapter } from '../db/database.adapter';

export type ManualBookMatchStatus = 'watching' | 'pending' | 'accepted' | 'muted';

export interface ManualBookMatchRow {
  library_id: string;
  manual_book_id: string;
  status: ManualBookMatchStatus;
  candidate_isbn13: string | null;
  candidate_snapshot_json: string | null;
  rejected_isbns_json: string;
  last_checked_at: string | null;
  check_attempts: number;
  found_at: string | null;
  updated_at: string;
}

export interface EligibleManualBookRow {
  library_id: string;
  book_id: string;
  book_created_at: string;
  rejected_isbns_json: string | null;
  check_attempts: number | null;
}

export class ManualBookMatchRepository {
  private readonly db: DatabaseAdapter;

  constructor(db: DatabaseAdapter) {
    this.db = db;
  }

  findByLibraryAndBook(libraryId: string, manualBookId: string): ManualBookMatchRow | null {
    return this.db.get<ManualBookMatchRow>(
      'SELECT * FROM manual_book_matches WHERE library_id = ? AND manual_book_id = ? LIMIT 1',
      [libraryId, manualBookId]
    );
  }

  /**
   * Liste les livres créés manuellement (`books.source_origin = 'manual'`) éligibles au rattrapage nocturne :
   * - présents dans un foyer actif (`owned` ou `wish`, non supprimés) ;
   * - créés dans la fenêtre de 60 jours (`b.created_at >= createdCutoffIso`) ;
   * - non déjà en attente de validation (`pending`), acceptés (`accepted`) ou mis en sourdine (`muted`) ;
   * - non vérifiés récemment (`last_checked_at IS NULL OR last_checked_at <= cooldownCutoffIso`, sauf `force = true`).
   */
  listEligibleManualBooks(params: {
    createdCutoffIso: string;
    cooldownCutoffIso: string;
    force?: boolean;
    limit: number;
  }): EligibleManualBookRow[] {
    if (params.force) {
      return this.db.all<EligibleManualBookRow>(
        `SELECT
           lb.library_id,
           b.id AS book_id,
           b.created_at AS book_created_at,
           m.rejected_isbns_json,
           m.check_attempts
         FROM library_books lb
         JOIN books b ON b.id = lb.book_id
         LEFT JOIN manual_book_matches m
           ON m.library_id = lb.library_id AND m.manual_book_id = lb.book_id
         WHERE b.source_origin = 'manual'
           AND lb.status IN ('owned', 'wish')
           AND lb.deleted_at IS NULL
           AND b.created_at >= ?
           AND (m.status IS NULL OR m.status = 'watching')
         ORDER BY COALESCE(m.last_checked_at, '') ASC, b.created_at DESC
         LIMIT ?`,
        [params.createdCutoffIso, params.limit]
      );
    }

    return this.db.all<EligibleManualBookRow>(
      `SELECT
         lb.library_id,
         b.id AS book_id,
         b.created_at AS book_created_at,
         m.rejected_isbns_json,
         m.check_attempts
       FROM library_books lb
       JOIN books b ON b.id = lb.book_id
       LEFT JOIN manual_book_matches m
         ON m.library_id = lb.library_id AND m.manual_book_id = lb.book_id
       WHERE b.source_origin = 'manual'
         AND lb.status IN ('owned', 'wish')
         AND lb.deleted_at IS NULL
         AND b.created_at >= ?
         AND (m.status IS NULL OR m.status = 'watching')
         AND (m.last_checked_at IS NULL OR m.last_checked_at <= ?)
       ORDER BY COALESCE(m.last_checked_at, '') ASC, b.created_at DESC
       LIMIT ?`,
      [params.createdCutoffIso, params.cooldownCutoffIso, params.limit]
    );
  }

  /**
   * Liste toutes les propositions en attente de validation (`status = 'pending'`) pour un foyer actif.
   */
  listPendingForLibrary(libraryId: string): ManualBookMatchRow[] {
    return this.db.all<ManualBookMatchRow>(
      `SELECT m.*
       FROM manual_book_matches m
       JOIN library_books lb
         ON lb.library_id = m.library_id AND lb.book_id = m.manual_book_id
       JOIN books b
         ON b.id = m.manual_book_id
       WHERE m.library_id = ?
         AND m.status = 'pending'
         AND m.candidate_isbn13 IS NOT NULL
         AND b.source_origin = 'manual'
         AND lb.status IN ('owned', 'wish')
         AND lb.deleted_at IS NULL
       ORDER BY COALESCE(m.found_at, m.updated_at) DESC`,
      [libraryId]
    );
  }

  recordCheckedNoMatch(libraryId: string, manualBookId: string, nowIso: string): void {
    this.db.run(
      `INSERT INTO manual_book_matches (
         library_id, manual_book_id, status, last_checked_at, check_attempts, updated_at
       ) VALUES (?, ?, 'watching', ?, 1, ?)
       ON CONFLICT (library_id, manual_book_id) DO UPDATE SET
         status = CASE WHEN manual_book_matches.status = 'muted' THEN 'muted' ELSE 'watching' END,
         last_checked_at = excluded.last_checked_at,
         check_attempts = manual_book_matches.check_attempts + 1,
         updated_at = excluded.updated_at`,
      [libraryId, manualBookId, nowIso, nowIso]
    );
  }

  recordPendingMatch(params: {
    libraryId: string;
    manualBookId: string;
    candidateIsbn13: string;
    candidateSnapshotJson: string;
    nowIso: string;
  }): void {
    this.db.run(
      `INSERT INTO manual_book_matches (
         library_id, manual_book_id, status, candidate_isbn13, candidate_snapshot_json,
         last_checked_at, check_attempts, found_at, updated_at
       ) VALUES (?, ?, 'pending', ?, ?, ?, 1, ?, ?)
       ON CONFLICT (library_id, manual_book_id) DO UPDATE SET
         status = 'pending',
         candidate_isbn13 = excluded.candidate_isbn13,
         candidate_snapshot_json = excluded.candidate_snapshot_json,
         last_checked_at = excluded.last_checked_at,
         check_attempts = manual_book_matches.check_attempts + 1,
         found_at = excluded.found_at,
         updated_at = excluded.updated_at`,
      [
        params.libraryId,
        params.manualBookId,
        params.candidateIsbn13,
        params.candidateSnapshotJson,
        params.nowIso,
        params.nowIso,
        params.nowIso
      ]
    );
  }

  markAccepted(libraryId: string, manualBookId: string, nowIso: string): void {
    this.db.run(
      `INSERT INTO manual_book_matches (
         library_id, manual_book_id, status, updated_at
       ) VALUES (?, ?, 'accepted', ?)
       ON CONFLICT (library_id, manual_book_id) DO UPDATE SET
         status = 'accepted',
         updated_at = excluded.updated_at`,
      [libraryId, manualBookId, nowIso]
    );
  }

  rejectCandidate(libraryId: string, manualBookId: string, rejectedIsbns: string[], nowIso: string): void {
    const json = JSON.stringify(Array.from(new Set(rejectedIsbns)));
    this.db.run(
      `INSERT INTO manual_book_matches (
         library_id, manual_book_id, status, candidate_isbn13, candidate_snapshot_json,
         rejected_isbns_json, last_checked_at, updated_at
       ) VALUES (?, ?, 'watching', NULL, NULL, ?, ?, ?)
       ON CONFLICT (library_id, manual_book_id) DO UPDATE SET
         status = 'watching',
         candidate_isbn13 = NULL,
         candidate_snapshot_json = NULL,
         rejected_isbns_json = excluded.rejected_isbns_json,
         last_checked_at = excluded.last_checked_at,
         updated_at = excluded.updated_at`,
      [libraryId, manualBookId, json, nowIso, nowIso]
    );
  }

  markMuted(libraryId: string, manualBookId: string, nowIso: string): void {
    this.db.run(
      `INSERT INTO manual_book_matches (
         library_id, manual_book_id, status, candidate_isbn13, candidate_snapshot_json, updated_at
       ) VALUES (?, ?, 'muted', NULL, NULL, ?)
       ON CONFLICT (library_id, manual_book_id) DO UPDATE SET
         status = 'muted',
         candidate_isbn13 = NULL,
         candidate_snapshot_json = NULL,
         updated_at = excluded.updated_at`,
      [libraryId, manualBookId, nowIso]
    );
  }
}

// src/server/repositories/collective.repo.ts
// Repository SQL pur pour l'Intelligence Collective (Couche 1.5 : collective_proposals & collective_signals).

import type { DatabaseAdapter, SqlParam } from '../db/database.adapter';
import type { CollectiveProposalMode, CollectiveProposalStatus } from '../../shared/types/domain.types';
import { COLLECTIVE_ACTIVE_LIBRARY_MIN_BOOKS } from '../../shared/bibliographic/collective-consensus.util';

export interface CollectiveProposalRow {
  id: string;
  target_type: 'book' | 'series';
  target_id: string;
  field_key: string;
  proposed_value_json: string;
  proposed_value_hash: string;
  current_value_json: string | null;
  votes_for: number;
  votes_against_explicit: number;
  votes_against_implicit: number;
  active_libraries_count: number;
  ratio: number;
  wilson_lower_bound: number;
  mode: CollectiveProposalMode;
  status: CollectiveProposalStatus;
  rejected_votes_for: number | null;
  digested_at: string | null;
  decided_by_user_id: string | null;
  decided_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CollectiveSignalRow {
  id: string;
  library_id: string;
  user_id: string | null;
  target_type: 'book' | 'series';
  target_id: string;
  action_type: 'merge_books' | 'merge_series';
  payload_json: string;
  created_at: string;
  updated_at: string;
}

export interface PublicOverrideRow {
  library_id: string;
  book_id: string;
  status: string;
  overrides_json: string;
  deleted_at: string | null;
}

export interface ActiveBookHolderRow {
  library_id: string;
  book_id: string;
  overrides_json: string;
}

export class CollectiveRepository {
  private readonly db: DatabaseAdapter;

  constructor(db: DatabaseAdapter) {
    this.db = db;
  }

  /**
   * Compte le nombre de foyers « actifs » sur la plateforme (>= `minBooks` livres possédés ou en wishlist).
   */
  countActiveLibraries(minBooks = COLLECTIVE_ACTIVE_LIBRARY_MIN_BOOKS): number {
    const row = this.db.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM (
         SELECT library_id
         FROM library_books
         WHERE deleted_at IS NULL AND status IN ('owned', 'wish')
         GROUP BY library_id
         HAVING COUNT(*) >= ?
       ) active_libs`,
      [minBooks]
    );
    return Number(row?.cnt ?? 0);
  }

  /**
   * Liste toutes les surcharges Couche 3 non vides portant sur des ouvrages du Catalogue Central public
   * (exclut strictement les livres manuels privés `private_library_id IS NOT NULL`).
   */
  listPublicCatalogOverrideRows(): PublicOverrideRow[] {
    return this.db.all<PublicOverrideRow>(
      `SELECT lb.library_id, lb.book_id, lb.status, lb.overrides_json, lb.deleted_at
       FROM library_books lb
       JOIN books b ON b.id = lb.book_id
       WHERE b.private_library_id IS NULL
         AND lb.overrides_json IS NOT NULL
         AND lb.overrides_json != ''
         AND lb.overrides_json != '{}'
       ORDER BY lb.book_id ASC, lb.library_id ASC`
    );
  }

  /**
   * Liste les détenteurs actifs (`owned` / `wish`, non supprimés) pour un lot d'ouvrages
   * afin de calculer le contre-signal implicite (ex. `hideFromSeries` vs livres possédés).
   */
  listActiveHoldersByBookIds(bookIds: string[]): ActiveBookHolderRow[] {
    const unique = Array.from(new Set(bookIds.filter(Boolean)));
    if (unique.length === 0) return [];
    const out: ActiveBookHolderRow[] = [];
    const CHUNK = 400;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const chunk = unique.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db.all<ActiveBookHolderRow>(
        `SELECT library_id, book_id, overrides_json
         FROM library_books
         WHERE book_id IN (${placeholders})
           AND deleted_at IS NULL
           AND status IN ('owned', 'wish')`,
        chunk
      );
      out.push(...rows);
    }
    return out;
  }

  upsertSignal(input: {
    id: string;
    libraryId: string;
    userId: string | null;
    targetType: 'book' | 'series';
    targetId: string;
    actionType: 'merge_books' | 'merge_series';
    payloadJson: string;
    now: string;
  }): void {
    this.db.run(
      `INSERT INTO collective_signals (
         id, library_id, user_id, target_type, target_id, action_type, payload_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (library_id, target_type, target_id, action_type) DO UPDATE SET
         user_id = excluded.user_id,
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
      [
        input.id,
        input.libraryId,
        input.userId,
        input.targetType,
        input.targetId,
        input.actionType,
        input.payloadJson,
        input.now,
        input.now
      ]
    );
  }

  listAllSignals(): CollectiveSignalRow[] {
    return this.db.all<CollectiveSignalRow>(
      'SELECT * FROM collective_signals ORDER BY target_type ASC, target_id ASC, action_type ASC'
    );
  }

  findProposalById(id: string): CollectiveProposalRow | null {
    return this.db.get<CollectiveProposalRow>('SELECT * FROM collective_proposals WHERE id = ? LIMIT 1', [id]);
  }

  findProposalByKey(
    targetType: 'book' | 'series',
    targetId: string,
    fieldKey: string,
    proposedValueHash: string
  ): CollectiveProposalRow | null {
    return this.db.get<CollectiveProposalRow>(
      `SELECT * FROM collective_proposals
       WHERE target_type = ? AND target_id = ? AND field_key = ? AND proposed_value_hash = ?
       LIMIT 1`,
      [targetType, targetId, fieldKey, proposedValueHash]
    );
  }

  upsertProposal(input: {
    id: string;
    targetType: 'book' | 'series';
    targetId: string;
    fieldKey: string;
    proposedValueJson: string;
    proposedValueHash: string;
    currentValueJson: string | null;
    votesFor: number;
    votesAgainstExplicit: number;
    votesAgainstImplicit: number;
    activeLibrariesCount: number;
    ratio: number;
    wilsonLowerBound: number;
    mode: CollectiveProposalMode;
    status: CollectiveProposalStatus;
    resetDigestedAt?: boolean;
    now: string;
  }): CollectiveProposalRow {
    this.db.run(
      `INSERT INTO collective_proposals (
         id, target_type, target_id, field_key, proposed_value_json, proposed_value_hash, current_value_json,
         votes_for, votes_against_explicit, votes_against_implicit, active_libraries_count,
         ratio, wilson_lower_bound, mode, status, rejected_votes_for, digested_at,
         decided_by_user_id, decided_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)
       ON CONFLICT (target_type, target_id, field_key, proposed_value_hash) DO UPDATE SET
         current_value_json = excluded.current_value_json,
         votes_for = excluded.votes_for,
         votes_against_explicit = excluded.votes_against_explicit,
         votes_against_implicit = excluded.votes_against_implicit,
         active_libraries_count = excluded.active_libraries_count,
         ratio = excluded.ratio,
         wilson_lower_bound = excluded.wilson_lower_bound,
         mode = excluded.mode,
         status = excluded.status,
         digested_at = CASE WHEN ? = 1 THEN NULL ELSE collective_proposals.digested_at END,
         updated_at = excluded.updated_at`,
      [
        input.id,
        input.targetType,
        input.targetId,
        input.fieldKey,
        input.proposedValueJson,
        input.proposedValueHash,
        input.currentValueJson,
        input.votesFor,
        input.votesAgainstExplicit,
        input.votesAgainstImplicit,
        input.activeLibrariesCount,
        input.ratio,
        input.wilsonLowerBound,
        input.mode,
        input.status,
        input.now,
        input.now,
        input.resetDigestedAt ? 1 : 0
      ]
    );
    return this.findProposalByKey(
      input.targetType,
      input.targetId,
      input.fieldKey,
      input.proposedValueHash
    )!;
  }

  listProposals(filter?: { status?: CollectiveProposalStatus | 'all'; limit?: number }): CollectiveProposalRow[] {
    const limit = Math.min(200, Math.max(1, filter?.limit ?? 80));
    const where: string[] = [];
    const params: SqlParam[] = [];
    if (filter?.status && filter.status !== 'all') {
      where.push('status = ?');
      params.push(filter.status);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    return this.db.all<CollectiveProposalRow>(
      `SELECT * FROM collective_proposals
       ${whereSql}
       ORDER BY
         CASE status WHEN 'pending' THEN 0 WHEN 'auto_applied' THEN 1 WHEN 'admin_approved' THEN 2 ELSE 3 END ASC,
         votes_for DESC,
         updated_at DESC
       LIMIT ?`,
      [...params, limit]
    );
  }

  listUndigestedPendingProposals(limit = 30): CollectiveProposalRow[] {
    return this.db.all<CollectiveProposalRow>(
      `SELECT * FROM collective_proposals
       WHERE status = 'pending' AND digested_at IS NULL
       ORDER BY votes_for DESC, wilson_lower_bound DESC, updated_at DESC
       LIMIT ?`,
      [limit]
    );
  }

  markProposalsDigested(ids: string[], now: string): void {
    const unique = Array.from(new Set(ids.filter(Boolean)));
    if (unique.length === 0) return;
    const placeholders = unique.map(() => '?').join(', ');
    this.db.run(
      `UPDATE collective_proposals SET digested_at = ?, updated_at = ? WHERE id IN (${placeholders})`,
      [now, now, ...unique]
    );
  }

  updateProposalDecision(
    id: string,
    input: {
      status: 'admin_approved' | 'admin_rejected';
      decidedByUserId: string;
      rejectedVotesFor: number | null;
      now: string;
    }
  ): void {
    this.db.run(
      `UPDATE collective_proposals
       SET status = ?,
           decided_by_user_id = ?,
           decided_at = ?,
           rejected_votes_for = ?,
           updated_at = ?
       WHERE id = ?`,
      [input.status, input.decidedByUserId, input.now, input.rejectedVotesFor, input.now, id]
    );
  }

  getProposalCounts(): { pending: number; autoApplied: number; approved: number; rejected: number } {
    const rows = this.db.all<{ status: CollectiveProposalStatus; cnt: number }>(
      'SELECT status, COUNT(*) AS cnt FROM collective_proposals GROUP BY status'
    );
    const map = new Map(rows.map((r) => [r.status, Number(r.cnt ?? 0)]));
    return {
      pending: map.get('pending') ?? 0,
      autoApplied: map.get('auto_applied') ?? 0,
      approved: map.get('admin_approved') ?? 0,
      rejected: map.get('admin_rejected') ?? 0
    };
  }
}

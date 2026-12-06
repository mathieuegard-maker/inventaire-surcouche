// src/server/repositories/household-activity.repo.ts
// Repository SQL pur pour le journal d'activité du foyer (`library_activity_events`).

import type { DatabaseAdapter, SqlParam } from '../db/database.adapter';
import type {
  HouseholdActivityActionType,
  HouseholdActivityCategory,
  HouseholdActivityTargetType
} from '../../shared/types/domain.types';

export interface HouseholdActivityRow {
  id: string;
  library_id: string;
  actor_user_id: string | null;
  actor_username: string;
  action_type: HouseholdActivityActionType;
  category: HouseholdActivityCategory;
  target_type: HouseholdActivityTargetType;
  target_id: string | null;
  target_label: string | null;
  details_json: string;
  created_at: string;
}

export class HouseholdActivityRepository {
  private readonly db: DatabaseAdapter;

  constructor(db: DatabaseAdapter) {
    this.db = db;
  }

  insert(row: HouseholdActivityRow): void {
    this.db.run(
      `INSERT INTO library_activity_events (
         id, library_id, actor_user_id, actor_username,
         action_type, category, target_type, target_id, target_label,
         details_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.library_id,
        row.actor_user_id,
        row.actor_username,
        row.action_type,
        row.category,
        row.target_type,
        row.target_id,
        row.target_label,
        row.details_json,
        row.created_at
      ]
    );
  }

  listByLibrary(
    libraryId: string,
    options: {
      limit: number;
      offset: number;
      actorUserId?: string;
      category?: HouseholdActivityCategory;
    }
  ): { rows: HouseholdActivityRow[]; total: number } {
    const where: string[] = ['library_id = ?'];
    const params: SqlParam[] = [libraryId];

    if (options.actorUserId) {
      where.push('actor_user_id = ?');
      params.push(options.actorUserId);
    }
    if (options.category) {
      where.push('category = ?');
      params.push(options.category);
    }

    const whereSql = where.join(' AND ');
    const totalRow = this.db.get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM library_activity_events WHERE ${whereSql}`,
      params
    );
    const total = Number(totalRow?.total ?? 0);

    const rows = this.db.all<HouseholdActivityRow>(
      `SELECT id, library_id, actor_user_id, actor_username,
              action_type, category, target_type, target_id, target_label,
              details_json, created_at
       FROM library_activity_events
       WHERE ${whereSql}
       ORDER BY created_at DESC, rowid DESC
       LIMIT ? OFFSET ?`,
      [...params, options.limit, options.offset]
    );

    return { rows, total };
  }

  listDistinctActors(libraryId: string): Array<{ user_id: string; username: string }> {
    return this.db.all<{ user_id: string; username: string }>(
      `SELECT actor_user_id AS user_id, MAX(actor_username) AS username
       FROM library_activity_events
       WHERE library_id = ? AND actor_user_id IS NOT NULL
       GROUP BY actor_user_id`,
      [libraryId]
    );
  }

  purgeOlderThan(cutoffIso: string): number {
    return this.db.run('DELETE FROM library_activity_events WHERE created_at < ?', [cutoffIso]).changes;
  }

  trimExcessPerLibrary(maxPerLibrary: number): number {
    const safeMax = Math.max(1, Math.floor(maxPerLibrary));
    return this.db.run(
      `DELETE FROM library_activity_events
       WHERE id IN (
         SELECT id FROM (
           SELECT id,
                  ROW_NUMBER() OVER (PARTITION BY library_id ORDER BY created_at DESC, rowid DESC) AS rn
           FROM library_activity_events
         )
         WHERE rn > ?
       )`,
      [safeMax]
    ).changes;
  }
}

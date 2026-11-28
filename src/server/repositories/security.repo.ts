// src/server/repositories/security.repo.ts
// Repository SQL pur pour la journalisation des événements de sécurité et le digest quotidien.

import type { DatabaseAdapter } from '../db/database.adapter';

export type SecuritySeverity = 'critical' | 'high' | 'medium';

export interface SecurityEventRow {
  id: number;
  event_type: string;
  severity: SecuritySeverity;
  client_ip: string;
  user_id: string | null;
  route: string;
  details_json: string;
  push_sent: number;
  digested_at: string | null;
  created_at: string;
}

export class SecurityRepository {
  private readonly db: DatabaseAdapter;

  constructor(db: DatabaseAdapter) {
    this.db = db;
  }

  recordEvent(input: {
    eventType: string;
    severity: SecuritySeverity;
    clientIp: string;
    userId: string | null;
    route: string;
    details: Record<string, unknown>;
    pushSent: boolean;
    now: string;
  }): number {
    const res = this.db.run(
      `INSERT INTO security_events (
         event_type, severity, client_ip, user_id, route, details_json, push_sent, digested_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      [
        input.eventType,
        input.severity,
        input.clientIp,
        input.userId,
        input.route,
        JSON.stringify(input.details ?? {}),
        input.pushSent ? 1 : 0,
        input.now
      ]
    );
    return Number(res.lastInsertRowid);
  }

  markPushSent(id: number): void {
    this.db.run('UPDATE security_events SET push_sent = 1 WHERE id = ?', [id]);
  }

  listUndigested(limit = 500): SecurityEventRow[] {
    return this.db.all<SecurityEventRow>(
      `SELECT * FROM security_events
       WHERE digested_at IS NULL
       ORDER BY created_at DESC
       LIMIT ?`,
      [limit]
    );
  }

  markDigested(ids: readonly number[], now: string): number {
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    return this.db.run(
      `UPDATE security_events SET digested_at = ? WHERE id IN (${placeholders})`,
      [now, ...ids]
    ).changes;
  }

  listRecent(limit = 100): SecurityEventRow[] {
    return this.db.all<SecurityEventRow>(
      'SELECT * FROM security_events ORDER BY id DESC LIMIT ?',
      [limit]
    );
  }

  purgeOlderThan(cutoffIso: string): number {
    return this.db.run('DELETE FROM security_events WHERE created_at < ?', [cutoffIso]).changes;
  }
}

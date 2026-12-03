// src/server/repositories/ai-budget.repo.ts
// Compteur mensuel global serveur pour les appels IA (Gemini) et les requêtes Google Search Grounding.
// Garantit un coupe-circuit instantané côté serveur avant tout dépassement budgétaire.

import type { DatabaseAdapter } from '../db/database.adapter';

interface GlobalAiUsageRow {
  month_key: string;
  ai_calls_used: number;
  search_queries_used: number;
  updated_at: string;
}

export interface GlobalAiBudgetSnapshot {
  monthKey: string;
  aiCallsUsed: number;
  aiCallsCap: number;
  aiCallsRemaining: number | null;
  searchQueriesUsed: number;
  searchQueriesCap: number;
  searchQueriesRemaining: number;
  aiCallsAllowed: boolean;
  searchGroundingAllowed: boolean;
}

export class AiBudgetRepository {
  private readonly db: DatabaseAdapter;

  constructor(db: DatabaseAdapter) {
    this.db = db;
  }

  private readRow(monthKey: string): GlobalAiUsageRow | null {
    return this.db.get<GlobalAiUsageRow>(
      `SELECT month_key, ai_calls_used, search_queries_used, updated_at
       FROM ai_global_monthly_usage
       WHERE month_key = ?`,
      [monthKey]
    );
  }

  getMonthlySnapshot(monthKey: string, aiCallsCap: number, searchQueriesCap: number): GlobalAiBudgetSnapshot {
    const row = this.readRow(monthKey);
    const aiCallsUsed = Number(row?.ai_calls_used ?? 0);
    const searchQueriesUsed = Number(row?.search_queries_used ?? 0);
    const normalizedAiCap = Math.max(0, Math.floor(aiCallsCap));
    const normalizedSearchCap = Math.max(0, Math.floor(searchQueriesCap));

    const aiCallsRemaining = normalizedAiCap > 0 ? Math.max(0, normalizedAiCap - aiCallsUsed) : null;
    const searchQueriesRemaining =
      normalizedSearchCap > 0 ? Math.max(0, normalizedSearchCap - searchQueriesUsed) : 0;

    return {
      monthKey,
      aiCallsUsed,
      aiCallsCap: normalizedAiCap,
      aiCallsRemaining,
      searchQueriesUsed,
      searchQueriesCap: normalizedSearchCap,
      searchQueriesRemaining,
      aiCallsAllowed: normalizedAiCap === 0 || aiCallsUsed < normalizedAiCap,
      searchGroundingAllowed: normalizedSearchCap > 0 && searchQueriesUsed < normalizedSearchCap
    };
  }

  /**
   * Réservation atomique (anti-TOCTOU) d'un appel IA global pour le mois courant.
   * Un cap <= 0 signifie "pas de plafond global sur les appels IA".
   */
  consumeGlobalAiCallIfAvailable(
    monthKey: string,
    aiCallsCap: number,
    now: string,
    amount = 1
  ): { allowed: boolean; used: number } {
    const inc = Math.max(1, Math.floor(amount));
    const normalizedCap = Math.max(0, Math.floor(aiCallsCap));

    return this.db.transaction(() => {
      this.db.run(
        `INSERT INTO ai_global_monthly_usage (month_key, ai_calls_used, search_queries_used, updated_at)
         VALUES (?, 0, 0, ?)
         ON CONFLICT(month_key) DO NOTHING`,
        [monthKey, now]
      );

      if (normalizedCap > 0) {
        const res = this.db.run(
          `UPDATE ai_global_monthly_usage
           SET ai_calls_used = ai_calls_used + ?, updated_at = ?
           WHERE month_key = ? AND ai_calls_used + ? <= ?`,
          [inc, now, monthKey, inc, normalizedCap]
        );
        const row = this.readRow(monthKey);
        return {
          allowed: res.changes > 0,
          used: Number(row?.ai_calls_used ?? 0)
        };
      }

      this.db.run(
        `UPDATE ai_global_monthly_usage
         SET ai_calls_used = ai_calls_used + ?, updated_at = ?
         WHERE month_key = ?`,
        [inc, now, monthKey]
      );
      const row = this.readRow(monthKey);
      return {
        allowed: true,
        used: Number(row?.ai_calls_used ?? 0)
      };
    });
  }

  refundGlobalAiCall(monthKey: string, now: string, amount = 1): void {
    const dec = Math.max(1, Math.floor(amount));
    this.db.run(
      `UPDATE ai_global_monthly_usage
       SET ai_calls_used = MAX(0, ai_calls_used - ?), updated_at = ?
       WHERE month_key = ?`,
      [dec, now, monthKey]
    );
  }

  canUseGlobalSearchGrounding(monthKey: string, searchQueriesCap: number): boolean {
    const normalizedCap = Math.max(0, Math.floor(searchQueriesCap));
    if (normalizedCap <= 0) return false;
    const row = this.readRow(monthKey);
    const used = Number(row?.search_queries_used ?? 0);
    return used < normalizedCap;
  }

  /**
   * Enregistre le nombre exact de requêtes Google Search exécutées par Gemini (`groundingMetadata.webSearchQueries.length`).
   */
  recordGlobalSearchQueries(monthKey: string, queryCount: number, now: string): number {
    const inc = Math.max(0, Math.floor(queryCount));
    if (inc <= 0) {
      return Number(this.readRow(monthKey)?.search_queries_used ?? 0);
    }
    return this.db.transaction(() => {
      this.db.run(
        `INSERT INTO ai_global_monthly_usage (month_key, ai_calls_used, search_queries_used, updated_at)
         VALUES (?, 0, ?, ?)
         ON CONFLICT(month_key) DO UPDATE SET
           search_queries_used = ai_global_monthly_usage.search_queries_used + excluded.search_queries_used,
           updated_at = excluded.updated_at`,
        [monthKey, inc, now]
      );
      return Number(this.readRow(monthKey)?.search_queries_used ?? inc);
    });
  }
}

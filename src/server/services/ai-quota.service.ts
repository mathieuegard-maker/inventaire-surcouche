// src/server/services/ai-quota.service.ts
// Service mutualisé de gestion atomique du quota IA journalier utilisateur et du plafond mensuel global serveur
// (utilisé par PhotoAiService et VoiceAiService).

import type { ServerConfig } from '../config';
import { AppError } from '../middleware/error.middleware';
import type { AiBudgetRepository } from '../repositories/ai-budget.repo';
import type { UserRepository } from '../repositories/user.repo';
import { currentMonthKey } from '../utils/server-helpers.util';

export interface AiQuotaSnapshot {
  dayKey: string;
  monthKey: string;
  used: number;
  limit: number;
  remaining: number;
  monthUsed: number;
}

export class AiQuotaService {
  private readonly config: ServerConfig;
  private readonly userRepo: UserRepository;
  private readonly aiBudgetRepo?: AiBudgetRepository;

  constructor(deps: {
    config: ServerConfig;
    userRepo: UserRepository;
    aiBudgetRepo?: AiBudgetRepository;
  }) {
    this.config = deps.config;
    this.userRepo = deps.userRepo;
    this.aiBudgetRepo = deps.aiBudgetRepo;
  }

  getDailyLimit(): number {
    return this.config.dailyAiQuota ?? this.config.monthlyAiQuota ?? 5;
  }

  getMonthlyGlobalCap(): number {
    return this.config.monthlyGlobalAiCap ?? 1500;
  }

  getSnapshot(userId: string, nowIso = new Date().toISOString()): AiQuotaSnapshot {
    return this.userRepo.getDailyAiQuotaSnapshot(userId, this.getDailyLimit(), nowIso);
  }

  /**
   * Réserve atomiquement 1 crédit utilisateur journalier + 1 crédit budget global mensuel serveur (anti-TOCTOU).
   * En cas de dépassement du plafond global, rembourse immédiatement le crédit utilisateur avant de lever 429.
   */
  reserveCredit(input: {
    userId: string;
    isAdmin: boolean;
    nowIso?: string;
  }): { monthKey: string; quota: AiQuotaSnapshot } {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const monthKey = currentMonthKey(new Date(nowIso));
    const limit = this.getDailyLimit();

    const reservation = this.userRepo.consumeAiUsageIfAvailable(
      input.userId,
      monthKey,
      limit,
      input.isAdmin,
      nowIso
    );
    if (!reservation.allowed) {
      throw new AppError(
        429,
        'AI_QUOTA_EXCEEDED',
        `Quota journalier IA atteint (${limit}/${limit} aujourd’hui). Revenez demain.`
      );
    }

    if (this.aiBudgetRepo) {
      const globalCap = this.getMonthlyGlobalCap();
      const globalRes = this.aiBudgetRepo.consumeGlobalAiCallIfAvailable(monthKey, globalCap, nowIso);
      if (!globalRes.allowed) {
        this.userRepo.refundAiUsage(input.userId, monthKey, nowIso);
        throw new AppError(
          429,
          'AI_GLOBAL_BUDGET_EXCEEDED',
          `Plafond mensuel global IA atteint (${globalCap}/${globalCap} ce mois). Réessayez le mois prochain.`
        );
      }
    }

    return {
      monthKey,
      quota: this.getSnapshot(input.userId, nowIso)
    };
  }

  refundCredit(userId: string, monthKey: string, refundIso = new Date().toISOString()): void {
    this.userRepo.refundAiUsage(userId, monthKey, refundIso);
    this.aiBudgetRepo?.refundGlobalAiCall(monthKey, refundIso);
  }
}

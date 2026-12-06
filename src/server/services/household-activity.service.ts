// src/server/services/household-activity.service.ts
// Service métier du journal d'activité du foyer (`library_activity_events`).
// Non bloquant en écriture : un incident d'audit ne doit jamais interrompre une action utilisateur.

import crypto from 'node:crypto';
import type {
  HouseholdActivityActionType,
  HouseholdActivityCategory,
  HouseholdActivityDetailItem,
  HouseholdActivityEventView,
  HouseholdActivityMemberFilter,
  HouseholdActivityResponse,
  HouseholdActivityTargetType
} from '../../shared/types/domain.types';

/**
 * Construit une liste bornée, nettoyée et dédupliquée d'éléments (`items`) stockés dans `details_json`
 * pour afficher le détail précis des ouvrages/séries concernés par une action de foyer sans alourdir SQLite.
 */
export function buildActivityItems(
  rawItems: Array<{ id?: string | null; title?: string | null; kind?: 'book' | 'series' }>,
  maxItems = 12
): HouseholdActivityDetailItem[] {
  const out: HouseholdActivityDetailItem[] = [];
  const seen = new Set<string>();
  for (const item of rawItems) {
    const cleanTitle = item.title?.trim();
    if (!cleanTitle) continue;
    const cleanId = item.id?.trim() || null;
    const key = cleanId ? `id:${cleanId}` : `t:${cleanTitle.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...(cleanId ? { id: cleanId } : {}),
      title: cleanTitle.length > 90 ? `${cleanTitle.slice(0, 87)}…` : cleanTitle,
      ...(item.kind ? { kind: item.kind } : {})
    });
    if (out.length >= maxItems) break;
  }
  return out;
}
import type { HouseholdActivityRepository, HouseholdActivityRow } from '../repositories/household-activity.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import type { UserRepository } from '../repositories/user.repo';

export interface RecordHouseholdActivityInput {
  libraryId: string;
  actorUserId?: string | null;
  actorUsername?: string | null;
  actionType: HouseholdActivityActionType;
  category: HouseholdActivityCategory;
  targetType: HouseholdActivityTargetType;
  targetId?: string | null;
  targetLabel?: string | null;
  details?: Record<string, unknown>;
  now?: string;
}

export class HouseholdActivityService {
  private readonly activityRepo: HouseholdActivityRepository;
  private readonly userRepo: UserRepository;
  private readonly libraryRepo: LibraryRepository;

  constructor(deps: {
    activityRepo: HouseholdActivityRepository;
    userRepo: UserRepository;
    libraryRepo: LibraryRepository;
  }) {
    this.activityRepo = deps.activityRepo;
    this.userRepo = deps.userRepo;
    this.libraryRepo = deps.libraryRepo;
  }

  /**
   * Enregistre un événement d'activité du foyer de manière non bloquante.
   * Ne doit JAMAIS être appelé pour les états de lecture personnels (`user_reading_states`)
   * ni pour les réservations cadeaux anti-spoiler (`wishlist_reservations`).
   */
  record(input: RecordHouseholdActivityInput): void {
    try {
      const libraryId = input.libraryId?.trim();
      if (!libraryId) return;

      const actorUserId = input.actorUserId?.trim() || null;
      let actorUsername = input.actorUsername?.trim() || '';
      if (!actorUsername && actorUserId) {
        actorUsername = this.userRepo.findById(actorUserId)?.username?.trim() || '';
      }
      if (!actorUsername) {
        actorUsername = 'Un membre';
      }

      const rawLabel = input.targetLabel?.trim() || null;
      const targetLabel = rawLabel && rawLabel.length > 160 ? `${rawLabel.slice(0, 157)}…` : rawLabel;

      const row: HouseholdActivityRow = {
        id: `act_${crypto.randomBytes(6).toString('hex')}`,
        library_id: libraryId,
        actor_user_id: actorUserId,
        actor_username: actorUsername,
        action_type: input.actionType,
        category: input.category,
        target_type: input.targetType,
        target_id: input.targetId?.trim() || null,
        target_label: targetLabel,
        details_json: JSON.stringify(input.details ?? {}),
        created_at: input.now ?? new Date().toISOString()
      };

      this.activityRepo.insert(row);
    } catch {
      // Journalisation strictement non bloquante pour les mutations métier
    }
  }

  listActivity(
    libraryId: string,
    query: {
      limit?: number;
      offset?: number;
      actorUserId?: string;
      category?: HouseholdActivityCategory;
    } = {}
  ): HouseholdActivityResponse {
    const limit = Math.min(100, Math.max(1, Math.floor(query.limit ?? 40)));
    const offset = Math.max(0, Math.floor(query.offset ?? 0));

    const { rows, total } = this.activityRepo.listByLibrary(libraryId, {
      limit,
      offset,
      actorUserId: query.actorUserId,
      category: query.category
    });

    const membersMap = new Map<string, string>();
    for (const member of this.libraryRepo.listMembers(libraryId)) {
      if (member.user_id && member.username) {
        membersMap.set(member.user_id, member.username);
      }
    }
    for (const actor of this.activityRepo.listDistinctActors(libraryId)) {
      if (actor.user_id && !membersMap.has(actor.user_id)) {
        membersMap.set(actor.user_id, actor.username);
      }
    }

    const members: HouseholdActivityMemberFilter[] = [...membersMap.entries()]
      .map(([userId, username]) => ({ userId, username }))
      .sort((a, b) => a.username.localeCompare(b.username, 'fr', { sensitivity: 'base' }));

    const events: HouseholdActivityEventView[] = rows.map((row) => ({
      id: row.id,
      actorUserId: row.actor_user_id,
      actorUsername: row.actor_username,
      actionType: row.action_type,
      category: row.category,
      targetType: row.target_type,
      targetId: row.target_id,
      targetLabel: row.target_label,
      details: this.parseDetails(row.details_json),
      createdAt: row.created_at
    }));

    return {
      ok: true,
      events,
      total,
      hasMore: offset + events.length < total,
      members
    };
  }

  runRetentionCleanup(
    nowDate = new Date(),
    retentionDays = 90,
    maxPerLibrary = 300
  ): { purgedByAge: number; trimmedExcess: number; totalDeleted: number } {
    const cutoffIso = new Date(nowDate.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    const purgedByAge = this.activityRepo.purgeOlderThan(cutoffIso);
    const trimmedExcess = this.activityRepo.trimExcessPerLibrary(maxPerLibrary);
    return {
      purgedByAge,
      trimmedExcess,
      totalDeleted: purgedByAge + trimmedExcess
    };
  }

  private parseDetails(raw: string): Record<string, unknown> {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
}

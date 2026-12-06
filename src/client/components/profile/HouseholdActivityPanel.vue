<!-- src/client/components/profile/HouseholdActivityPanel.vue -->
<!-- Onglet "Activité du foyer" dans Mon Profil : journal chronologique filtrable par membre et catégorie. -->
<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  ArrowLeftRight,
  BookOpen,
  Bookmark,
  Camera,
  History,
  KeyRound,
  Layers,
  Mic,
  Pencil,
  RefreshCw,
  RotateCcw,
  Shield,
  Tags,
  Trash2,
  Upload,
  Users
} from '@lucide/vue';
import { apiRequest } from '../../api/client';
import { formatShortDateTimeFr } from '../../utils/date-format.util';
import { getErrorMessage } from '../../utils/error.util';
import { t } from '../../../shared/locales';
import type {
  HouseholdActivityActionType,
  HouseholdActivityCategory,
  HouseholdActivityEventView,
  HouseholdActivityMemberFilter,
  HouseholdActivityResponse
} from '../../../shared/types/domain.types';

const PAGE_SIZE = 30;

const events = ref<HouseholdActivityEventView[]>([]);
const members = ref<HouseholdActivityMemberFilter[]>([]);
const total = ref(0);
const hasMore = ref(false);
const loading = ref(false);
const loadingMore = ref(false);
const errorMessage = ref('');

const selectedActorId = ref<string>('');
const selectedCategory = ref<HouseholdActivityCategory | ''>('');

const categoryOptions = computed<Array<{ value: HouseholdActivityCategory | ''; label: string }>>(() => [
  { value: '', label: t('householdActivity.categoryAll') },
  { value: 'books', label: t('householdActivity.categoryBooks') },
  { value: 'loans', label: t('householdActivity.categoryLoans') },
  { value: 'series', label: t('householdActivity.categorySeries') },
  { value: 'household', label: t('householdActivity.categoryHousehold') }
]);

const hasActiveFilters = computed(() => Boolean(selectedActorId.value || selectedCategory.value));

async function fetchActivity(reset: boolean): Promise<void> {
  if (reset) {
    loading.value = true;
    errorMessage.value = '';
  } else {
    loadingMore.value = true;
  }

  try {
    const offset = reset ? 0 : events.value.length;
    const params = new URLSearchParams();
    params.set('limit', String(PAGE_SIZE));
    params.set('offset', String(offset));
    if (selectedActorId.value) params.set('actorUserId', selectedActorId.value);
    if (selectedCategory.value) params.set('category', selectedCategory.value);

    const res = await apiRequest<HouseholdActivityResponse>(`/api/me/activity?${params.toString()}`);
    if (reset) {
      events.value = res.events;
    } else {
      const existingIds = new Set(events.value.map((e) => e.id));
      for (const ev of res.events) {
        if (!existingIds.has(ev.id)) {
          events.value.push(ev);
        }
      }
    }
    total.value = res.total;
    hasMore.value = res.hasMore;
    members.value = res.members;
  } catch (err) {
    errorMessage.value = getErrorMessage(err);
  } finally {
    loading.value = false;
    loadingMore.value = false;
  }
}

function selectCategory(cat: HouseholdActivityCategory | ''): void {
  if (selectedCategory.value === cat) return;
  selectedCategory.value = cat;
  void fetchActivity(true);
}

function onMemberFilterChange(): void {
  void fetchActivity(true);
}

function getNumberDetail(ev: HouseholdActivityEventView, key: string, fallback = 1): number {
  const val = ev.details?.[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function getStringDetail(ev: HouseholdActivityEventView, key: string): string {
  const val = ev.details?.[key];
  return typeof val === 'string' ? val : '';
}

function getActionLabel(ev: HouseholdActivityEventView): string {
  const count = getNumberDetail(ev, 'count', 1);
  const status = getStringDetail(ev, 'status');
  const borrower = getStringDetail(ev, 'borrowerName');

  switch (ev.actionType) {
    case 'book_added_owned':
      return t('householdActivity.actions.bookAddedOwned');
    case 'book_added_wish':
      return t('householdActivity.actions.bookAddedWish');
    case 'book_removed':
      return ev.details?.returnedLoan === true
        ? t('householdActivity.actions.bookRemovedWithReturn')
        : t('householdActivity.actions.bookRemoved');
    case 'book_created_manual':
      return t('householdActivity.actions.bookCreatedManual');
    case 'book_edited':
      return t('householdActivity.actions.bookEdited');
    case 'book_overrides_reset':
      return t('householdActivity.actions.bookOverridesReset');
    case 'book_replaced':
      return t('householdActivity.actions.bookReplaced');
    case 'book_merged':
      return t('householdActivity.actions.bookMerged');
    case 'books_batch_status':
      if (status === 'wish') return t('householdActivity.actions.booksBatchWish', { count });
      if (status === 'none') return t('householdActivity.actions.booksBatchRemoved', { count });
      return t('householdActivity.actions.booksBatchOwned', { count });
    case 'books_batch_genres':
      return count > 1
        ? t('householdActivity.actions.booksBatchGenresMulti', { count })
        : t('householdActivity.actions.booksBatchGenresSingle');
    case 'photo_committed':
      return status === 'wish'
        ? t('householdActivity.actions.photoCommittedWish', { count })
        : t('householdActivity.actions.photoCommittedOwned', { count });
    case 'voice_committed':
      return status === 'wish'
        ? t('householdActivity.actions.voiceCommittedWish', { count })
        : t('householdActivity.actions.voiceCommittedOwned', { count });
    case 'series_batch_committed':
      return status === 'wish'
        ? t('householdActivity.actions.seriesBatchWish', { count })
        : t('householdActivity.actions.seriesBatchOwned', { count });
    case 'collection_imported':
      return t('householdActivity.actions.collectionImported', { count });
    case 'loan_created':
      return count > 1
        ? t('householdActivity.actions.loanCreatedMulti', { count, borrower: borrower || '—' })
        : t('householdActivity.actions.loanCreatedSingle', { borrower: borrower || '—' });
    case 'loan_returned':
      if (count > 1) return t('householdActivity.actions.loanReturnedMulti', { count });
      return borrower
        ? t('householdActivity.actions.loanReturnedSingleFrom', { borrower })
        : t('householdActivity.actions.loanReturnedSingle');
    case 'series_attached':
      return t('householdActivity.actions.seriesAttached', { count });
    case 'series_excluded':
      return t('householdActivity.actions.seriesExcluded', { count });
    case 'series_merged': {
      const mergedCount = getNumberDetail(ev, 'mergedSeriesCount', 1);
      return t('householdActivity.actions.seriesMerged', { count: mergedCount });
    }
    case 'integral_created':
      return t('householdActivity.actions.integralCreated');
    case 'series_covers_applied':
      return t('householdActivity.actions.seriesCoversApplied', { count });
    case 'member_joined':
      return t('householdActivity.actions.memberJoined');
    case 'member_detached':
      return ev.details?.selfDetached === true
        ? t('householdActivity.actions.memberDetachedSelf')
        : t('householdActivity.actions.memberDetachedOther');
    case 'invite_code_regenerated':
      return getStringDetail(ev, 'tokenType') === 'friend'
        ? t('householdActivity.actions.inviteCodeFriendRegenerated')
        : t('householdActivity.actions.inviteCodeFamilyRegenerated');
    case 'detach_policy_updated':
      return getStringDetail(ev, 'detachPolicy') === 'owner_only'
        ? t('householdActivity.actions.detachPolicyOwnerOnly')
        : t('householdActivity.actions.detachPolicyMemberChoice');
  }
}

function getTargetRoute(ev: HouseholdActivityEventView): string | null {
  if (!ev.targetId) return null;
  if (ev.targetType === 'book') return `/book/${encodeURIComponent(ev.targetId)}`;
  if (ev.targetType === 'series') return `/series/${encodeURIComponent(ev.targetId)}`;
  return null;
}

function shouldShowTargetLabel(ev: HouseholdActivityEventView): boolean {
  if (!ev.targetLabel) return false;
  if (ev.actionType === 'member_joined') return false;
  if (ev.actionType === 'member_detached' && ev.details?.selfDetached === true) return false;
  if (ev.actionType === 'invite_code_regenerated' || ev.actionType === 'detach_policy_updated') return false;
  if (ev.targetType === 'batch' && ev.actionType === 'books_batch_status') return false;
  if (ev.targetType === 'batch' && ev.actionType === 'books_batch_genres') return false;
  if (ev.targetType === 'batch' && (ev.actionType === 'loan_created' || ev.actionType === 'loan_returned')) return false;
  return true;
}

function getToneClass(actionType: HouseholdActivityActionType, details: Record<string, unknown>): string {
  switch (actionType) {
    case 'book_added_owned':
    case 'book_created_manual':
    case 'collection_imported':
    case 'photo_committed':
    case 'voice_committed':
    case 'series_batch_committed':
      return details?.status === 'wish' ? 'activity-icon--wish' : 'activity-icon--owned';
    case 'book_added_wish':
      return 'activity-icon--wish';
    case 'books_batch_status':
      if (details?.status === 'wish') return 'activity-icon--wish';
      if (details?.status === 'none') return 'activity-icon--danger';
      return 'activity-icon--owned';
    case 'book_removed':
    case 'series_excluded':
      return 'activity-icon--danger';
    case 'loan_created':
    case 'loan_returned':
      return 'activity-icon--loan';
    case 'integral_created':
    case 'series_attached':
    case 'series_merged':
    case 'series_covers_applied':
      return 'activity-icon--series';
    default:
      return 'activity-icon--accent';
  }
}

function getIconComponent(actionType: HouseholdActivityActionType) {
  switch (actionType) {
    case 'book_added_wish':
      return Bookmark;
    case 'book_removed':
    case 'series_excluded':
      return Trash2;
    case 'book_edited':
      return Pencil;
    case 'book_overrides_reset':
      return RotateCcw;
    case 'book_replaced':
    case 'book_merged':
    case 'loan_created':
    case 'loan_returned':
      return ArrowLeftRight;
    case 'books_batch_genres':
      return Tags;
    case 'photo_committed':
      return Camera;
    case 'voice_committed':
      return Mic;
    case 'collection_imported':
      return Upload;
    case 'series_attached':
    case 'series_merged':
    case 'integral_created':
    case 'series_covers_applied':
    case 'series_batch_committed':
      return Layers;
    case 'member_joined':
    case 'member_detached':
      return Users;
    case 'invite_code_regenerated':
      return KeyRound;
    case 'detach_policy_updated':
      return Shield;
    default:
      return BookOpen;
  }
}

onMounted(() => {
  void fetchActivity(true);
});
</script>

<template>
  <div class="ds-stack">
    <div class="ds-card ds-stack">
      <div class="ds-row ds-row--between activity-header">
        <div class="ds-row">
          <History :size="18" aria-hidden="true" />
          <h2>{{ t('householdActivity.title') }}</h2>
        </div>
        <button
          type="button"
          class="ds-btn ds-btn--sm"
          :disabled="loading"
          @click="fetchActivity(true)"
        >
          <RefreshCw :size="14" :class="{ 'activity-spin': loading }" aria-hidden="true" />
          <span>{{ t('householdActivity.refreshBtn') }}</span>
        </button>
      </div>

      <p class="ds-text-muted activity-subtitle">{{ t('householdActivity.subtitle') }}</p>

      <div class="activity-filters">
        <div class="activity-chips" role="group" :aria-label="t('householdActivity.title')">
          <button
            v-for="cat in categoryOptions"
            :key="cat.value || 'all'"
            type="button"
            class="activity-chip"
            :class="{ 'activity-chip--active': selectedCategory === cat.value }"
            @click="selectCategory(cat.value)"
          >
            {{ cat.label }}
          </button>
        </div>

        <div v-if="members.length > 0" class="activity-member-filter">
          <label class="ds-text-muted activity-member-label" for="activity-member-select">
            {{ t('householdActivity.memberFilterLabel') }}
          </label>
          <select
            id="activity-member-select"
            v-model="selectedActorId"
            class="ds-input activity-member-select"
            @change="onMemberFilterChange"
          >
            <option value="">{{ t('householdActivity.memberFilterAll') }}</option>
            <option v-for="m in members" :key="m.userId" :value="m.userId">
              {{ m.username }}
            </option>
          </select>
        </div>
      </div>

      <div class="ds-row ds-row--between activity-meta-bar">
        <span class="ds-text-muted activity-meta-text">
          {{ t('householdActivity.countSummary', { total }) }}
        </span>
        <span class="ds-text-muted activity-meta-text">
          {{ t('householdActivity.retentionHint') }}
        </span>
      </div>

      <div v-if="errorMessage" class="ds-banner ds-banner--danger" role="alert">
        {{ errorMessage }}
      </div>

      <div v-else-if="loading && events.length === 0" class="activity-empty ds-text-muted">
        {{ t('app.loading') }}
      </div>

      <div v-else-if="events.length === 0" class="activity-empty ds-stack--sm">
        <p class="activity-empty__title">{{ t('householdActivity.emptyTitle') }}</p>
        <p class="ds-text-muted">
          {{ hasActiveFilters ? t('householdActivity.emptyFilteredDesc') : t('householdActivity.emptyDesc') }}
        </p>
      </div>

      <ol v-else class="activity-timeline">
        <li v-for="ev in events" :key="ev.id" class="activity-item">
          <span class="activity-icon" :class="getToneClass(ev.actionType, ev.details)" aria-hidden="true">
            <component :is="getIconComponent(ev.actionType)" :size="15" />
          </span>

          <div class="activity-item__body">
            <p class="activity-item__sentence">
              <strong class="activity-item__actor">{{ ev.actorUsername }}</strong>
              <span> {{ getActionLabel(ev) }}</span>
              <template v-if="shouldShowTargetLabel(ev)">
                <span> </span>
                <router-link
                  v-if="getTargetRoute(ev)"
                  :to="getTargetRoute(ev)!"
                  class="activity-item__link"
                >
                  {{ ev.targetLabel }}
                </router-link>
                <span v-else class="activity-item__target">{{ ev.targetLabel }}</span>
              </template>
            </p>

            <div class="activity-item__meta">
              <time :datetime="ev.createdAt" class="ds-text-muted">
                {{ formatShortDateTimeFr(ev.createdAt) }}
              </time>
              <span v-if="ev.details?.offlineSync === true" class="ds-badge activity-offline-badge">
                {{ t('householdActivity.offlineBadge') }}
              </span>
            </div>
          </div>
        </li>
      </ol>

      <div v-if="hasMore" class="activity-load-more">
        <button
          type="button"
          class="ds-btn ds-btn--soft"
          :disabled="loadingMore"
          @click="fetchActivity(false)"
        >
          {{ loadingMore ? t('app.loading') : t('householdActivity.loadMoreBtn') }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.activity-header {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.activity-subtitle {
  margin: 0;
  font-size: 0.9rem;
}

.activity-filters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.activity-chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.activity-chip {
  min-block-size: 34px;
  padding: 0.3rem 0.75rem;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border-strong);
  background: var(--bg-subtle);
  color: var(--text-primary);
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.activity-chip:hover {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent);
}

.activity-chip--active {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--text-on-accent);
}

.activity-chip--active:hover {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
  color: var(--text-on-accent);
}

.activity-member-filter {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}

.activity-member-label {
  font-size: 0.82rem;
  white-space: nowrap;
}

.activity-member-select {
  min-inline-size: 160px;
  min-block-size: 36px;
  padding-block: 0.3rem;
}

.activity-meta-bar {
  flex-wrap: wrap;
  gap: var(--space-2);
  padding-bottom: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.activity-meta-text {
  font-size: 0.8rem;
}

.activity-empty {
  padding: var(--space-5) var(--space-3);
  text-align: center;
}

.activity-empty__title {
  margin: 0;
  font-weight: 600;
  color: var(--text-primary);
}

.activity-timeline {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.activity-item {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-subtle);
}

.activity-icon {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  inline-size: 32px;
  block-size: 32px;
  border-radius: var(--radius-pill);
}

.activity-icon--owned {
  background: var(--status-owned-bg);
  color: var(--status-owned-text);
}

.activity-icon--wish {
  background: var(--status-wish-bg);
  color: var(--status-wish-text);
}

.activity-icon--loan {
  background: var(--status-lent-bg);
  color: var(--status-lent-text);
}

.activity-icon--series {
  background: var(--status-integral-bg);
  color: var(--status-integral-text);
}

.activity-icon--danger {
  background: var(--danger-soft);
  color: var(--danger);
}

.activity-icon--accent {
  background: var(--accent-soft);
  color: var(--accent);
}

.activity-item__body {
  min-inline-size: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.activity-item__sentence {
  margin: 0;
  font-size: 0.92rem;
  line-height: 1.4;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}

.activity-item__actor {
  color: var(--text-primary);
}

.activity-item__link {
  color: var(--accent);
  font-weight: 600;
  text-decoration: none;
}

.activity-item__link:hover {
  text-decoration: underline;
}

.activity-item__target {
  font-weight: 600;
  color: var(--text-primary);
}

.activity-item__meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  font-size: 0.78rem;
}

.activity-offline-badge {
  font-size: 0.72rem;
}

.activity-load-more {
  display: flex;
  justify-content: center;
  padding-top: var(--space-2);
}

.activity-spin {
  animation: activity-spin 0.9s linear infinite;
}

@keyframes activity-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
</style>

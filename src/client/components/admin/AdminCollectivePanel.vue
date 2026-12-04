<!-- src/client/components/admin/AdminCollectivePanel.vue -->
<!-- Panneau Administration : Intelligence Collective (Couche 1.5, Wilson 95 %, verrou 10 foyers actifs) & Rattrapage rétroactif Admin. -->
<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { Check, Eye, RefreshCw, Sparkles, UploadCloud, X } from '@lucide/vue';
import { apiRequest, ApiClientError } from '../../api/client';
import { useUiStore } from '../../stores/ui.store';
import { t, type TranslationKey } from '../../../shared/locales';
import type {
  AdminPromoteOverridesReport,
  CollectiveProposalStatus,
  CollectiveProposalView,
  CollectiveStatusView,
  CollectiveSweepReport
} from '../../../shared/types/domain.types';

const emit = defineEmits<{
  (e: 'pending-changed', count: number): void;
}>();

const uiStore = useUiStore();

const loading = ref(false);
const status = ref<CollectiveStatusView | null>(null);
const proposals = ref<CollectiveProposalView[]>([]);
const statusFilter = ref<'all' | CollectiveProposalStatus>('pending');

const simulating = ref(false);
const simulationReport = ref<CollectiveSweepReport | null>(null);

const promoting = ref(false);
const promoteReport = ref<AdminPromoteOverridesReport | null>(null);

const decidingId = ref<string | null>(null);

const filteredProposals = computed(() => {
  if (statusFilter.value === 'all') return proposals.value;
  return proposals.value.filter((p) => p.status === statusFilter.value);
});

const totalCount = computed(() => proposals.value.length);

function formatDate(raw: string | null | undefined): string {
  if (!raw) return t('admin.collectiveNeverRun');
  try {
    return new Intl.DateTimeFormat('fr-FR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(raw));
  } catch {
    return raw;
  }
}

function fieldLabel(fieldKey: string): string {
  const key = `admin.collectiveField_${fieldKey}` as TranslationKey;
  const translated = t(key);
  return translated === key ? fieldKey : translated;
}

function statusLabel(st: CollectiveProposalStatus): string {
  const key = `admin.collectiveStatus_${st}` as TranslationKey;
  return t(key);
}

function formatValue(val: unknown): string {
  if (val === null || val === undefined) return '—';
  if (typeof val === 'boolean') return val ? t('app.yes') : t('app.no');
  if (typeof val === 'string' || typeof val === 'number') return String(val);
  if (Array.isArray(val)) return val.join(', ') || '—';
  return JSON.stringify(val);
}

async function loadStatus(): Promise<void> {
  loading.value = true;
  try {
    const res = await apiRequest<{
      ok: true;
      status: CollectiveStatusView;
      proposals: CollectiveProposalView[];
    }>('/api/admin/collective/status?status=all');
    status.value = res.status;
    proposals.value = res.proposals;
    emit('pending-changed', res.status.pendingCount);
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    loading.value = false;
  }
}

async function runSimulation(): Promise<void> {
  simulating.value = true;
  try {
    const res = await apiRequest<{ ok: true; report: CollectiveSweepReport }>(
      '/api/admin/collective/simulate?ignoreGate=1',
      { method: 'POST' }
    );
    simulationReport.value = res.report;
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    simulating.value = false;
  }
}

async function runPromotePreview(dryRun: boolean): Promise<void> {
  promoting.value = true;
  try {
    const res = await apiRequest<{ ok: true; report: AdminPromoteOverridesReport }>(
      `/api/admin/collective/promote-admin-overrides?dryRun=${dryRun ? '1' : '0'}`,
      { method: 'POST' }
    );
    promoteReport.value = res.report;
    if (!dryRun) {
      uiStore.pushToast(
        t('admin.collectivePromoteDoneToast', { count: res.report.promotedBooksCount }),
        'success'
      );
      await loadStatus();
    }
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    promoting.value = false;
  }
}

async function handleDecision(proposal: CollectiveProposalView, action: 'approve' | 'reject'): Promise<void> {
  decidingId.value = proposal.id;
  try {
    await apiRequest(`/api/admin/collective/proposals/${encodeURIComponent(proposal.id)}/${action}`, {
      method: 'POST'
    });
    uiStore.pushToast(
      action === 'approve' ? t('admin.collectiveApprovedToast') : t('admin.collectiveRejectedToast'),
      action === 'approve' ? 'success' : 'info'
    );
    await loadStatus();
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    decidingId.value = null;
  }
}

onMounted(() => {
  void loadStatus();
});
</script>

<template>
  <div class="ds-stack">
    <!-- Bandeau d'état global -->
    <div class="ds-card ds-stack">
      <div class="ds-row ds-row--between collective-head">
        <div class="ds-stack collective-head__title">
          <h2>{{ t('admin.collectiveTitle') }}</h2>
          <p class="ds-text-muted">{{ t('admin.collectiveSubtitle') }}</p>
        </div>
        <div class="ds-row">
          <span
            v-if="status"
            class="ds-badge"
            :class="status.isActive ? 'ds-badge--success' : 'ds-badge--muted'"
          >
            <Sparkles :size="14" aria-hidden="true" />
            <span>
              {{
                status.isActive
                  ? t('admin.collectiveStatusActive', { active: status.activeLibrariesCount })
                  : t('admin.collectiveStatusDormant', {
                      active: status.activeLibrariesCount,
                      min: status.minActiveLibraries
                    })
              }}
            </span>
          </span>
          <button type="button" class="ds-btn ds-btn--sm" :disabled="loading" @click="loadStatus">
            <RefreshCw :size="14" aria-hidden="true" />
            <span>{{ t('admin.overviewRefreshBtn') }}</span>
          </button>
        </div>
      </div>

      <p v-if="status" class="ds-text-muted collective-rule-hint">
        {{
          t('admin.collectiveActiveRuleHint', {
            minBooks: status.activeLibraryMinBooks,
            minLibs: status.minActiveLibraries
          })
        }}
      </p>

      <div v-if="status" class="ds-row collective-meta-row">
        <span class="ds-text-muted">{{ t('admin.collectiveLastRun', { date: formatDate(status.lastRunAt) }) }}</span>
        <span class="ds-text-muted">·</span>
        <span class="ds-text-muted">{{ t('admin.collectiveLastDigest', { date: formatDate(status.lastDigestAt) }) }}</span>
      </div>

      <div class="ds-row collective-actions">
        <button type="button" class="ds-btn ds-btn--sm" :disabled="simulating" @click="runSimulation">
          <Eye :size="15" aria-hidden="true" />
          <span>{{ simulating ? t('admin.collectiveSimulatingBtn') : t('admin.collectiveSimulateBtn') }}</span>
        </button>
        <button
          type="button"
          class="ds-btn ds-btn--soft ds-btn--sm"
          :disabled="promoting"
          @click="runPromotePreview(true)"
        >
          <UploadCloud :size="15" aria-hidden="true" />
          <span>{{ promoting ? t('admin.collectivePromoteRunningBtn') : t('admin.collectivePromotePreviewBtn') }}</span>
        </button>
      </div>
    </div>

    <!-- Aperçu promotion rétroactive Admin -->
    <div v-if="promoteReport" class="ds-card ds-stack">
      <div class="ds-row ds-row--between">
        <h3>{{ t('admin.collectivePromoteTitle') }}</h3>
        <button
          v-if="promoteReport.dryRun && promoteReport.eligibleBooksCount > 0"
          type="button"
          class="ds-btn ds-btn--primary ds-btn--sm"
          :disabled="promoting"
          @click="runPromotePreview(false)"
        >
          <Check :size="15" aria-hidden="true" />
          <span>{{ t('admin.collectivePromoteApplyBtn', { count: promoteReport.eligibleBooksCount }) }}</span>
        </button>
      </div>

      <p class="ds-text-muted">
        {{
          t('admin.collectivePromoteSummary', {
            eligible: promoteReport.eligibleBooksCount,
            scanned: promoteReport.scannedOverridesCount,
            confirmed: promoteReport.confirmedByAuditLogCount
          })
        }}
      </p>

      <p v-if="promoteReport.samples.length === 0" class="ds-text-muted">
        {{ t('admin.collectivePromoteEmpty') }}
      </p>

      <div v-else class="collective-list">
        <div v-for="item in promoteReport.samples" :key="item.bookId" class="ds-panel collective-sample-row">
          <div class="ds-row ds-row--between">
            <strong>{{ item.title }}</strong>
            <span v-if="item.confirmedByAuditLog" class="ds-badge ds-badge--accent">
              {{ t('admin.collectivePromoteConfirmedTag') }}
            </span>
          </div>
          <div class="ds-row collective-chips">
            <span v-for="f in item.changedFields" :key="f" class="ds-badge ds-badge--muted">{{ f }}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- Aperçu simulation (lecture seule) -->
    <div v-if="simulationReport" class="ds-card ds-stack">
      <h3>{{ t('admin.collectiveSimulationTitle') }}</h3>
      <p class="ds-text-muted">
        {{
          t('admin.collectiveSimulationSummary', {
            books: simulationReport.booksScanned,
            auto: simulationReport.autoAppliedCount,
            pending: simulationReport.pendingUpsertedCount,
            locked: simulationReport.skippedLockedByAdminCount
          })
        }}
      </p>
      <p v-if="simulationReport.proposals.length === 0" class="ds-text-muted">
        {{ t('admin.collectiveSimulationEmpty') }}
      </p>
      <div v-else class="collective-list">
        <div v-for="p in simulationReport.proposals" :key="p.id" class="ds-panel ds-stack">
          <div class="ds-row ds-row--between">
            <strong>{{ p.targetTitle }} · {{ fieldLabel(p.fieldKey) }}</strong>
            <span class="ds-badge" :class="p.mode === 'auto' ? 'ds-badge--success' : 'ds-badge--accent'">
              {{ p.mode === 'auto' ? t('admin.collectiveModeAuto') : t('admin.collectiveModeAdmin') }}
            </span>
          </div>
          <div class="ds-text-muted collective-votes">
            {{
              t('admin.collectiveVotesLine', {
                votesFor: p.votesFor,
                votesAgainst: p.votesAgainstExplicit,
                wilson: Math.round(p.wilsonLowerBound * 100)
              })
            }}
            <template v-if="p.votesAgainstImplicit > 0">
              · {{ t('admin.collectiveImplicitOwners', { count: p.votesAgainstImplicit }) }}
            </template>
          </div>
          <div class="collective-diff">
            <span><strong>{{ t('admin.collectiveCurrentLabel') }} :</strong> {{ formatValue(p.currentValue) }}</span>
            <span><strong>{{ t('admin.collectiveProposedLabel') }} :</strong> {{ formatValue(p.proposedValue) }}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- File de validation & historique des propositions collectives -->
    <div class="ds-card ds-stack">
      <div class="ds-row collective-filters">
        <button
          type="button"
          class="ds-btn ds-btn--sm"
          :class="{ 'ds-btn--primary': statusFilter === 'pending' }"
          @click="statusFilter = 'pending'"
        >
          {{ t('admin.collectiveFilterPending', { count: status?.pendingCount ?? 0 }) }}
        </button>
        <button
          type="button"
          class="ds-btn ds-btn--sm"
          :class="{ 'ds-btn--primary': statusFilter === 'auto_applied' }"
          @click="statusFilter = 'auto_applied'"
        >
          {{ t('admin.collectiveFilterAuto', { count: status?.autoAppliedCount ?? 0 }) }}
        </button>
        <button
          type="button"
          class="ds-btn ds-btn--sm"
          :class="{ 'ds-btn--primary': statusFilter === 'admin_approved' }"
          @click="statusFilter = 'admin_approved'"
        >
          {{ t('admin.collectiveFilterApproved', { count: status?.approvedCount ?? 0 }) }}
        </button>
        <button
          type="button"
          class="ds-btn ds-btn--sm"
          :class="{ 'ds-btn--primary': statusFilter === 'admin_rejected' }"
          @click="statusFilter = 'admin_rejected'"
        >
          {{ t('admin.collectiveFilterRejected', { count: status?.rejectedCount ?? 0 }) }}
        </button>
        <button
          type="button"
          class="ds-btn ds-btn--sm"
          :class="{ 'ds-btn--primary': statusFilter === 'all' }"
          @click="statusFilter = 'all'"
        >
          {{ t('admin.collectiveFilterAll', { count: totalCount }) }}
        </button>
      </div>

      <p v-if="loading" class="ds-text-muted">{{ t('app.loading') }}</p>
      <p v-else-if="filteredProposals.length === 0" class="ds-text-muted">
        {{ t('admin.collectiveProposalsEmpty') }}
      </p>

      <div v-else class="collective-list">
        <article v-for="p in filteredProposals" :key="p.id" class="ds-panel ds-stack">
          <div class="ds-row ds-row--between collective-proposal-head">
            <div>
              <strong>{{ p.targetTitle }}</strong>
              <span class="ds-text-muted"> · {{ fieldLabel(p.fieldKey) }}</span>
            </div>
            <span class="ds-badge ds-badge--muted">{{ statusLabel(p.status) }}</span>
          </div>

          <div class="ds-text-muted collective-votes">
            {{
              t('admin.collectiveVotesLine', {
                votesFor: p.votesFor,
                votesAgainst: p.votesAgainstExplicit,
                wilson: Math.round(p.wilsonLowerBound * 100)
              })
            }}
            <template v-if="p.votesAgainstImplicit > 0">
              · {{ t('admin.collectiveImplicitOwners', { count: p.votesAgainstImplicit }) }}
            </template>
          </div>

          <div class="collective-diff">
            <span><strong>{{ t('admin.collectiveCurrentLabel') }} :</strong> {{ formatValue(p.currentValue) }}</span>
            <span><strong>{{ t('admin.collectiveProposedLabel') }} :</strong> {{ formatValue(p.proposedValue) }}</span>
          </div>

          <div v-if="p.status === 'pending'" class="ds-row">
            <button
              type="button"
              class="ds-btn ds-btn--primary ds-btn--sm"
              :disabled="decidingId === p.id"
              @click="handleDecision(p, 'approve')"
            >
              <Check :size="15" aria-hidden="true" />
              <span>{{ t('admin.collectiveApproveBtn') }}</span>
            </button>
            <button
              type="button"
              class="ds-btn ds-btn--sm"
              :disabled="decidingId === p.id"
              @click="handleDecision(p, 'reject')"
            >
              <X :size="15" aria-hidden="true" />
              <span>{{ t('admin.collectiveRejectBtn') }}</span>
            </button>
          </div>
        </article>
      </div>
    </div>
  </div>
</template>

<style scoped>
.collective-head {
  align-items: flex-start;
  flex-wrap: wrap;
  gap: var(--space-3);
}

.collective-head__title {
  gap: var(--space-1);
}

.collective-head__title h2,
.collective-head__title p {
  margin: 0;
}

.collective-rule-hint {
  margin: 0;
  font-size: 0.85rem;
}

.collective-meta-row {
  flex-wrap: wrap;
  gap: var(--space-2);
  font-size: 0.82rem;
}

.collective-actions,
.collective-filters,
.collective-chips {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.collective-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.collective-sample-row {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.collective-proposal-head {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.collective-votes {
  font-size: 0.84rem;
}

.collective-diff {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-size: 0.88rem;
}
</style>

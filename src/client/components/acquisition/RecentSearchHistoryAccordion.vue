<!-- src/client/components/acquisition/RecentSearchHistoryAccordion.vue -->
<!-- Historique commun (conservé pendant 1 mois) des dernières validations effectuées depuis
     Scan simple, Mode Rafale et Recherche texte. -->
<script setup lang="ts">
import { useRouter } from 'vue-router';
import { BookOpen, Clock, Trash2 } from '@lucide/vue';
import { useScanStore, type RecentSearchHistoryItem } from '../../stores/scan.store';
import { formatShortDateTimeFr } from '../../utils/date-format.util';
import { t } from '../../../shared/locales';

const router = useRouter();
const scanStore = useScanStore();

function formatDate(iso: string): string {
  return formatShortDateTimeFr(iso, {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function sourceLabel(source: RecentSearchHistoryItem['source']): string {
  if (source === 'burst') return t('scan.recentHistorySourceBurst');
  if (source === 'simple') return t('scan.recentHistorySourceSimple');
  return t('scan.recentHistorySourceSearch');
}

function openItem(entry: RecentSearchHistoryItem): void {
  if (entry.bookId) {
    void router.push(`/book/${encodeURIComponent(entry.bookId)}`);
  }
}
</script>

<template>
  <details class="ds-card ds-accordion recent-history-accordion">
    <summary class="recent-history-accordion__summary">
      <span class="ds-row">
        <Clock :size="17" aria-hidden="true" />
        <strong>{{ t('scan.recentHistoryTitle') }} ({{ scanStore.recentSearchHistory.length }})</strong>
      </span>
      <span class="ds-text-muted recent-history-accordion__retention">
        {{ t('scan.recentHistoryRetentionHint') }}
      </span>
    </summary>

    <div class="recent-history-accordion__body ds-stack--sm">
      <p v-if="scanStore.recentSearchHistory.length === 0" class="ds-text-muted recent-history-accordion__empty">
        {{ t('scan.recentHistoryEmpty') }}
      </p>

      <template v-else>
        <div class="recent-history-list">
          <component
            :is="entry.bookId ? 'button' : 'div'"
            v-for="entry in scanStore.recentSearchHistory"
            :key="entry.id"
            :type="entry.bookId ? 'button' : undefined"
            class="ds-panel recent-history-card"
            :class="{ 'recent-history-card--clickable': Boolean(entry.bookId) }"
            @click="entry.bookId ? openItem(entry) : undefined"
          >
            <span class="recent-history-card__thumb">
              <img v-if="entry.coverUrl" :src="entry.coverUrl" :alt="entry.title" loading="lazy" />
              <BookOpen v-else :size="18" aria-hidden="true" />
            </span>

            <span class="recent-history-card__info">
              <span class="ds-row ds-row--between">
                <strong class="recent-history-card__title">{{ entry.title }}</strong>
                <span class="ds-text-muted recent-history-card__date">{{ formatDate(entry.createdAt) }}</span>
              </span>
              <span class="ds-chips">
                <span class="ds-badge">{{ sourceLabel(entry.source) }}</span>
                <span
                  class="ds-badge"
                  :class="entry.action === 'owned' ? 'ds-badge--success' : 'ds-badge--accent'"
                >
                  {{
                    entry.action === 'owned'
                      ? t('scan.recentHistoryActionOwned')
                      : t('scan.recentHistoryActionWish')
                  }}
                </span>
                <span v-if="entry.count > 1" class="ds-badge">
                  {{ t('collection.booksCount', { count: entry.count }) }}
                </span>
              </span>
            </span>
          </component>
        </div>

        <div class="ds-row recent-history-footer">
          <button
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm"
            @click="scanStore.clearRecentSearchHistory()"
          >
            <Trash2 :size="14" aria-hidden="true" />
            {{ t('scan.recentHistoryClearBtn') }}
          </button>
        </div>
      </template>
    </div>
  </details>
</template>

<style scoped>
.recent-history-accordion__summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.recent-history-accordion__retention {
  font-size: 0.8rem;
}

.recent-history-accordion__body {
  padding-top: var(--space-3);
}

.recent-history-accordion__empty {
  margin: 0;
  font-size: 0.9rem;
}

.recent-history-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.recent-history-card {
  width: 100%;
  display: flex;
  align-items: center;
  gap: var(--space-3);
  text-align: left;
  color: inherit;
}

.recent-history-card--clickable {
  cursor: pointer;
}

.recent-history-card__thumb {
  width: 40px;
  height: 54px;
  flex-shrink: 0;
  border-radius: var(--radius-sm);
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
}

.recent-history-card__thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.recent-history-card__info {
  flex: 1;
  min-inline-size: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.recent-history-card__title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.recent-history-card__date {
  font-size: 0.78rem;
  flex-shrink: 0;
}

.recent-history-footer {
  justify-content: flex-end;
}
</style>

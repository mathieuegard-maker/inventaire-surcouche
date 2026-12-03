<!-- src/client/components/books/SeriesCard.vue -->
<script setup lang="ts">
import { computed } from 'vue';
import type { SeriesView } from '../../../shared/types/domain.types';
import { formatCompactAuthors } from '../../../shared/bibliographic/text-normalize.util';
import { t } from '../../../shared/locales';

const props = withDefaults(
  defineProps<{
    series: SeriesView;
    selectable?: boolean;
    selected?: boolean;
    selectionMode?: boolean;
  }>(),
  {
    selectable: false,
    selected: false,
    selectionMode: false
  }
);

const emit = defineEmits<{
  (e: 'toggle-select', seriesId: string): void;
  (e: 'open', seriesId: string): void;
}>();

function handleCardClick(): void {
  if (props.selectable && props.selectionMode) {
    emit('toggle-select', props.series.id);
    return;
  }
  emit('open', props.series.id);
}

const progressPercent = computed(() => {
  const total = Math.max(1, props.series.knownVolumesCount);
  return Math.min(100, Math.round((props.series.ownedCount / total) * 100));
});

const authorMeta = computed(() => formatCompactAuthors(props.series.primaryAuthors, '', 2));
</script>

<template>
  <article
    class="series-card"
    :class="{ 'series-card--selected': selected }"
    @click="handleCardClick"
  >
    <label v-if="selectable" class="series-card__select" @click.stop>
      <input
        type="checkbox"
        :checked="selected"
        :aria-label="t('collection.selectItem', { title: series.canonicalName })"
        @change="emit('toggle-select', series.id)"
      />
    </label>

    <div class="series-card__cover">
      <img v-if="series.coverUrl" :src="series.coverUrl" :alt="series.canonicalName" loading="lazy" />
      <div v-else class="series-card__placeholder">
        <span>{{ series.canonicalName.slice(0, 2).toUpperCase() }}</span>
      </div>
    </div>

    <div class="series-card__body" :class="{ 'series-card__body--selectable': selectable }">
      <h3 class="series-card__title">{{ series.canonicalName }}</h3>
      <p
        v-if="authorMeta.display"
        class="ds-text-muted series-card__authors"
        :title="authorMeta.full"
      >
        {{ authorMeta.display }}
      </p>
      <div class="series-card__progress-row">
        <span class="ds-badge ds-badge--accent">
          {{ t('collection.ownedProgress', { owned: series.ownedCount, total: series.knownVolumesCount }) }}
        </span>
      </div>
      <div class="series-card__bar" role="progressbar" :aria-valuenow="progressPercent" aria-valuemin="0" aria-valuemax="100">
        <div class="series-card__bar-fill" :style="{ width: `${progressPercent}%` }" />
      </div>
    </div>
  </article>
</template>

<style scoped>
.series-card {
  position: relative;
  display: flex;
  gap: var(--space-3);
  padding: var(--space-3);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-sm);
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}

.series-card:hover {
  border-color: var(--accent);
}

.series-card--selected {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.series-card__select {
  position: absolute;
  top: 0;
  right: 0;
  z-index: 2;
  width: 44px;
  height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.series-card__select input[type='checkbox'] {
  width: 20px;
  height: 20px;
  accent-color: var(--accent);
  cursor: pointer;
}

.series-card__cover {
  flex: 0 0 60px;
  width: 60px;
  height: 86px;
  border-radius: var(--radius-sm);
  overflow: hidden;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
}

.series-card__cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.series-card__placeholder {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  color: var(--text-muted);
}

.series-card__body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.series-card__body--selectable {
  padding-right: var(--space-5);
}

.series-card__title {
  font-size: 0.98rem;
  font-weight: 700;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.series-card__authors {
  font-size: 0.82rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.series-card__bar {
  height: 6px;
  width: 100%;
  border-radius: var(--radius-pill);
  background: var(--bg-elevated);
  overflow: hidden;
  margin-top: var(--space-1);
}

.series-card__bar-fill {
  height: 100%;
  background: var(--accent);
  border-radius: var(--radius-pill);
}
</style>

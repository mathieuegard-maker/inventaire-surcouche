<!-- src/client/components/acquisition/LibraryCommitProgressCard.vue -->
<!-- Composant unique (DRY) affiché pendant tout ajout d'ouvrages à la bibliothèque
     (Photo IA, Dictée IA, Mode Rafale, Recherche texte). -->
<script setup lang="ts">
import { computed } from 'vue';
import { BookOpen } from '@lucide/vue';
import { t } from '../../../shared/locales';

const props = withDefaults(
  defineProps<{
    done?: number;
    total?: number;
    hint?: string;
    cancellable?: boolean;
    busy?: boolean;
  }>(),
  {
    done: undefined,
    total: undefined,
    hint: undefined,
    cancellable: false,
    busy: false
  }
);

const emit = defineEmits<{
  (e: 'cancel'): void;
}>();

const hasProgress = computed(() => typeof props.total === 'number' && props.total > 0);
const safeTotal = computed(() => Math.max(1, props.total ?? 1));
const safeDone = computed(() => Math.min(safeTotal.value, Math.max(0, props.done ?? 0)));

const headingText = computed(() =>
  hasProgress.value
    ? t('scan.addingToLibraryProgress', { done: safeDone.value, total: safeTotal.value })
    : t('scan.addingToLibraryTitle')
);
</script>

<template>
  <div class="ds-card ds-stack commit-progress-card" role="status" aria-live="polite">
    <div class="ds-row ds-row--between commit-progress-card__head">
      <div class="ds-row">
        <BookOpen :size="19" class="commit-progress-card__icon" aria-hidden="true" />
        <strong>{{ headingText }}</strong>
      </div>
      <button
        v-if="cancellable"
        type="button"
        class="ds-btn ds-btn--sm ds-btn--danger"
        :disabled="busy"
        @click="emit('cancel')"
      >
        {{ t('scan.stopJobBtn') }}
      </button>
    </div>

    <progress
      v-if="hasProgress"
      class="commit-progress-card__bar"
      :value="safeDone"
      :max="safeTotal"
    />
    <progress v-else class="commit-progress-card__bar" />

    <p class="ds-text-muted commit-progress-card__hint">
      {{ hint || t('scan.addingToLibraryHint') }}
    </p>
  </div>
</template>

<style scoped>
.commit-progress-card__head {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.commit-progress-card__icon {
  color: var(--accent);
  flex-shrink: 0;
}

.commit-progress-card__bar {
  width: 100%;
  height: 8px;
  accent-color: var(--accent);
}

.commit-progress-card__hint {
  margin: 0;
  font-size: 0.88rem;
}
</style>

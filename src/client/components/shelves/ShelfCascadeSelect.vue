<!-- src/client/components/shelves/ShelfCascadeSelect.vue -->
<!-- Sélecteur en cascade 1 à 3 niveaux piloté par la configuration d'étagères du foyer.
     Autorise la sélection d'un niveau intermédiaire (ex. Pièce + Bibliothèque sans Rayon). -->
<script setup lang="ts">
import { computed, useId } from 'vue';
import { compareShelves, getShelfAncestorIds } from '../../../shared/bibliographic/shelf-tree.util';
import type { ShelfItem, ShelfLevelLabels } from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

const props = withDefaults(
  defineProps<{
    modelValue: string | null;
    shelves: readonly ShelfItem[];
    levelLabels: ShelfLevelLabels;
    noneLabel?: string;
    disabled?: boolean;
  }>(),
  {
    disabled: false
  }
);

const emit = defineEmits<{
  (e: 'update:modelValue', value: string | null): void;
}>();

const uid = useId();

const shelfMap = computed(() => {
  const m = new Map<string, ShelfItem>();
  for (const s of props.shelves) m.set(s.id, s);
  return m;
});

const ancestorChain = computed(() => getShelfAncestorIds(props.modelValue, shelfMap.value));

const levels = computed(() => {
  const maxLevels = Math.min(3, Math.max(1, props.levelLabels.length));
  const out: Array<{ level: number; label: string; selectedId: string; options: ShelfItem[]; visible: boolean }> = [];

  for (let i = 0; i < maxLevels; i++) {
    const levelNum = i + 1;
    const parentId = i === 0 ? null : (ancestorChain.value[i - 1] ?? null);
    const parentReady = i === 0 || Boolean(parentId);
    const options = parentReady
      ? props.shelves
          .filter((s) => s.level === levelNum && (s.parentId ?? null) === parentId)
          .sort(compareShelves)
      : [];
    out.push({
      level: levelNum,
      label: props.levelLabels[i] ?? t('shelves.levelIndexLabel', { n: levelNum }),
      selectedId: ancestorChain.value[i] ?? '',
      options,
      visible: i === 0 || (parentReady && options.length > 0)
    });
  }

  return out;
});

function handleLevelChange(levelIndex: number, event: Event): void {
  const raw = (event.target as HTMLSelectElement).value;
  if (!raw) {
    // Remonte au parent immédiat (ou null si niveau 1)
    const fallbackParent = levelIndex > 0 ? (ancestorChain.value[levelIndex - 1] ?? null) : null;
    emit('update:modelValue', fallbackParent);
    return;
  }
  emit('update:modelValue', raw);
}
</script>

<template>
  <div class="shelf-cascade ds-stack">
    <template v-for="(lvl, idx) in levels" :key="lvl.level">
      <div v-if="lvl.visible" class="ds-field">
        <label class="ds-label" :for="`${uid}-lvl-${lvl.level}`">{{ lvl.label }}</label>
        <select
          :id="`${uid}-lvl-${lvl.level}`"
          class="ds-input"
          :value="lvl.selectedId"
          :disabled="disabled || lvl.options.length === 0"
          @change="handleLevelChange(idx, $event)"
        >
          <option value="">
            {{ idx === 0 ? (noneLabel ?? t('shelves.noneOption')) : t('shelves.levelSelectPlaceholder', { level: lvl.label }) }}
          </option>
          <option v-for="opt in lvl.options" :key="opt.id" :value="opt.id">
            {{ opt.name }}
          </option>
        </select>
      </div>
    </template>
  </div>
</template>

<style scoped>
.shelf-cascade {
  gap: var(--space-2);
}
</style>

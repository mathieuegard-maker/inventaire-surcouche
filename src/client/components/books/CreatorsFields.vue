<!-- src/client/components/books/CreatorsFields.vue -->
<!-- Champ Auteur(s) rapide + tiroir dépliable (replié par défaut) pour préciser
     Scénariste(s), Dessinateur(s) et Coloriste(s) sur l'ensemble des modales et pages d'édition (100 % DRY). -->
<script lang="ts">
export function splitCreatorNames(raw: string): string[] {
  return raw
    .split(/[,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function mergeCreatorFields(input: {
  authorsText: string;
  scriptwritersText: string;
  illustratorsText: string;
  coloristsText: string;
}): {
  authors: string[];
  scriptwriters: string[];
  illustrators: string[];
  colorists: string[];
} {
  const parsedAuthors = splitCreatorNames(input.authorsText);
  const scriptwriters = splitCreatorNames(input.scriptwritersText);
  const illustrators = splitCreatorNames(input.illustratorsText);
  const colorists = splitCreatorNames(input.coloristsText);

  const authors: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (name: string) => {
    const key = name.toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    authors.push(name);
  };
  for (const a of parsedAuthors) pushUnique(a);
  for (const a of scriptwriters) pushUnique(a);
  for (const a of illustrators) pushUnique(a);
  for (const a of colorists) pushUnique(a);

  return { authors, scriptwriters, illustrators, colorists };
}
</script>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { ChevronDown, ChevronUp } from '@lucide/vue';
import { t } from '../../../shared/locales';

const props = withDefaults(
  defineProps<{
    authorsText: string;
    scriptwritersText: string;
    illustratorsText: string;
    coloristsText: string;
    idPrefix?: string;
    hideAuthorsLabel?: boolean;
  }>(),
  {
    idPrefix: 'creators',
    hideAuthorsLabel: false
  }
);

const emit = defineEmits<{
  (e: 'update:authorsText', value: string): void;
  (e: 'update:scriptwritersText', value: string): void;
  (e: 'update:illustratorsText', value: string): void;
  (e: 'update:coloristsText', value: string): void;
}>();

const expanded = ref(false);

const filledRolesCount = computed(() => {
  let count = 0;
  if (props.scriptwritersText.trim()) count += 1;
  if (props.illustratorsText.trim()) count += 1;
  if (props.coloristsText.trim()) count += 1;
  return count;
});
</script>

<template>
  <div class="ds-stack--sm creators-fields">
    <div class="ds-field">
      <label v-if="!hideAuthorsLabel" class="ds-label" :for="`${idPrefix}-authors`">{{ t('book.authorsLabel') }}</label>
      <input
        :id="`${idPrefix}-authors`"
        :value="authorsText"
        type="text"
        class="ds-input"
        :aria-label="hideAuthorsLabel ? t('book.authorsLabel') : undefined"
        @input="emit('update:authorsText', ($event.target as HTMLInputElement).value)"
      />
    </div>

    <div class="creators-fields__toggle-row">
      <button
        type="button"
        class="ds-btn ds-btn--ghost ds-btn--sm creators-fields__toggle-btn"
        :aria-expanded="expanded"
        @click="expanded = !expanded"
      >
        <ChevronUp v-if="expanded" :size="15" aria-hidden="true" />
        <ChevronDown v-else :size="15" aria-hidden="true" />
        <span>{{ expanded ? t('book.creatorsToggleHide') : t('book.creatorsToggleShow') }}</span>
        <span v-if="!expanded && filledRolesCount > 0" class="ds-badge ds-badge--accent">
          {{ t('book.creatorsFilledBadge', { count: filledRolesCount }) }}
        </span>
      </button>
    </div>

    <div v-if="expanded" class="ds-panel ds-stack--sm creators-fields__roles">
      <div class="ds-grid-3">
        <div class="ds-field">
          <label class="ds-label" :for="`${idPrefix}-scriptwriters`">{{ t('book.scriptwritersEditLabel') }}</label>
          <input
            :id="`${idPrefix}-scriptwriters`"
            :value="scriptwritersText"
            type="text"
            class="ds-input"
            @input="emit('update:scriptwritersText', ($event.target as HTMLInputElement).value)"
          />
        </div>
        <div class="ds-field">
          <label class="ds-label" :for="`${idPrefix}-illustrators`">{{ t('book.illustratorsEditLabel') }}</label>
          <input
            :id="`${idPrefix}-illustrators`"
            :value="illustratorsText"
            type="text"
            class="ds-input"
            @input="emit('update:illustratorsText', ($event.target as HTMLInputElement).value)"
          />
        </div>
        <div class="ds-field">
          <label class="ds-label" :for="`${idPrefix}-colorists`">{{ t('book.coloristsEditLabel') }}</label>
          <input
            :id="`${idPrefix}-colorists`"
            :value="coloristsText"
            type="text"
            class="ds-input"
            @input="emit('update:coloristsText', ($event.target as HTMLInputElement).value)"
          />
        </div>
      </div>
      <p class="ds-text-muted creators-fields__hint">{{ t('book.creatorsEditHint') }}</p>
    </div>
  </div>
</template>

<style scoped>
.creators-fields__toggle-row {
  display: flex;
  align-items: center;
}

.creators-fields__toggle-btn {
  padding-left: var(--space-1);
  padding-right: var(--space-2);
  color: var(--text-secondary);
}

.creators-fields__hint {
  margin: 0;
  font-size: 0.82rem;
}
</style>

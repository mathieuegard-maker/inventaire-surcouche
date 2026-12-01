<!-- src/client/components/books/BookCoreFields.vue -->
<!-- Socle DRY des champs communs d'une fiche livre :
     Titre, CreatorsFields (Auteur(s) + Scénariste / Dessinateur / Coloriste dépliables),
     Série / N° de tome / One-shot, Éditeur / Année / Pages, Genre principal.
     Partagé entre BookCreateForm, BookEditView et PhotoItemModal (« Modifier la fiche »). -->
<script setup lang="ts">
import CreatorsFields from './CreatorsFields.vue';
import { BOOK_MAIN_CATEGORIES, type BookMainCategory } from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

withDefaults(
  defineProps<{
    title: string;
    authorsText: string;
    scriptwritersText: string;
    illustratorsText: string;
    coloristsText: string;
    seriesName: string;
    volumeNumber: string;
    oneShot: boolean;
    publisher: string;
    publishYear: string;
    pageCount: string;
    mainCategory: BookMainCategory | '';
    allowEmptyCategory?: boolean;
    idPrefix?: string;
  }>(),
  {
    allowEmptyCategory: false,
    idPrefix: 'book'
  }
);

const emit = defineEmits<{
  (e: 'update:title', value: string): void;
  (e: 'update:authorsText', value: string): void;
  (e: 'update:scriptwritersText', value: string): void;
  (e: 'update:illustratorsText', value: string): void;
  (e: 'update:coloristsText', value: string): void;
  (e: 'update:seriesName', value: string): void;
  (e: 'update:volumeNumber', value: string): void;
  (e: 'update:oneShot', value: boolean): void;
  (e: 'update:publisher', value: string): void;
  (e: 'update:publishYear', value: string): void;
  (e: 'update:pageCount', value: string): void;
  (e: 'update:mainCategory', value: BookMainCategory | ''): void;
}>();
</script>

<template>
  <div class="ds-stack">
    <div class="ds-field">
      <label class="ds-label" :for="`${idPrefix}-title`">{{ t('scan.fieldTitle') }}</label>
      <input
        :id="`${idPrefix}-title`"
        :value="title"
        type="text"
        class="ds-input"
        required
        @input="emit('update:title', ($event.target as HTMLInputElement).value)"
      />
    </div>

    <CreatorsFields
      :authors-text="authorsText"
      :scriptwriters-text="scriptwritersText"
      :illustrators-text="illustratorsText"
      :colorists-text="coloristsText"
      :id-prefix="idPrefix"
      @update:authors-text="(v) => emit('update:authorsText', v)"
      @update:scriptwriters-text="(v) => emit('update:scriptwritersText', v)"
      @update:illustrators-text="(v) => emit('update:illustratorsText', v)"
      @update:colorists-text="(v) => emit('update:coloristsText', v)"
    />

    <div class="ds-grid-2">
      <div class="ds-field">
        <label class="ds-label" :for="`${idPrefix}-series`">{{ t('scan.fieldSeries') }}</label>
        <input
          :id="`${idPrefix}-series`"
          :value="seriesName"
          type="text"
          class="ds-input"
          :disabled="oneShot"
          @input="emit('update:seriesName', ($event.target as HTMLInputElement).value)"
        />
      </div>
      <div class="ds-field">
        <label class="ds-label" :for="`${idPrefix}-volume`">{{ t('scan.fieldVolume') }}</label>
        <input
          :id="`${idPrefix}-volume`"
          :value="volumeNumber"
          type="text"
          class="ds-input"
          :disabled="oneShot"
          @input="emit('update:volumeNumber', ($event.target as HTMLInputElement).value)"
        />
      </div>
    </div>

    <label class="ds-checkbox">
      <input
        :checked="oneShot"
        type="checkbox"
        @change="emit('update:oneShot', ($event.target as HTMLInputElement).checked)"
      />
      <span>{{ t('book.noSeriesCheckbox') }}</span>
    </label>

    <slot name="after-oneshot" />

    <div class="ds-grid-3">
      <div class="ds-field">
        <label class="ds-label" :for="`${idPrefix}-publisher`">{{ t('book.publisherLabel') }}</label>
        <input
          :id="`${idPrefix}-publisher`"
          :value="publisher"
          type="text"
          class="ds-input"
          @input="emit('update:publisher', ($event.target as HTMLInputElement).value)"
        />
      </div>
      <div class="ds-field">
        <label class="ds-label" :for="`${idPrefix}-year`">{{ t('book.publishYearLabel') }}</label>
        <input
          :id="`${idPrefix}-year`"
          :value="publishYear"
          type="text"
          class="ds-input"
          @input="emit('update:publishYear', ($event.target as HTMLInputElement).value)"
        />
      </div>
      <div class="ds-field">
        <label class="ds-label" :for="`${idPrefix}-pages`">{{ t('book.pageCountLabel') }}</label>
        <input
          :id="`${idPrefix}-pages`"
          :value="pageCount"
          type="number"
          min="1"
          class="ds-input"
          @input="emit('update:pageCount', ($event.target as HTMLInputElement).value)"
        />
      </div>
    </div>

    <div :class="$slots['after-category'] ? 'ds-grid-2' : undefined">
      <div class="ds-field">
        <label class="ds-label" :for="`${idPrefix}-category`">{{ t('book.categoryLabel') }}</label>
        <select
          :id="`${idPrefix}-category`"
          :value="mainCategory"
          class="ds-input"
          @change="emit('update:mainCategory', ($event.target as HTMLSelectElement).value as BookMainCategory | '')"
        >
          <option v-if="allowEmptyCategory" value="">—</option>
          <option v-for="cat in BOOK_MAIN_CATEGORIES" :key="cat" :value="cat">{{ cat }}</option>
        </select>
      </div>

      <slot name="after-category" />
    </div>
  </div>
</template>

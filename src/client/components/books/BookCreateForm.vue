<!-- src/client/components/books/BookCreateForm.vue -->
<!-- Formulaire réutilisable (DRY) de création manuelle d'un livre :
     partagé entre la page dédiée `/books/new` (BookCreateView.vue) et la modale « Ajouter un tome »
     directement intégrée dans la fiche Série (SeriesDetailView.vue). -->
<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import CreatorsFields, { mergeCreatorFields } from './CreatorsFields.vue';
import IntegralFields from './IntegralFields.vue';
import CoverPicker from './CoverPicker.vue';
import { useLibraryStore } from '../../stores/library.store';
import { useAuthStore } from '../../stores/auth.store';
import { useUiStore } from '../../stores/ui.store';
import { ApiClientError } from '../../api/client';
import { normalizeTextKey } from '../../../shared/bibliographic/text-normalize.util';
import type { BookMainCategory, BookView, OwnershipStatus } from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

export interface BookCreateFormInitial {
  isbn13?: string;
  title?: string;
  authors?: string[];
  scriptwriters?: string[];
  illustrators?: string[];
  colorists?: string[];
  seriesId?: string | null;
  seriesName?: string | null;
  volumeNumber?: string;
  publisher?: string | null;
  publishYear?: string | null;
  mainCategory?: BookMainCategory;
  genres?: string[];
  oneShot?: boolean;
  expandSeries?: boolean;
  ownershipStatus?: OwnershipStatus;
}

const CATEGORIES: BookMainCategory[] = [
  'BD',
  'Manga',
  'Comics',
  'Roman',
  'Jeunesse',
  'Essai',
  'Poésie / Théâtre',
  'Pratique',
  'Art / Beau livre',
  'Autre'
];

const props = withDefaults(
  defineProps<{
    initial?: BookCreateFormInitial;
    embedded?: boolean;
    idPrefix?: string;
  }>(),
  {
    initial: undefined,
    embedded: false,
    idPrefix: 'create'
  }
);

const emit = defineEmits<{
  (e: 'created', book: BookView): void;
  (e: 'cancel'): void;
}>();

const libraryStore = useLibraryStore();
const authStore = useAuthStore();
const uiStore = useUiStore();

const isbn13 = ref('');
const title = ref('');
const authorsText = ref('');
const scriptwritersText = ref('');
const illustratorsText = ref('');
const coloristsText = ref('');
const seriesName = ref('');
const initialSeriesId = ref<string | null>(null);
const initialSeriesNameKey = ref('');
const oneShot = ref(false);
const expandSeries = ref(true);
const volumeNumber = ref('');
const isIntegral = ref(false);
const includedVolumes = ref<string[]>([]);
const publisher = ref('');
const publishYear = ref('');
const pageCount = ref('');
const mainCategory = ref<BookMainCategory>('BD');
const genres = ref<string[]>([]);
const coverKey = ref<string | null>(null);
const ownershipStatus = ref<OwnershipStatus>('owned');

const prefilling = ref(false);
const submitting = ref(false);

function applyInitial(init?: BookCreateFormInitial): void {
  isbn13.value = init?.isbn13 ?? '';
  title.value = init?.title ?? '';
  authorsText.value = (init?.authors ?? []).join(', ');
  scriptwritersText.value = (init?.scriptwriters ?? []).join(', ');
  illustratorsText.value = (init?.illustrators ?? []).join(', ');
  coloristsText.value = (init?.colorists ?? []).join(', ');
  seriesName.value = init?.seriesName ?? '';
  initialSeriesId.value = init?.seriesId ?? null;
  initialSeriesNameKey.value = init?.seriesName ? normalizeTextKey(init.seriesName) : '';
  oneShot.value = init?.oneShot ?? false;
  expandSeries.value = init?.expandSeries ?? !init?.seriesId;
  volumeNumber.value = init?.volumeNumber ?? '';
  isIntegral.value = false;
  includedVolumes.value = [];
  publisher.value = init?.publisher ?? '';
  publishYear.value = init?.publishYear ?? '';
  pageCount.value = '';
  mainCategory.value = init?.mainCategory ?? 'BD';
  genres.value = [...(init?.genres ?? [])];
  coverKey.value = null;
  ownershipStatus.value = init?.ownershipStatus ?? 'owned';
}

watch(
  () => props.initial,
  (next) => applyInitial(next),
  { immediate: true }
);

async function handlePrefill(): Promise<void> {
  const clean = isbn13.value.trim();
  if (!clean) return;
  prefilling.value = true;
  try {
    const preview = await libraryStore.resolveIsbnPreview(clean);
    if (!preview) {
      uiStore.pushToast(t('book.prefillNotFound'), 'info');
      return;
    }
    title.value = preview.title;
    if (preview.authors.length > 0) authorsText.value = preview.authors.join(', ');
    if (preview.scriptwriters.length > 0) scriptwritersText.value = preview.scriptwriters.join(', ');
    if (preview.illustrators.length > 0) illustratorsText.value = preview.illustrators.join(', ');
    if ((preview.colorists ?? []).length > 0) coloristsText.value = (preview.colorists ?? []).join(', ');
    if (preview.seriesName) {
      seriesName.value = preview.seriesName;
      oneShot.value = false;
    } else if (!initialSeriesId.value) {
      seriesName.value = '';
      oneShot.value = true;
    }
    volumeNumber.value = preview.volumeNumber !== null ? String(preview.volumeNumber) : volumeNumber.value;
    isIntegral.value = preview.isIntegral;
    includedVolumes.value = [...preview.includedVolumes];
    if (preview.publisher) publisher.value = preview.publisher;
    if (preview.publishYear) publishYear.value = preview.publishYear;
    if (preview.pageCount !== null) pageCount.value = String(preview.pageCount);
    mainCategory.value = preview.mainCategory;
    if (preview.genres.length > 0) genres.value = [...preview.genres];
    if (preview.coverKey) coverKey.value = preview.coverKey;
    uiStore.pushToast(t('book.prefillSuccess'), 'success');
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('book.prefillNotFound'), 'warning');
  } finally {
    prefilling.value = false;
  }
}

function toggleGenre(label: string): void {
  const idx = genres.value.indexOf(label);
  if (idx >= 0) genres.value.splice(idx, 1);
  else genres.value.push(label);
}

async function handleCreate(): Promise<void> {
  if (!title.value.trim()) return;
  submitting.value = true;
  try {
    const mergedCreators = mergeCreatorFields({
      authorsText: authorsText.value,
      scriptwritersText: scriptwritersText.value,
      illustratorsText: illustratorsText.value,
      coloristsText: coloristsText.value
    });
    const parsedVol = /^\d+$/.test(volumeNumber.value.trim()) ? parseInt(volumeNumber.value.trim(), 10) : null;
    const parsedPages = /^\d+$/.test(pageCount.value.trim()) ? parseInt(pageCount.value.trim(), 10) : null;
    const trimmedSeries = seriesName.value.trim();
    const keepInitialSeriesId =
      !oneShot.value &&
      Boolean(initialSeriesId.value) &&
      Boolean(trimmedSeries) &&
      normalizeTextKey(trimmedSeries) === initialSeriesNameKey.value;

    const { book } = await libraryStore.createManualBook({
      isbn13: isbn13.value.trim() || undefined,
      title: title.value.trim(),
      authors: mergedCreators.authors,
      scriptwriters: mergedCreators.scriptwriters,
      illustrators: mergedCreators.illustrators,
      colorists: mergedCreators.colorists,
      seriesId: keepInitialSeriesId ? initialSeriesId.value : null,
      seriesName: oneShot.value ? null : trimmedSeries || null,
      volumeNumber: oneShot.value ? null : parsedVol,
      volumeLabel: !oneShot.value && parsedVol !== null ? String(parsedVol) : null,
      oneShot: oneShot.value,
      expandSeries: !oneShot.value && expandSeries.value,
      isIntegral: isIntegral.value,
      includedVolumes: isIntegral.value ? includedVolumes.value : [],
      publisher: publisher.value.trim() || null,
      publishYear: publishYear.value.trim() || null,
      pageCount: parsedPages,
      mainCategory: mainCategory.value,
      genres: genres.value,
      coverKey: coverKey.value,
      ownershipStatus: ownershipStatus.value
    });

    uiStore.pushToast(t('book.manualCreatedToast'), 'success');
    emit('created', book);
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    submitting.value = false;
  }
}

onMounted(() => {
  if (isbn13.value.trim()) {
    void handlePrefill();
  }
});
</script>

<template>
  <form :class="embedded ? 'ds-stack' : 'ds-card ds-stack'" @submit.prevent="handleCreate">
    <div class="ds-field">
      <label class="ds-label" :for="`${idPrefix}-isbn`">{{ t('book.isbnLabel') }}</label>
      <div class="ds-row">
        <input :id="`${idPrefix}-isbn`" v-model="isbn13" type="text" class="ds-input create-isbn-input" />
        <button
          type="button"
          class="ds-btn ds-btn--sm"
          :disabled="prefilling || !isbn13.trim()"
          @click="handlePrefill"
        >
          {{ prefilling ? t('app.loading') : t('book.prefillIsbnBtn') }}
        </button>
      </div>
    </div>

    <CoverPicker v-model="coverKey" />

    <div class="ds-field">
      <label class="ds-label" :for="`${idPrefix}-title`">{{ t('scan.fieldTitle') }}</label>
      <input :id="`${idPrefix}-title`" v-model="title" type="text" class="ds-input" required />
    </div>

    <CreatorsFields
      v-model:authors-text="authorsText"
      v-model:scriptwriters-text="scriptwritersText"
      v-model:illustrators-text="illustratorsText"
      v-model:colorists-text="coloristsText"
      :id-prefix="idPrefix"
    />

    <div class="ds-grid-2">
      <div class="ds-field">
        <label class="ds-label" :for="`${idPrefix}-series`">{{ t('scan.fieldSeries') }}</label>
        <input :id="`${idPrefix}-series`" v-model="seriesName" type="text" class="ds-input" :disabled="oneShot" />
      </div>
      <div class="ds-field">
        <label class="ds-label" :for="`${idPrefix}-volume`">{{ t('scan.fieldVolume') }}</label>
        <input :id="`${idPrefix}-volume`" v-model="volumeNumber" type="text" class="ds-input" :disabled="oneShot" />
      </div>
    </div>

    <label class="ds-checkbox">
      <input v-model="oneShot" type="checkbox" />
      <span>{{ t('book.noSeriesCheckbox') }}</span>
    </label>

    <label v-if="!oneShot && seriesName.trim()" class="ds-checkbox">
      <input v-model="expandSeries" type="checkbox" />
      <span>{{ t('book.expandSeriesCheckbox') }}</span>
    </label>

    <IntegralFields v-model:is-integral="isIntegral" v-model:included-volumes="includedVolumes" />

    <div class="ds-grid-3">
      <div class="ds-field">
        <label class="ds-label" :for="`${idPrefix}-publisher`">{{ t('book.publisherLabel') }}</label>
        <input :id="`${idPrefix}-publisher`" v-model="publisher" type="text" class="ds-input" />
      </div>
      <div class="ds-field">
        <label class="ds-label" :for="`${idPrefix}-year`">{{ t('book.publishYearLabel') }}</label>
        <input :id="`${idPrefix}-year`" v-model="publishYear" type="text" class="ds-input" />
      </div>
      <div class="ds-field">
        <label class="ds-label" :for="`${idPrefix}-pages`">{{ t('book.pageCountLabel') }}</label>
        <input :id="`${idPrefix}-pages`" v-model="pageCount" type="number" min="1" class="ds-input" />
      </div>
    </div>

    <div class="ds-grid-2">
      <div class="ds-field">
        <label class="ds-label" :for="`${idPrefix}-category`">{{ t('book.categoryLabel') }}</label>
        <select :id="`${idPrefix}-category`" v-model="mainCategory" class="ds-input">
          <option v-for="cat in CATEGORIES" :key="cat" :value="cat">{{ cat }}</option>
        </select>
      </div>

      <div class="ds-field">
        <label class="ds-label" :for="`${idPrefix}-target`">{{ t('book.ownershipTargetLabel') }}</label>
        <select :id="`${idPrefix}-target`" v-model="ownershipStatus" class="ds-input">
          <option value="owned">{{ t('book.statusOwned') }}</option>
          <option value="wish">{{ t('book.statusWished') }}</option>
          <option value="none">{{ t('book.statusUnowned') }}</option>
        </select>
      </div>
    </div>

    <div class="ds-panel ds-stack">
      <span class="ds-label">{{ t('book.genresLabel') }}</span>
      <div class="ds-chips">
        <button
          v-for="g in authStore.profile?.defaultGenres ?? []"
          :key="g"
          type="button"
          class="ds-chip create-genre-chip"
          :class="{ 'create-genre-chip--active': genres.includes(g) }"
          @click="toggleGenre(g)"
        >
          {{ g }}
        </button>
      </div>
    </div>

    <div class="ds-row create-actions-end">
      <button type="button" class="ds-btn" :disabled="submitting" @click="emit('cancel')">
        {{ t('app.cancel') }}
      </button>
      <button type="submit" class="ds-btn ds-btn--primary" :disabled="submitting || !title.trim()">
        {{ submitting ? t('app.loading') : t('app.save') }}
      </button>
    </div>
  </form>
</template>

<style scoped>
.create-isbn-input {
  flex: 1;
  min-width: 180px;
}

.create-genre-chip {
  cursor: pointer;
}

.create-genre-chip--active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}

.create-actions-end {
  justify-content: flex-end;
}
</style>

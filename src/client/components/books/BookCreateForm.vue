<!-- src/client/components/books/BookCreateForm.vue -->
<!-- Formulaire réutilisable (DRY) de création manuelle d'un livre :
     partagé entre la page dédiée `/books/new` (BookCreateView.vue) et la modale « Ajouter un tome »
     directement intégrée dans la fiche Série (SeriesDetailView.vue). -->
<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import BookCoreFields from './BookCoreFields.vue';
import { mergeCreatorFields } from './CreatorsFields.vue';
import GenresPicker from './GenresPicker.vue';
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
  isIntegral?: boolean;
  includedVolumes?: string[];
  ownershipStatus?: OwnershipStatus;
}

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
  isIntegral.value = Boolean(init?.isIntegral);
  includedVolumes.value = [...(init?.includedVolumes ?? [])];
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

    <BookCoreFields
      v-model:title="title"
      v-model:authors-text="authorsText"
      v-model:scriptwriters-text="scriptwritersText"
      v-model:illustrators-text="illustratorsText"
      v-model:colorists-text="coloristsText"
      v-model:series-name="seriesName"
      v-model:volume-number="volumeNumber"
      v-model:one-shot="oneShot"
      v-model:publisher="publisher"
      v-model:publish-year="publishYear"
      v-model:page-count="pageCount"
      :main-category="mainCategory"
      :id-prefix="idPrefix"
      @update:main-category="(v) => { if (v) mainCategory = v; }"
    >
      <template #after-oneshot>
        <label v-if="!oneShot && seriesName.trim()" class="ds-checkbox">
          <input v-model="expandSeries" type="checkbox" />
          <span>{{ t('book.expandSeriesCheckbox') }}</span>
        </label>

        <IntegralFields v-model:is-integral="isIntegral" v-model:included-volumes="includedVolumes" />
      </template>

      <template #after-category>
        <div class="ds-field">
          <label class="ds-label" :for="`${idPrefix}-target`">{{ t('book.ownershipTargetLabel') }}</label>
          <select :id="`${idPrefix}-target`" v-model="ownershipStatus" class="ds-input">
            <option value="owned">{{ t('book.statusOwned') }}</option>
            <option value="wish">{{ t('book.statusWished') }}</option>
            <option value="none">{{ t('book.statusUnowned') }}</option>
          </select>
        </div>
      </template>
    </BookCoreFields>

    <GenresPicker
      v-model="genres"
      :available-genres="authStore.profile?.defaultGenres ?? []"
      allow-add-to-defaults
      @add-default-genre="(g) => authStore.updateDefaultGenres('add', g)"
    />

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

.create-actions-end {
  justify-content: flex-end;
}
</style>

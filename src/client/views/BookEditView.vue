<!-- src/client/views/BookEditView.vue -->
<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { FolderTree, Image, RotateCcw, Search } from '@lucide/vue';
import BaseModal from '../components/base/BaseModal.vue';
import BookLookupModal from '../components/modals/BookLookupModal.vue';
import CoverChangeModal from '../components/modals/CoverChangeModal.vue';
import BookCoreFields from '../components/books/BookCoreFields.vue';
import { mergeCreatorFields } from '../components/books/CreatorsFields.vue';
import GenresPicker from '../components/books/GenresPicker.vue';
import IntegralFields from '../components/books/IntegralFields.vue';
import ShelfCascadeSelect from '../components/shelves/ShelfCascadeSelect.vue';
import { useLibraryStore } from '../stores/library.store';
import { useAuthStore } from '../stores/auth.store';
import { useUiStore } from '../stores/ui.store';
import { apiRequest } from '../api/client';
import { getErrorMessage } from '../utils/error.util';
import type { PhotoCandidateOption } from '../stores/scan.store';
import type { BookMainCategory, BookView } from '../../shared/types/domain.types';
import { t } from '../../shared/locales';

const route = useRoute();
const router = useRouter();
const libraryStore = useLibraryStore();
const authStore = useAuthStore();
const uiStore = useUiStore();

const loading = ref(true);
const saving = ref(false);
const replacing = ref(false);
const book = ref<BookView | null>(null);
const resetModalOpen = ref(false);
const replaceModalOpen = ref(false);
const coverModalOpen = ref(false);

const title = ref('');
const authorsText = ref('');
const scriptwritersText = ref('');
const illustratorsText = ref('');
const coloristsText = ref('');
const seriesName = ref('');
const oneShotForced = ref(false);
const volumeNumber = ref<string>('');
const isIntegral = ref(false);
const includedVolumes = ref<string[]>([]);
const publisher = ref('');
const publishYear = ref('');
const pageCount = ref<string>('');
const mainCategory = ref<BookMainCategory>('BD');
const genres = ref<string[]>([]);
const propagateGenresToSeries = ref(false);
const propagateToCentral = ref(true);
const shelfId = ref<string | null>(null);
const propagateShelfToSeries = ref(false);

function hydrateForm(b: BookView): void {
  title.value = b.title;
  authorsText.value = b.authors.join(', ');
  scriptwritersText.value = b.scriptwriters.join(', ');
  illustratorsText.value = b.illustrators.join(', ');
  coloristsText.value = (b.colorists ?? []).join(', ');
  seriesName.value = b.seriesName ?? '';
  oneShotForced.value = !b.seriesId && !b.seriesName;
  volumeNumber.value = b.volumeNumber !== null ? String(b.volumeNumber) : '';
  isIntegral.value = b.isIntegral;
  includedVolumes.value = [...b.includedVolumes];
  publisher.value = b.publisher ?? '';
  publishYear.value = b.publishYear ?? '';
  pageCount.value = b.pageCount !== null ? String(b.pageCount) : '';
  mainCategory.value = b.mainCategory;
  genres.value = [...b.genres];
  shelfId.value = b.shelfId ?? null;
  propagateShelfToSeries.value = false;
}

async function load(): Promise<void> {
  const id = typeof route.params.bookId === 'string' ? route.params.bookId : '';
  if (!id) return;
  loading.value = true;
  try {
    if (libraryStore.shelves.length === 0) {
      void libraryStore.refreshShelves().catch(() => {});
    }
    const res = await libraryStore.fetchBookDetail(id);
    book.value = res?.book ?? null;
    if (book.value) hydrateForm(book.value);
  } finally {
    loading.value = false;
  }
}

async function returnToBookCleanly(bookId: string): Promise<void> {
  // Évite d'empiler une nouvelle entrée /book/:id au-dessus de /edit dans l'historique :
  // revenir en arrière dépile /edit proprement pour que le retour suivant ramène à la série / liste.
  if (typeof window !== 'undefined' && window.history.length > 1) {
    router.back();
  } else {
    await router.replace(`/book/${encodeURIComponent(bookId)}`);
  }
}

async function handleSave(): Promise<void> {
  if (!book.value) return;
  saving.value = true;
  try {
    const mergedCreators = mergeCreatorFields({
      authorsText: authorsText.value,
      scriptwritersText: scriptwritersText.value,
      illustratorsText: illustratorsText.value,
      coloristsText: coloristsText.value
    });

    const parsedVol = /^\d+$/.test(volumeNumber.value.trim()) ? parseInt(volumeNumber.value.trim(), 10) : null;
    const parsedPages = /^\d+$/.test(pageCount.value.trim()) ? parseInt(pageCount.value.trim(), 10) : null;

    await libraryStore.saveBookOverrides(book.value.id, {
      title: title.value.trim(),
      authors: mergedCreators.authors,
      scriptwriters: mergedCreators.scriptwriters,
      illustrators: mergedCreators.illustrators,
      colorists: mergedCreators.colorists,
      oneShotForced: oneShotForced.value,
      seriesName: oneShotForced.value ? null : (seriesName.value.trim() || null),
      volumeNumber: parsedVol,
      volumeLabel: parsedVol !== null ? String(parsedVol) : null,
      isIntegral: isIntegral.value,
      includedVolumes: isIntegral.value ? includedVolumes.value : [],
      publisher: publisher.value.trim() || null,
      publishYear: publishYear.value.trim() || null,
      pageCount: parsedPages,
      mainCategory: mainCategory.value,
      genres: genres.value,
      propagateGenresToSeries: propagateGenresToSeries.value,
      propagateToCentral: authStore.isAdmin ? propagateToCentral.value : undefined
    });

    if (book.value.ownershipStatus === 'owned') {
      const targetSeriesId = oneShotForced.value ? null : book.value.seriesId;
      if (propagateShelfToSeries.value && targetSeriesId) {
        await libraryStore.assignBatchShelf({ seriesIds: [targetSeriesId], shelfId: shelfId.value });
      } else if (shelfId.value !== (book.value.shelfId ?? null)) {
        await libraryStore.assignBatchShelf({ bookIds: [book.value.id], shelfId: shelfId.value });
      }
    }

    await returnToBookCleanly(book.value.id);
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    saving.value = false;
  }
}

async function confirmReset(): Promise<void> {
  if (!book.value) return;
  saving.value = true;
  try {
    book.value = await libraryStore.resetBookOverrides(book.value.id);
    hydrateForm(book.value);
    resetModalOpen.value = false;
    uiStore.pushToast(t('book.resetOverridesDone'), 'success');
  } finally {
    saving.value = false;
  }
}

async function handleReplaceBook(option: PhotoCandidateOption): Promise<void> {
  if (!book.value) return;
  replacing.value = true;
  try {
    const res = await apiRequest<{ ok: true; oldBookId: string; book: BookView }>(
      `/api/books/${encodeURIComponent(book.value.id)}/replace`,
      {
        method: 'POST',
        body: { targetIsbn13: option.isbn13 },
        timeoutMs: 45000
      }
    );
    replaceModalOpen.value = false;
    await libraryStore.syncNow();
    uiStore.pushToast(t('book.replaceSuccessToast'), 'success');
    await router.replace(`/book/${encodeURIComponent(res.book.id)}`);
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    replacing.value = false;
  }
}

onMounted(() => {
  void load();
});
</script>

<template>
  <section class="ds-stack">
    <div class="ds-page-head">
      <h1>{{ t('book.editViewTitle') }}</h1>
      <div v-if="book" class="ds-row">
        <button type="button" class="ds-btn ds-btn--sm" @click="replaceModalOpen = true">
          <Search :size="15" aria-hidden="true" />
          <span>{{ t('book.wrongBookBtn') }}</span>
        </button>
        <button
          v-if="book.hasUserOverrides"
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm"
          @click="resetModalOpen = true"
        >
          <RotateCcw :size="15" aria-hidden="true" />
          <span>{{ t('book.resetOverridesBtn') }}</span>
        </button>
      </div>
    </div>

    <div v-if="loading" class="ds-card ds-text-muted">{{ t('app.loading') }}</div>
    <div v-else-if="!book" class="ds-card ds-text-muted">{{ t('book.notFound') }}</div>

    <form v-else class="ds-card ds-stack" @submit.prevent="handleSave">
      <!-- Raccourci léger vers la modale dédiée « Changer la couverture » -->
      <div class="edit-cover-shortcut ds-panel">
        <div class="edit-cover-shortcut__thumb">
          <img v-if="book.coverUrl" :src="book.coverUrl" :alt="book.title" />
          <span v-else>{{ book.title.slice(0, 2).toUpperCase() }}</span>
        </div>
        <button type="button" class="ds-btn ds-btn--soft ds-btn--sm" @click="coverModalOpen = true">
          <Image :size="16" aria-hidden="true" />
          <span>{{ t('book.changeCoverBtn') }}</span>
        </button>
      </div>

      <BookCoreFields
        v-model:title="title"
        v-model:authors-text="authorsText"
        v-model:scriptwriters-text="scriptwritersText"
        v-model:illustrators-text="illustratorsText"
        v-model:colorists-text="coloristsText"
        v-model:series-name="seriesName"
        v-model:volume-number="volumeNumber"
        v-model:one-shot="oneShotForced"
        v-model:publisher="publisher"
        v-model:publish-year="publishYear"
        v-model:page-count="pageCount"
        :main-category="mainCategory"
        id-prefix="edit"
        @update:main-category="(v) => { if (v) mainCategory = v; }"
      >
        <template #after-oneshot>
          <IntegralFields v-model:is-integral="isIntegral" v-model:included-volumes="includedVolumes" />
        </template>
      </BookCoreFields>

      <GenresPicker
        v-model="genres"
        :available-genres="authStore.profile?.defaultGenres ?? []"
        allow-add-to-defaults
        @add-default-genre="(g) => authStore.updateDefaultGenres('add', g)"
      >
        <template #footer>
          <label v-if="!oneShotForced && (book.seriesId || seriesName)" class="ds-checkbox">
            <input v-model="propagateGenresToSeries" type="checkbox" />
            <span>{{ t('book.propagateGenresCheckbox') }}</span>
          </label>
        </template>
      </GenresPicker>

      <div v-if="book.ownershipStatus === 'owned'" class="ds-panel ds-stack">
        <div class="ds-row ds-row--between">
          <span class="ds-label">
            <FolderTree :size="15" aria-hidden="true" />
            {{ t('shelves.fieldLabel') }}
          </span>
          <router-link to="/profile?tab=shelves" class="ds-link">{{ t('shelves.manageLink') }}</router-link>
        </div>
        <p v-if="libraryStore.shelves.length === 0" class="ds-text-muted">{{ t('shelves.noShelvesYetHint') }}</p>
        <template v-else>
          <ShelfCascadeSelect
            v-model="shelfId"
            :shelves="libraryStore.shelves"
            :level-labels="libraryStore.shelfLevelLabels"
          />
          <label v-if="!oneShotForced && book.seriesId" class="ds-checkbox">
            <input v-model="propagateShelfToSeries" type="checkbox" />
            <span>{{ t('shelves.propagateToSeriesCheckbox') }}</span>
          </label>
          <p class="ds-text-muted">{{ t('shelves.privateNote') }}</p>
        </template>
      </div>

      <div v-if="authStore.isAdmin" class="ds-panel edit-admin-central-box">
        <label class="ds-checkbox">
          <input v-model="propagateToCentral" type="checkbox" />
          <span><strong>{{ t('book.propagateToCentralCheckbox') }}</strong></span>
        </label>
        <p class="ds-text-muted edit-admin-central-hint">{{ t('book.propagateToCentralHint') }}</p>
      </div>

      <div class="ds-row edit-actions-end">
        <button type="button" class="ds-btn" @click="book && returnToBookCleanly(book.id)">
          {{ t('app.cancel') }}
        </button>
        <button type="submit" class="ds-btn ds-btn--primary" :disabled="saving || !title.trim()">
          {{ saving ? t('app.loading') : t('app.save') }}
        </button>
      </div>
    </form>

    <CoverChangeModal
      v-if="book"
      :open="coverModalOpen"
      :book="book"
      @close="coverModalOpen = false"
      @saved="load"
    />

    <BaseModal :open="resetModalOpen" :title="t('book.resetOverridesConfirmTitle')" max-width="420px" @close="resetModalOpen = false">
      <p>{{ t('book.resetOverridesConfirmDesc') }}</p>
      <template #footer>
        <button type="button" class="ds-btn" @click="resetModalOpen = false">{{ t('app.cancel') }}</button>
        <button type="button" class="ds-btn ds-btn--danger" :disabled="saving" @click="confirmReset">
          {{ t('app.confirm') }}
        </button>
      </template>
    </BaseModal>

    <BookLookupModal
      :open="replaceModalOpen"
      mode="pick"
      :title="t('book.replaceModalTitle')"
      :description="t('book.replaceModalDesc')"
      :busy="replacing"
      @close="replaceModalOpen = false"
      @select-option="handleReplaceBook"
    />
  </section>
</template>

<style scoped>
.edit-cover-shortcut {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.edit-cover-shortcut__thumb {
  width: 44px;
  height: 64px;
  border-radius: var(--radius-sm);
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  font-size: 0.8rem;
  color: var(--text-muted);
  flex-shrink: 0;
}

.edit-cover-shortcut__thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.edit-actions-end {
  justify-content: flex-end;
}

.edit-admin-central-box {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.edit-admin-central-hint {
  margin: 0;
  font-size: 0.8rem;
}
</style>

<!-- src/client/views/CollectionView.vue -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { FolderTree, GitMerge, Tags } from '@lucide/vue';
import BookCard from '../components/books/BookCard.vue';
import SeriesCard from '../components/books/SeriesCard.vue';
import BatchActionBar from '../components/books/BatchActionBar.vue';
import BookBatchModals from '../components/books/BookBatchModals.vue';
import ListControlBar from '../components/base/ListControlBar.vue';
import PaginationBar from '../components/base/PaginationBar.vue';
import type { BatchGenresSubmitPayload } from '../components/modals/BatchGenreModal.vue';
import BatchShelfModal from '../components/modals/BatchShelfModal.vue';
import CollectionShelvesBrowser from '../components/shelves/CollectionShelvesBrowser.vue';
import SeriesMergeModal from '../components/modals/SeriesMergeModal.vue';
import MergeBooksModal from '../components/modals/MergeBooksModal.vue';
import { useBookBatchActions } from '../composables/useBookBatchActions';
import { useLibraryStore } from '../stores/library.store';
import { useAuthStore } from '../stores/auth.store';
import { useUiStore } from '../stores/ui.store';
import { getErrorMessage } from '../utils/error.util';
import { isExclusiveMainCategoryLabel } from '../../shared/bibliographic/category-classifier';
import {
  applyBookListFilters,
  applySeriesListFilters,
  createEmptyListFilters,
  extractFilterFacets
} from '../../shared/bibliographic/list-filter.util';
import { stripLeadingArticles } from '../../shared/bibliographic/text-normalize.util';
import type { BookView } from '../../shared/types/domain.types';
import { t } from '../../shared/locales';

const route = useRoute();
const router = useRouter();
const libraryStore = useLibraryStore();
const authStore = useAuthStore();
const uiStore = useUiStore();

const state = libraryStore.collectionState;
const selectedIds = computed(() => new Set(state.selectedBookIds));
const selectedSeriesIds = computed(() => new Set(state.selectedSeriesIds));
const seriesGenreModalOpen = ref(false);
const shelfModalOpen = ref(false);
const seriesShelfModalOpen = ref(false);
const shelfModalBusy = ref(false);
const mergeSeriesModalOpen = ref(false);
const mergeBooksModalOpen = ref(false);

const hasShelves = computed(() => libraryStore.shelves.length > 0);

watch(hasShelves, (present) => {
  if (!present && state.tab === 'shelves') {
    state.tab = 'books';
  }
});

const shelvesBrowserBooks = computed(() =>
  applyBookListFilters(libraryStore.ownedBooks, { ...state.filters, shelfId: '' }, libraryStore.shelves)
);

function openBookFromShelf(bookId: string, navIds: string[]): void {
  libraryStore.setNavigationList(navIds);
  void router.push(`/book/${encodeURIComponent(bookId)}`);
}

const sortOptions = computed(() => [
  { value: 'date', label: t('collection.sortDate') },
  { value: 'alpha', label: t('collection.sortAlpha') },
  { value: 'author', label: t('collection.sortAuthor') }
]);

const enabledFacets = computed(() =>
  state.tab === 'series'
    ? (['mainCategory', 'genre', 'author', 'publisher', 'series', 'seriesCompletion', 'shelfId'] as const)
    : ([
        'mainCategory',
        'genre',
        'author',
        'publisher',
        'series',
        'volumeNumber',
        'readingStatus',
        'loanState',
        'integralOnly',
        'shelfId'
      ] as const)
);

const facets = computed(() =>
  extractFilterFacets(libraryStore.ownedBooks, authStore.profile?.defaultGenres ?? [])
);

const booksBySeriesId = computed(() => {
  const map = new Map<string, BookView[]>();
  for (const b of libraryStore.ownedBooks) {
    if (!b.seriesId) continue;
    const list = map.get(b.seriesId) ?? [];
    list.push(b);
    map.set(b.seriesId, list);
  }
  return map;
});

const baseBooksList = computed(() =>
  state.tab === 'oneshots' ? libraryStore.oneshotOwnedBooks : libraryStore.ownedBooks
);

const filteredBooks = computed(() => {
  const filtered = applyBookListFilters(baseBooksList.value, state.filters, libraryStore.shelves);
  if (state.sortBy === 'alpha') {
    filtered.sort((a, b) =>
      stripLeadingArticles(a.title).localeCompare(stripLeadingArticles(b.title), 'fr', { sensitivity: 'base' })
    );
  } else if (state.sortBy === 'author') {
    filtered.sort((a, b) => (a.authors[0] ?? 'zzz').localeCompare(b.authors[0] ?? 'zzz', 'fr', { sensitivity: 'base' }));
  } else {
    filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  return filtered;
});

const filteredSeries = computed(() => {
  const ownedSeries = libraryStore.series.filter(
    (s) => s.ownedCount > 0 || (booksBySeriesId.value.get(s.id)?.length ?? 0) > 0
  );
  const list = applySeriesListFilters(ownedSeries, state.filters, booksBySeriesId.value, libraryStore.shelves);

  if (state.sortBy === 'alpha') {
    list.sort((a, b) =>
      stripLeadingArticles(a.canonicalName).localeCompare(stripLeadingArticles(b.canonicalName), 'fr', {
        sensitivity: 'base'
      })
    );
  } else if (state.sortBy === 'author') {
    list.sort((a, b) =>
      (a.primaryAuthors[0] ?? 'zzz').localeCompare(b.primaryAuthors[0] ?? 'zzz', 'fr', { sensitivity: 'base' })
    );
  } else {
    list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  return list;
});

const filteredSeriesBooksCount = computed(() =>
  filteredSeries.value.reduce((sum, s) => sum + (booksBySeriesId.value.get(s.id)?.length ?? s.ownedCount), 0)
);

const totalItems = computed(() =>
  state.tab === 'series' ? filteredSeries.value.length : filteredBooks.value.length
);

const totalPages = computed(() => Math.max(1, Math.ceil(totalItems.value / state.pageSize)));

watch(
  [() => state.tab, () => state.filters, () => state.sortBy],
  () => {
    state.page = 1;
  },
  { deep: true }
);

watch(
  () => state.pageSize,
  (nextSize, prevSize) => {
    if (!prevSize || nextSize === prevSize) return;
    const firstIndex = Math.max(0, (state.page - 1) * prevSize);
    state.page = Math.max(1, Math.floor(firstIndex / nextSize) + 1);
  }
);

watch(totalPages, (max) => {
  if (state.page > max) state.page = max;
});

// Permet de filtrer directement via query URL (ex: /collection?category=BD ou /collection?genre=Fantastique)
watch(
  () => route.query,
  (q) => {
    const categoryParam = typeof q.category === 'string' ? q.category.trim() : '';
    const genreParam = typeof q.genre === 'string' ? q.genre.trim() : '';
    const authorParam = typeof q.author === 'string' ? q.author.trim() : '';
    const publisherParam = typeof q.publisher === 'string' ? q.publisher.trim() : '';
    const shelfIdParam = typeof q.shelfId === 'string' ? q.shelfId.trim() : '';
    if (categoryParam || genreParam || authorParam || publisherParam || shelfIdParam) {
      const next = createEmptyListFilters();
      if (categoryParam) {
        next.mainCategory = categoryParam;
      }
      if (genreParam) {
        if (!categoryParam && isExclusiveMainCategoryLabel(genreParam)) {
          next.mainCategory = genreParam;
        } else {
          next.genre = genreParam;
        }
      }
      next.author = authorParam;
      next.publisher = publisherParam;
      next.shelfId = shelfIdParam;
      state.tab = 'books';
      state.filters = next;
      state.page = 1;
    }
  },
  { immediate: true }
);

const paginatedBooks = computed(() => {
  const start = (state.page - 1) * state.pageSize;
  return filteredBooks.value.slice(start, start + state.pageSize);
});

const paginatedSeries = computed(() => {
  const start = (state.page - 1) * state.pageSize;
  return filteredSeries.value.slice(start, start + state.pageSize);
});

const selectedBooks = computed(() =>
  filteredBooks.value.filter((b) => selectedIds.value.has(b.id))
);

// Sélection de séries persistante entre pages et filtres afin de pouvoir fusionner 2 séries éloignées
const selectedSeries = computed(() =>
  libraryStore.series.filter((s) => s.ownedCount > 0 && selectedSeriesIds.value.has(s.id))
);

function toggleSelect(bookId: string): void {
  const next = new Set(state.selectedBookIds);
  if (next.has(bookId)) next.delete(bookId);
  else next.add(bookId);
  state.selectedBookIds = Array.from(next);
}

function toggleSelectSeries(seriesId: string): void {
  const next = new Set(state.selectedSeriesIds);
  if (next.has(seriesId)) next.delete(seriesId);
  else next.add(seriesId);
  state.selectedSeriesIds = Array.from(next);
}

function clearSeriesSelection(): void {
  state.selectedSeriesIds = [];
}

function toggleSelectAllPage(): void {
  if (state.tab === 'series') {
    const pageSeriesIds = paginatedSeries.value.map((s) => s.id);
    const allSelected = pageSeriesIds.length > 0 && pageSeriesIds.every((id) => selectedSeriesIds.value.has(id));
    const next = new Set(state.selectedSeriesIds);
    if (allSelected) {
      for (const id of pageSeriesIds) next.delete(id);
    } else {
      for (const id of pageSeriesIds) next.add(id);
    }
    state.selectedSeriesIds = Array.from(next);
    return;
  }

  const pageIds = paginatedBooks.value.map((b) => b.id);
  const allSelected = pageIds.length > 0 && pageIds.every((id) => selectedIds.value.has(id));
  const next = new Set(state.selectedBookIds);
  if (allSelected) {
    for (const id of pageIds) next.delete(id);
  } else {
    for (const id of pageIds) next.add(id);
  }
  state.selectedBookIds = Array.from(next);
}

function clearSelection(): void {
  state.selectedBookIds = [];
}

const {
  deleteModalOpen,
  lendModalOpen,
  genreModalOpen,
  modalBusy,
  lendEligibleBooks,
  handleBatchAction,
  confirmDelete,
  confirmLend,
  confirmGenres: confirmBookGenres
} = useBookBatchActions({
  selectedBooks,
  clearSelection
});

async function confirmGenres(payload: BatchGenresSubmitPayload): Promise<void> {
  if (seriesGenreModalOpen.value) {
    const sids = selectedSeries.value.map((s) => s.id);
    if (sids.length === 0) return;
    modalBusy.value = true;
    try {
      const res = await libraryStore.applyBatchGenres({ seriesIds: sids, ...payload });
      seriesGenreModalOpen.value = false;
      clearSeriesSelection();
      uiStore.pushToast(t('batch.genresAppliedToast', { count: res.updatedCount }), 'success');
    } finally {
      modalBusy.value = false;
    }
    return;
  }

  await confirmBookGenres(payload);
}

async function confirmAssignShelf(shelfId: string | null): Promise<void> {
  if (shelfModalBusy.value) return;
  shelfModalBusy.value = true;
  try {
    if (seriesShelfModalOpen.value) {
      const sids = selectedSeries.value.map((s) => s.id);
      const res = await libraryStore.assignBatchShelf({ seriesIds: sids, shelfId });
      uiStore.pushToast(t('shelves.batchSuccessToast', { count: res.updatedCount }), 'success');
      seriesShelfModalOpen.value = false;
      clearSeriesSelection();
    } else {
      const bids = selectedBooks.value.map((b) => b.id);
      const res = await libraryStore.assignBatchShelf({ bookIds: bids, shelfId });
      uiStore.pushToast(t('shelves.batchSuccessToast', { count: res.updatedCount }), 'success');
      shelfModalOpen.value = false;
      clearSelection();
    }
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    shelfModalBusy.value = false;
  }
}

function openBook(bookId: string): void {
  libraryStore.setNavigationList(filteredBooks.value.map((b) => b.id));
  void router.push(`/book/${encodeURIComponent(bookId)}`);
}

onMounted(() => {
  if (libraryStore.shelves.length === 0) {
    void libraryStore.refreshShelves().catch(() => {});
  }
  if (state.scrollY > 0 && !route.query.category && !route.query.genre && !route.query.author && !route.query.shelfId) {
    window.scrollTo({ top: state.scrollY, behavior: 'auto' });
  }
});

onBeforeUnmount(() => {
  state.scrollY = window.scrollY;
});
</script>

<template>
  <section class="ds-stack">
    <div class="ds-page-head">
      <h1>{{ t('dashboard.myCollection') }}</h1>
      <span class="ds-badge ds-badge--accent">
        {{
          state.tab === 'series'
            ? t('collection.seriesAndBooksCount', {
                series: filteredSeries.length,
                books: filteredSeriesBooksCount
              })
            : t('collection.booksCount', { count: totalItems })
        }}
      </span>
    </div>

    <div class="ds-segmented" role="tablist">
      <button
        type="button"
        role="tab"
        class="ds-segmented__btn"
        :class="{ 'ds-segmented__btn--active': state.tab === 'books' }"
        @click="state.tab = 'books'"
      >
        {{ t('collection.modeBooks') }}
      </button>
      <button
        type="button"
        role="tab"
        class="ds-segmented__btn"
        :class="{ 'ds-segmented__btn--active': state.tab === 'series' }"
        @click="state.tab = 'series'"
      >
        {{ t('collection.modeSeries') }}
      </button>
      <button
        type="button"
        role="tab"
        class="ds-segmented__btn"
        :class="{ 'ds-segmented__btn--active': state.tab === 'oneshots' }"
        @click="state.tab = 'oneshots'"
      >
        {{ t('collection.modeOneshots') }}
      </button>
      <button
        v-if="hasShelves"
        type="button"
        role="tab"
        class="ds-segmented__btn"
        :class="{ 'ds-segmented__btn--active': state.tab === 'shelves' }"
        @click="state.tab = 'shelves'"
      >
        {{ t('collection.modeShelves') }}
      </button>
    </div>

    <ListControlBar
      :filters="state.filters"
      :facets="facets"
      :enabled-facets="enabledFacets"
      :sort-value="state.sortBy"
      :sort-options="sortOptions"
      :show-select-all="
        state.tab === 'shelves'
          ? false
          : state.tab === 'series'
            ? paginatedSeries.length > 0
            : paginatedBooks.length > 0
      "
      @update:filters="(next) => (state.filters = next)"
      @update:sort-value="(v) => (state.sortBy = v as 'date' | 'alpha' | 'author')"
      @select-all="toggleSelectAllPage"
    />

    <!-- Navigation par Étagères (4e onglet affiché dès qu'au moins une étagère est créée) -->
    <template v-if="state.tab === 'shelves' && hasShelves">
      <CollectionShelvesBrowser
        :books="shelvesBrowserBooks"
        :shelves="libraryStore.shelves"
        :level-labels="libraryStore.shelfLevelLabels"
        :selected-book-ids="selectedIds"
        :initial-shelf-id="state.filters.shelfId"
        @toggle-select="toggleSelect"
        @open-book="openBookFromShelf"
      />
    </template>

    <!-- Liste Séries -->
    <template v-else-if="state.tab === 'series'">
      <p v-if="paginatedSeries.length === 0" class="ds-card ds-text-muted">
        {{ t('collection.empty') }}
      </p>
      <div v-else class="ds-grid-2">
        <SeriesCard
          v-for="ser in paginatedSeries"
          :key="ser.id"
          :series="ser"
          selectable
          :selected="selectedSeriesIds.has(ser.id)"
          :selection-mode="selectedSeriesIds.size > 0"
          @toggle-select="toggleSelectSeries"
          @open="(id) => router.push(`/series/${encodeURIComponent(id)}`)"
        />
      </div>
    </template>

    <!-- Liste Livres / One-shots -->
    <template v-else>
      <p v-if="paginatedBooks.length === 0" class="ds-card ds-text-muted">
        {{ t('collection.empty') }}
      </p>
      <div v-else class="ds-grid-2">
        <BookCard
          v-for="book in paginatedBooks"
          :key="book.id"
          :book="book"
          selectable
          :selected="selectedIds.has(book.id)"
          :selection-mode="selectedIds.size > 0"
          @toggle-select="toggleSelect"
          @open="openBook"
        />
      </div>
    </template>

    <PaginationBar
      v-if="state.tab !== 'shelves'"
      :page="state.page"
      :total-pages="totalPages"
      :page-size="state.pageSize"
      :total-items="totalItems"
      @update:page="(p) => (state.page = p)"
      @update:page-size="(s) => (state.pageSize = s)"
    />

    <BatchActionBar
      v-if="state.tab === 'series'"
      :custom-count="selectedSeries.length"
      @clear="clearSeriesSelection"
    >
      <template #actions>
        <button
          type="button"
          class="ds-btn ds-btn--sm"
          @click="seriesShelfModalOpen = true"
        >
          <FolderTree :size="15" aria-hidden="true" />
          <span>{{ `${t('shelves.batchBtn')} (${selectedSeries.length})` }}</span>
        </button>
        <button
          type="button"
          class="ds-btn ds-btn--sm"
          :class="{ 'ds-btn--primary': selectedSeries.length < 2 }"
          @click="seriesGenreModalOpen = true"
        >
          <Tags :size="15" aria-hidden="true" />
          <span>{{ `${t('batch.addGenre')} (${selectedSeries.length})` }}</span>
        </button>
        <button
          v-if="selectedSeries.length >= 2"
          type="button"
          class="ds-btn ds-btn--primary ds-btn--sm"
          @click="mergeSeriesModalOpen = true"
        >
          <GitMerge :size="15" aria-hidden="true" />
          <span>{{ t('series.mergeSelectedBtn', { count: selectedSeries.length }) }}</span>
        </button>
      </template>
    </BatchActionBar>

    <BatchActionBar
      v-else
      :selected-books="selectedBooks"
      show-merge-books
      show-assign-shelf
      @action="handleBatchAction"
      @open-genres="genreModalOpen = true"
      @open-shelf="shelfModalOpen = true"
      @open-merge-books="mergeBooksModalOpen = true"
      @clear="clearSelection"
    />

    <BatchShelfModal
      :open="shelfModalOpen || seriesShelfModalOpen"
      :target-mode="seriesShelfModalOpen ? 'series' : 'books'"
      :target-count="seriesShelfModalOpen ? selectedSeries.length : selectedBooks.length"
      :submitting="shelfModalBusy"
      @close="shelfModalOpen = false; seriesShelfModalOpen = false"
      @submit="confirmAssignShelf"
    />

    <MergeBooksModal
      :open="mergeBooksModalOpen"
      :books="selectedBooks"
      @close="mergeBooksModalOpen = false"
      @merged="clearSelection"
    />

    <SeriesMergeModal
      :open="mergeSeriesModalOpen"
      :series-list="selectedSeries"
      @close="mergeSeriesModalOpen = false"
      @merged="clearSeriesSelection"
    />

    <BookBatchModals
      :selected-books="selectedBooks"
      :lend-eligible-count="lendEligibleBooks.length"
      :delete-open="deleteModalOpen"
      :lend-open="lendModalOpen"
      :genre-open="genreModalOpen || seriesGenreModalOpen"
      :genre-title-override="
        seriesGenreModalOpen
          ? t('series.genresModalSelectedSeriesTitle', { count: selectedSeries.length })
          : undefined
      "
      :busy="modalBusy"
      @close-delete="deleteModalOpen = false"
      @confirm-delete="confirmDelete"
      @close-lend="lendModalOpen = false"
      @confirm-lend="confirmLend"
      @close-genre="genreModalOpen = false; seriesGenreModalOpen = false"
      @confirm-genre="confirmGenres"
    />
  </section>
</template>

<style scoped>
.collection-merge-hint {
  font-size: 0.82rem;
  white-space: nowrap;
}
</style>

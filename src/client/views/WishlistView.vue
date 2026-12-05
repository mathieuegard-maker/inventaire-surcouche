<!-- src/client/views/WishlistView.vue -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import BookCard from '../components/books/BookCard.vue';
import BatchActionBar from '../components/books/BatchActionBar.vue';
import BookBatchModals from '../components/books/BookBatchModals.vue';
import ListControlBar from '../components/base/ListControlBar.vue';
import PaginationBar from '../components/base/PaginationBar.vue';
import { useBookBatchActions } from '../composables/useBookBatchActions';
import { useClientPagination } from '../composables/useClientPagination';
import { useLibraryStore } from '../stores/library.store';
import { useAuthStore } from '../stores/auth.store';
import { applyBookListFilters, extractFilterFacets } from '../../shared/bibliographic/list-filter.util';
import { normalizeTextKey, stripLeadingArticles } from '../../shared/bibliographic/text-normalize.util';
import type { BookView } from '../../shared/types/domain.types';
import { t } from '../../shared/locales';

const router = useRouter();
const libraryStore = useLibraryStore();
const authStore = useAuthStore();

const state = libraryStore.wishlistState;
const selectedIds = computed(() => new Set(state.selectedBookIds));

const sortOptions = computed(() => [
  { value: 'alpha', label: t('collection.sortAlpha') },
  { value: 'date', label: t('collection.sortDate') },
  { value: 'author', label: t('collection.sortAuthor') }
]);

const facets = computed(() =>
  extractFilterFacets(libraryStore.wishedBooks, authStore.profile?.defaultGenres ?? [])
);

const filteredWished = computed(() => {
  const list = applyBookListFilters(libraryStore.wishedBooks, state.filters);
  if (state.sortBy === 'date') {
    list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } else if (state.sortBy === 'author') {
    list.sort((a, b) => (a.authors[0] ?? 'zzz').localeCompare(b.authors[0] ?? 'zzz', 'fr', { sensitivity: 'base' }));
  } else {
    list.sort((a, b) =>
      stripLeadingArticles(a.title).localeCompare(stripLeadingArticles(b.title), 'fr', { sensitivity: 'base' })
    );
  }
  return list;
});

const { totalPages, paginatedItems: paginatedWished } = useClientPagination({
  items: filteredWished,
  getPage: () => state.page,
  setPage: (p) => {
    state.page = p;
  },
  getPageSize: () => state.pageSize,
  resetOn: [() => state.filters, () => state.sortBy]
});

// Regroupement Séries puis Livres indépendants sur la page courante
const seriesGroups = computed(() => {
  const map = new Map<string, { seriesName: string; books: BookView[] }>();
  for (const b of paginatedWished.value) {
    if (!b.seriesId && !b.seriesName) continue;
    const key = b.seriesId ?? normalizeTextKey(b.seriesName ?? '');
    const label = b.seriesName ?? '';
    let grp = map.get(key);
    if (!grp) {
      grp = { seriesName: label, books: [] };
      map.set(key, grp);
    }
    grp.books.push(b);
  }
  return Array.from(map.values())
    .map((g) => ({
      ...g,
      books: [...g.books].sort((a, b) => (a.sortOrder ?? a.volumeNumber ?? 999) - (b.sortOrder ?? b.volumeNumber ?? 999))
    }))
    .sort((a, b) => a.seriesName.localeCompare(b.seriesName, 'fr'));
});

const standaloneBooks = computed(() =>
  paginatedWished.value.filter((b) => !b.seriesId && !b.seriesName)
);

const selectedBooks = computed(() =>
  filteredWished.value.filter((b) => selectedIds.value.has(b.id))
);

function toggleSelect(bookId: string): void {
  const next = new Set(state.selectedBookIds);
  if (next.has(bookId)) next.delete(bookId);
  else next.add(bookId);
  state.selectedBookIds = Array.from(next);
}

function toggleSelectAllPage(): void {
  const pageIds = paginatedWished.value.map((b) => b.id);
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
  genreModalOpen,
  modalBusy,
  handleBatchAction,
  confirmDelete,
  confirmGenres
} = useBookBatchActions({
  selectedBooks,
  clearSelection,
  allowLend: false
});

function openBook(bookId: string): void {
  const orderedIds = [
    ...seriesGroups.value.flatMap((g) => g.books.map((b) => b.id)),
    ...standaloneBooks.value.map((b) => b.id)
  ];
  const fullIds = filteredWished.value.map((b) => b.id);
  libraryStore.setNavigationList(fullIds.length > orderedIds.length ? fullIds : orderedIds);
  void router.push(`/book/${encodeURIComponent(bookId)}`);
}

onMounted(() => {
  if (state.scrollY > 0) window.scrollTo({ top: state.scrollY, behavior: 'auto' });
});

onBeforeUnmount(() => {
  state.scrollY = window.scrollY;
});
</script>

<template>
  <section class="ds-stack">
    <div class="ds-page-head">
      <h1>{{ t('wishlist.title') }}</h1>
      <span class="ds-badge ds-badge--accent">{{ t('collection.booksCount', { count: filteredWished.length }) }}</span>
    </div>

    <ListControlBar
      :filters="state.filters"
      :facets="facets"
      :enabled-facets="['mainCategory', 'genre', 'author', 'publisher', 'series', 'volumeNumber', 'integralOnly']"
      :placeholder="t('wishlist.searchPlaceholder')"
      :sort-value="state.sortBy"
      :sort-options="sortOptions"
      :show-select-all="paginatedWished.length > 0"
      @update:filters="(next) => (state.filters = next)"
      @update:sort-value="(v) => (state.sortBy = v as 'date' | 'alpha' | 'author')"
      @select-all="toggleSelectAllPage"
    />

    <p v-if="filteredWished.length === 0" class="ds-card ds-text-muted">
      {{ t('wishlist.empty') }}
    </p>

    <template v-else>
      <div v-if="seriesGroups.length > 0" class="ds-stack">
        <h2>{{ t('wishlist.seriesSection') }}</h2>
        <div v-for="grp in seriesGroups" :key="grp.seriesName" class="ds-card ds-stack">
          <h3>{{ grp.seriesName }}</h3>
          <div class="ds-grid-2">
            <BookCard
              v-for="book in grp.books"
              :key="book.id"
              :book="book"
              selectable
              show-wished-by
              :selected="selectedIds.has(book.id)"
              :selection-mode="selectedIds.size > 0"
              @toggle-select="toggleSelect"
              @open="openBook"
            />
          </div>
        </div>
      </div>

      <div v-if="standaloneBooks.length > 0" class="ds-stack">
        <h2>{{ t('wishlist.standaloneSection') }}</h2>
        <div class="ds-grid-2">
          <BookCard
            v-for="book in standaloneBooks"
            :key="book.id"
            :book="book"
            selectable
            show-wished-by
            :selected="selectedIds.has(book.id)"
            :selection-mode="selectedIds.size > 0"
            @toggle-select="toggleSelect"
            @open="openBook"
          />
        </div>
      </div>
    </template>

    <PaginationBar
      :page="state.page"
      :total-pages="totalPages"
      :page-size="state.pageSize"
      :total-items="filteredWished.length"
      @update:page="(p) => (state.page = p)"
      @update:page-size="(s) => (state.pageSize = s)"
    />

    <BatchActionBar
      :selected-books="selectedBooks"
      @action="handleBatchAction"
      @open-genres="genreModalOpen = true"
      @clear="clearSelection"
    />

    <BookBatchModals
      :selected-books="selectedBooks"
      :delete-open="deleteModalOpen"
      :genre-open="genreModalOpen"
      :busy="modalBusy"
      :show-lend="false"
      @close-delete="deleteModalOpen = false"
      @confirm-delete="confirmDelete"
      @close-genre="genreModalOpen = false"
      @confirm-genre="confirmGenres"
    />
  </section>
</template>

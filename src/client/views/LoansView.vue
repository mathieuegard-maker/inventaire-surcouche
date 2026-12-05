<!-- src/client/views/LoansView.vue -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ChevronDown, ChevronRight } from '@lucide/vue';
import BookCard from '../components/books/BookCard.vue';
import BatchActionBar from '../components/books/BatchActionBar.vue';
import BookBatchModals from '../components/books/BookBatchModals.vue';
import ListControlBar from '../components/base/ListControlBar.vue';
import PaginationBar from '../components/base/PaginationBar.vue';
import { useBookBatchActions } from '../composables/useBookBatchActions';
import { useClientPagination } from '../composables/useClientPagination';
import { useLibraryStore } from '../stores/library.store';
import { useAuthStore } from '../stores/auth.store';
import { useUiStore } from '../stores/ui.store';
import { applyBookListFilters, extractFilterFacets } from '../../shared/bibliographic/list-filter.util';
import { normalizeTextKey } from '../../shared/bibliographic/text-normalize.util';
import type { BookView } from '../../shared/types/domain.types';
import { formatDateFr } from '../utils/date-format.util';
import { t } from '../../shared/locales';

const router = useRouter();
const libraryStore = useLibraryStore();
const authStore = useAuthStore();
const uiStore = useUiStore();

const state = libraryStore.loansState;
const collapsedBorrowers = ref<Set<string>>(new Set());
const selectedIds = computed(() => new Set(state.selectedBookIds));

const facets = computed(() =>
  extractFilterFacets(libraryStore.lentBooks, authStore.profile?.defaultGenres ?? [])
);

const filteredLentBooks = computed(() => {
  const qNorm = normalizeTextKey(state.filters.query);
  // Permet aussi la recherche par nom d'emprunteur dans la recherche libre
  const baseByBorrowerOrFields = libraryStore.lentBooks.filter((b) => {
    if (!qNorm) return true;
    const borrowerNorm = normalizeTextKey(b.activeLoan?.borrowerName ?? '');
    if (borrowerNorm.includes(qNorm)) return true;
    return applyBookListFilters([b], state.filters).length > 0;
  });
  const list = applyBookListFilters(baseByBorrowerOrFields, { ...state.filters, query: '' });

  return [...list].sort((a, b) =>
    (b.activeLoan?.loanedAt ?? '').localeCompare(a.activeLoan?.loanedAt ?? '')
  );
});

const { totalPages, paginatedItems: paginatedLentBooks } = useClientPagination({
  items: filteredLentBooks,
  getPage: () => state.page,
  setPage: (p) => {
    state.page = p;
  },
  getPageSize: () => state.pageSize,
  resetOn: [() => state.filters, () => state.mode]
});

const borrowerGroups = computed(() => {
  const map = new Map<string, BookView[]>();
  for (const book of paginatedLentBooks.value) {
    const borrower = book.activeLoan?.borrowerName ?? '';
    if (!borrower) continue;
    const list = map.get(borrower) ?? [];
    list.push(book);
    map.set(borrower, list);
  }
  return Array.from(map.entries())
    .map(([borrower, books]) => ({ borrower, books }))
    .sort((a, b) => a.borrower.localeCompare(b.borrower, 'fr'));
});

const selectedBooks = computed(() =>
  filteredLentBooks.value.filter((b) => selectedIds.value.has(b.id))
);

function toggleBorrower(name: string): void {
  const next = new Set(collapsedBorrowers.value);
  if (next.has(name)) next.delete(name);
  else next.add(name);
  collapsedBorrowers.value = next;
}

function toggleSelect(bookId: string): void {
  const next = new Set(state.selectedBookIds);
  if (next.has(bookId)) next.delete(bookId);
  else next.add(bookId);
  state.selectedBookIds = Array.from(next);
}

function toggleSelectAllPage(): void {
  const pageIds = paginatedLentBooks.value.map((b) => b.id);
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

function formatDate(iso?: string): string {
  if (!iso) return '';
  return formatDateFr(iso);
}

async function handleReturnSingle(bookId: string): Promise<void> {
  const res = await libraryStore.returnBooks([bookId]);
  uiStore.pushToast(res.offlineQueued ? t('batch.offlineQueuedToast') : t('loans.returnedToast'), 'success');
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
  const orderedIds =
    state.mode === 'borrower'
      ? borrowerGroups.value.flatMap((g) => g.books.map((b) => b.id))
      : filteredLentBooks.value.map((b) => b.id);
  const fullIds = filteredLentBooks.value.map((b) => b.id);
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
      <h1>{{ t('loans.title') }}</h1>
      <span class="ds-badge ds-badge--accent">{{ t('collection.booksCount', { count: filteredLentBooks.length }) }}</span>
    </div>

    <div class="ds-segmented" role="tablist">
      <button
        type="button"
        role="tab"
        class="ds-segmented__btn"
        :class="{ 'ds-segmented__btn--active': state.mode === 'borrower' }"
        @click="state.mode = 'borrower'"
      >
        {{ t('loans.modeBorrower') }}
      </button>
      <button
        type="button"
        role="tab"
        class="ds-segmented__btn"
        :class="{ 'ds-segmented__btn--active': state.mode === 'chrono' }"
        @click="state.mode = 'chrono'"
      >
        {{ t('loans.modeChrono') }}
      </button>
    </div>

    <ListControlBar
      :filters="state.filters"
      :facets="facets"
      :enabled-facets="['mainCategory', 'genre', 'author', 'publisher', 'series', 'volumeNumber']"
      :placeholder="t('loans.searchPlaceholder')"
      :show-select-all="paginatedLentBooks.length > 0"
      @update:filters="(next) => (state.filters = next)"
      @select-all="toggleSelectAllPage"
    />

    <p v-if="filteredLentBooks.length === 0" class="ds-card ds-text-muted">
      {{ t('loans.empty') }}
    </p>

    <!-- Mode Par Emprunteur -->
    <div v-else-if="state.mode === 'borrower'" class="ds-stack">
      <div v-for="grp in borrowerGroups" :key="grp.borrower" class="ds-card ds-stack">
        <button
          type="button"
          class="loan-accordion-header"
          :aria-expanded="!collapsedBorrowers.has(grp.borrower)"
          @click="toggleBorrower(grp.borrower)"
        >
          <span class="loan-accordion-header__left">
            <ChevronRight v-if="collapsedBorrowers.has(grp.borrower)" :size="18" aria-hidden="true" />
            <ChevronDown v-else :size="18" aria-hidden="true" />
            <span class="loan-accordion-header__title">{{ grp.borrower }}</span>
          </span>
          <span class="ds-badge">
            {{ t('loans.borrowerBooksCount', { count: grp.books.length }) }}
          </span>
        </button>

        <div v-if="!collapsedBorrowers.has(grp.borrower)" class="ds-grid-2">
          <BookCard
            v-for="book in grp.books"
            :key="book.id"
            :book="book"
            selectable
            :selected="selectedIds.has(book.id)"
            :selection-mode="selectedIds.size > 0"
            @toggle-select="toggleSelect"
            @open="openBook"
          >
            <template #actions>
              <span v-if="book.activeLoan" class="ds-text-muted">
                {{ t('loans.lentSince', { date: formatDate(book.activeLoan.loanedAt) }) }}
              </span>
              <button type="button" class="ds-btn ds-btn--sm" @click="handleReturnSingle(book.id)">
                {{ t('loans.returnBook') }}
              </button>
            </template>
          </BookCard>
        </div>
      </div>
    </div>

    <!-- Mode Chronologique -->
    <div v-else class="ds-grid-2">
      <BookCard
        v-for="book in paginatedLentBooks"
        :key="book.id"
        :book="book"
        selectable
        :selected="selectedIds.has(book.id)"
        :selection-mode="selectedIds.size > 0"
        @toggle-select="toggleSelect"
        @open="openBook"
      >
        <template #actions>
          <span v-if="book.activeLoan" class="ds-text-muted">
            {{ t('loans.lentSince', { date: formatDate(book.activeLoan.loanedAt) }) }}
          </span>
          <button type="button" class="ds-btn ds-btn--sm" @click="handleReturnSingle(book.id)">
            {{ t('loans.returnBook') }}
          </button>
        </template>
      </BookCard>
    </div>

    <PaginationBar
      :page="state.page"
      :total-pages="totalPages"
      :page-size="state.pageSize"
      :total-items="filteredLentBooks.length"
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

<style scoped>
.loan-accordion-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  width: 100%;
  border: none;
  background: transparent;
  padding: 0;
  cursor: pointer;
  color: var(--text-primary);
  text-align: left;
}

.loan-accordion-header__left {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}

.loan-accordion-header__title {
  font-size: 1.02rem;
  font-weight: 700;
}
</style>

<!-- src/client/components/books/BookBatchModals.vue -->
<!-- Socle DRY regroupant les 3 modales d'actions en lot (Confirmation suppression, Prêt, Genres) -->
<script setup lang="ts">
import ConfirmDeleteModal from '../modals/ConfirmDeleteModal.vue';
import LendModal from '../modals/LendModal.vue';
import BatchGenreModal, { type BatchGenresSubmitPayload } from '../modals/BatchGenreModal.vue';
import { useAuthStore } from '../../stores/auth.store';
import { useLibraryStore } from '../../stores/library.store';
import type { BookView } from '../../../shared/types/domain.types';

withDefaults(
  defineProps<{
    selectedBooks: BookView[];
    lendEligibleCount?: number;
    deleteOpen: boolean;
    lendOpen?: boolean;
    genreOpen: boolean;
    genreTitleOverride?: string;
    busy: boolean;
    showLend?: boolean;
  }>(),
  {
    lendEligibleCount: 0,
    lendOpen: false,
    genreTitleOverride: undefined,
    showLend: true
  }
);

const emit = defineEmits<{
  (e: 'close-delete'): void;
  (e: 'confirm-delete', payload: { bookIds: string[]; lentDecisions: Record<string, 'keep' | 'return_and_delete'> }): void;
  (e: 'close-lend'): void;
  (e: 'confirm-lend', payload: { borrowerName: string; notes?: string }): void;
  (e: 'close-genre'): void;
  (e: 'confirm-genre', payload: BatchGenresSubmitPayload): void;
}>();

const authStore = useAuthStore();
const libraryStore = useLibraryStore();
</script>

<template>
  <ConfirmDeleteModal
    :open="deleteOpen"
    :books="selectedBooks"
    :busy="busy"
    @close="emit('close-delete')"
    @confirm="(p) => emit('confirm-delete', p)"
  />

  <LendModal
    v-if="showLend"
    :open="lendOpen"
    :book-count="lendEligibleCount"
    :contacts="libraryStore.contacts"
    :busy="busy"
    @close="emit('close-lend')"
    @confirm="(p) => emit('confirm-lend', p)"
  />

  <BatchGenreModal
    :open="genreOpen"
    :book-count="selectedBooks.length"
    :title-override="genreTitleOverride"
    :default-genres="authStore.profile?.defaultGenres ?? []"
    :busy="busy"
    @close="emit('close-genre')"
    @confirm="(p) => emit('confirm-genre', p)"
    @add-default-genre="(g) => authStore.updateDefaultGenres('add', g)"
  />
</template>

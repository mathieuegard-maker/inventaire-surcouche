// src/client/composables/useBookBatchActions.ts
// Composable DRY d'orchestration des actions groupées (Possédé, Wishlist, Prêter, Retour, Supprimer, Genres)
// partagé entre CollectionView, WishlistView, LoansView, SeriesDetailView et AuthorDetailView.

import { computed, ref, type ComputedRef } from 'vue';
import {
  filterEligibleBooksForBatchAction,
  type BatchActionType
} from '../../shared/bibliographic/batch-actions.util';
import type { BookView } from '../../shared/types/domain.types';
import { t } from '../../shared/locales';
import { useLibraryStore } from '../stores/library.store';
import { useUiStore } from '../stores/ui.store';
import { getErrorMessage } from '../utils/error.util';
import type { BatchGenresSubmitPayload } from '../components/modals/BatchGenreModal.vue';

export interface BookBatchActionsOptions {
  selectedBooks: ComputedRef<BookView[]>;
  clearSelection: () => void;
  onAfterMutation?: () => Promise<void> | void;
  allowLend?: boolean;
}

export function useBookBatchActions(options: BookBatchActionsOptions) {
  const libraryStore = useLibraryStore();
  const uiStore = useUiStore();

  const deleteModalOpen = ref(false);
  const lendModalOpen = ref(false);
  const genreModalOpen = ref(false);
  const modalBusy = ref(false);

  const lendEligibleBooks = computed(() =>
    filterEligibleBooksForBatchAction(options.selectedBooks.value, 'LEND')
  );

  async function handleBatchAction(action: BatchActionType): Promise<void> {
    const eligible = filterEligibleBooksForBatchAction(options.selectedBooks.value, action);
    if (eligible.length === 0) return;

    if (action === 'DELETE') {
      deleteModalOpen.value = true;
      return;
    }
    if (action === 'LEND') {
      if (options.allowLend !== false) {
        lendModalOpen.value = true;
      }
      return;
    }
    if (action === 'RETURN') {
      try {
        const res = await libraryStore.returnBooks(eligible.map((b) => b.id));
        uiStore.pushToast(res.offlineQueued ? t('batch.offlineQueuedToast') : t('loans.returnedToast'), 'success');
        options.clearSelection();
        await options.onAfterMutation?.();
      } catch (err) {
        uiStore.pushToast(getErrorMessage(err), 'danger');
      }
      return;
    }

    try {
      const targetStatus = action === 'ADD_OWNED' ? 'owned' : 'wish';
      const res = await libraryStore.applyBatchStatus({
        bookIds: eligible.map((b) => b.id),
        status: targetStatus
      });
      uiStore.pushToast(res.offlineQueued ? t('batch.offlineQueuedToast') : t('batch.statusUpdatedToast'), 'success');
      options.clearSelection();
      await options.onAfterMutation?.();
    } catch (err) {
      uiStore.pushToast(getErrorMessage(err), 'danger');
    }
  }

  async function confirmDelete(payload: {
    bookIds: string[];
    lentDecisions: Record<string, 'keep' | 'return_and_delete'>;
  }): Promise<void> {
    modalBusy.value = true;
    try {
      const res = await libraryStore.applyBatchStatus({
        bookIds: payload.bookIds,
        status: 'none',
        lentDecisions: payload.lentDecisions
      });
      deleteModalOpen.value = false;
      options.clearSelection();
      uiStore.pushToast(res.offlineQueued ? t('batch.offlineQueuedToast') : t('batch.statusUpdatedToast'), 'success');
      await options.onAfterMutation?.();
    } catch (err) {
      uiStore.pushToast(getErrorMessage(err), 'danger');
    } finally {
      modalBusy.value = false;
    }
  }

  async function confirmLend(payload: { borrowerName: string; notes?: string }): Promise<void> {
    const eligible = lendEligibleBooks.value;
    if (eligible.length === 0) return;
    modalBusy.value = true;
    try {
      const res = await libraryStore.lendBooks({
        bookIds: eligible.map((b) => b.id),
        borrowerName: payload.borrowerName,
        notes: payload.notes
      });
      lendModalOpen.value = false;
      options.clearSelection();
      uiStore.pushToast(
        res.offlineQueued ? t('batch.offlineQueuedToast') : t('loans.lentToast', { name: payload.borrowerName }),
        'success'
      );
      await options.onAfterMutation?.();
    } catch (err) {
      uiStore.pushToast(getErrorMessage(err), 'danger');
    } finally {
      modalBusy.value = false;
    }
  }

  async function confirmGenres(payload: BatchGenresSubmitPayload): Promise<void> {
    const ids = options.selectedBooks.value.map((b) => b.id);
    if (ids.length === 0) return;
    modalBusy.value = true;
    try {
      const res = await libraryStore.applyBatchGenres({ bookIds: ids, ...payload });
      genreModalOpen.value = false;
      options.clearSelection();
      uiStore.pushToast(t('batch.genresAppliedToast', { count: res.updatedCount }), 'success');
      await options.onAfterMutation?.();
    } catch (err) {
      uiStore.pushToast(getErrorMessage(err), 'danger');
    } finally {
      modalBusy.value = false;
    }
  }

  return {
    deleteModalOpen,
    lendModalOpen,
    genreModalOpen,
    modalBusy,
    lendEligibleBooks,
    handleBatchAction,
    confirmDelete,
    confirmLend,
    confirmGenres
  };
}

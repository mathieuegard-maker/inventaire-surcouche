// src/client/composables/useClientPagination.ts
// Composable DRY de pagination client (recalcul totalPages, clamp automatique, maintien de position au changement de pageSize et reset sur filtres).

import { computed, watch, type ComputedRef, type WatchSource } from 'vue';

export interface ClientPaginationOptions<T> {
  items: ComputedRef<readonly T[]> | (() => readonly T[]);
  getPage: () => number;
  setPage: (next: number) => void;
  getPageSize: () => number;
  resetOn?: WatchSource<unknown> | WatchSource<unknown>[];
}

export function useClientPagination<T>(options: ClientPaginationOptions<T>) {
  const list = computed(() =>
    typeof options.items === 'function' ? options.items() : options.items.value
  );

  const totalPages = computed(() =>
    Math.max(1, Math.ceil(list.value.length / Math.max(1, options.getPageSize())))
  );

  if (options.resetOn) {
    watch(
      options.resetOn,
      () => {
        if (options.getPage() !== 1) options.setPage(1);
      },
      { deep: true }
    );
  }

  watch(options.getPageSize, (nextSize, prevSize) => {
    if (!prevSize || nextSize === prevSize) return;
    const firstIndex = Math.max(0, (options.getPage() - 1) * prevSize);
    options.setPage(Math.max(1, Math.floor(firstIndex / Math.max(1, nextSize)) + 1));
  });

  watch(totalPages, (max) => {
    if (options.getPage() > max) {
      options.setPage(max);
    }
  });

  const paginatedItems = computed<T[]>(() => {
    const pageSize = Math.max(1, options.getPageSize());
    const start = (Math.max(1, options.getPage()) - 1) * pageSize;
    return list.value.slice(start, start + pageSize) as T[];
  });

  return {
    totalPages,
    paginatedItems
  };
}

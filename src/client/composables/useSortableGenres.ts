// src/client/composables/useSortableGenres.ts
// Composable DRY de réordonnancement tactile SortableJS partagé entre ProfileView et AdminView.

import { nextTick, onBeforeUnmount, watch, type Ref } from 'vue';
import Sortable from 'sortablejs';

export interface SortableGenresOptions {
  listRef: Ref<HTMLElement | null>;
  isActive: () => boolean;
  getItems: () => readonly string[];
  onReorder: (nextOrder: string[]) => void | Promise<void>;
  delayMs?: number;
  ghostClass?: string;
  chosenClass?: string;
  fallbackClass?: string;
}

export function useSortableGenres(options: SortableGenresOptions) {
  let instance: Sortable | null = null;

  function destroy(): void {
    if (instance) {
      instance.destroy();
      instance = null;
    }
  }

  function init(): void {
    destroy();
    if (!options.isActive() || !options.listRef.value) return;

    instance = Sortable.create(options.listRef.value, {
      animation: 180,
      delay: options.delayMs ?? 200,
      delayOnTouchOnly: true,
      touchStartThreshold: 6,
      forceFallback: true,
      fallbackOnBody: true,
      fallbackTolerance: 4,
      swapThreshold: 0.65,
      ...(options.ghostClass ? { ghostClass: options.ghostClass } : {}),
      ...(options.chosenClass ? { chosenClass: options.chosenClass } : {}),
      ...(options.fallbackClass ? { fallbackClass: options.fallbackClass } : {}),
      filter: '.ds-chip__remove',
      preventOnFilter: false,
      onEnd: (evt) => {
        const oldIdx = evt.oldIndex;
        const newIdx = evt.newIndex;
        if (oldIdx === undefined || newIdx === undefined || oldIdx === newIdx) return;
        const current = [...options.getItems()];
        if (oldIdx < 0 || oldIdx >= current.length || newIdx < 0 || newIdx >= current.length) return;
        const [moved] = current.splice(oldIdx, 1);
        current.splice(newIdx, 0, moved);
        void options.onReorder(current);
      }
    });
  }

  watch(
    [() => options.isActive(), options.listRef],
    async ([active]) => {
      if (active) {
        await nextTick();
        init();
      } else {
        destroy();
      }
    },
    { immediate: true }
  );

  onBeforeUnmount(() => {
    destroy();
  });

  return {
    reinit: async () => {
      await nextTick();
      init();
    },
    destroy
  };
}

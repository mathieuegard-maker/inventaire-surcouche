// src/client/composables/useClientPagination.test.ts
import { nextTick, ref } from 'vue';
import { describe, expect, it } from 'vitest';
import { useClientPagination } from './useClientPagination';

describe('useClientPagination', () => {
  it('découpe la page courante, conserve le premier élément visible au changement de pageSize et recale si la liste rétrécit', async () => {
    const items = ref(Array.from({ length: 55 }, (_, i) => i + 1));
    const page = ref(3);
    const pageSize = ref(20);
    const filter = ref('');

    const { totalPages, paginatedItems } = useClientPagination({
      items: () => items.value,
      getPage: () => page.value,
      setPage: (p) => {
        page.value = p;
      },
      getPageSize: () => pageSize.value,
      resetOn: filter
    });

    expect(totalPages.value).toBe(3);
    expect(paginatedItems.value).toEqual(Array.from({ length: 15 }, (_, i) => i + 41));

    // Passage de 20 -> 50 par page : l'élément #41 (index 40) reste sur la page 1
    pageSize.value = 50;
    await nextTick();
    expect(page.value).toBe(1);
    expect(totalPages.value).toBe(2);

    // Retour à page 2 puis rétrécissement de la liste -> clamp sur page 1
    page.value = 2;
    items.value = [1, 2, 3];
    await nextTick();
    expect(page.value).toBe(1);
    expect(paginatedItems.value).toEqual([1, 2, 3]);

    // Changement de filtre -> reset page 1
    items.value = Array.from({ length: 100 }, (_, i) => i + 1);
    page.value = 2;
    filter.value = 'asterix';
    await nextTick();
    expect(page.value).toBe(1);
  });
});

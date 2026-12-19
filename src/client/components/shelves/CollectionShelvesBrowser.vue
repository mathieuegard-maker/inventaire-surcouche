<!-- src/client/components/shelves/CollectionShelvesBrowser.vue -->
<!-- Navigation hiérarchique par étagères dans Collection (Pièce → Bibliothèque → Étagère + Sans étagère). -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ChevronRight, FolderTree, Inbox } from '@lucide/vue';
import BookCard from '../books/BookCard.vue';
import {
  buildShelfMap,
  buildShelfTree,
  getShelfAncestorIds,
  getShelfSubtreeIds,
  NO_SHELF_FILTER_VALUE,
  type ShelfTreeNode
} from '../../../shared/bibliographic/shelf-tree.util';
import type { BookView, ShelfItem, ShelfLevelLabels } from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

const props = defineProps<{
  books: readonly BookView[];
  shelves: readonly ShelfItem[];
  levelLabels: ShelfLevelLabels;
  selectedBookIds: ReadonlySet<string>;
  initialShelfId?: string;
}>();

const emit = defineEmits<{
  (e: 'toggle-select', bookId: string): void;
  (e: 'open-book', bookId: string, navIds: string[]): void;
}>();

const activeShelfId = ref<string | null>(props.initialShelfId?.trim() || null);
const includeDescendants = ref(false);

watch(
  () => props.initialShelfId,
  (next) => {
    if (next !== undefined) {
      activeShelfId.value = next.trim() || null;
    }
  }
);

const shelfMap = computed(() => buildShelfMap(props.shelves));

const directCounts = computed(() => {
  const counts = new Map<string, number>();
  for (const b of props.books) {
    if (!b.shelfId) continue;
    counts.set(b.shelfId, (counts.get(b.shelfId) ?? 0) + 1);
  }
  return counts;
});

const tree = computed(() => buildShelfTree(props.shelves, directCounts.value));

const nodeById = computed(() => {
  const map = new Map<string, ShelfTreeNode>();
  const walk = (list: readonly ShelfTreeNode[]) => {
    for (const n of list) {
      map.set(n.id, n);
      if (n.children.length > 0) walk(n.children);
    }
  };
  walk(tree.value);
  return map;
});

// Si l'étagère active n'existe plus (et ce n'est pas __none__), on revient à la racine
watch(
  [activeShelfId, nodeById],
  ([id, map]) => {
    if (id && id !== NO_SHELF_FILTER_VALUE && !map.has(id)) {
      activeShelfId.value = null;
    }
  }
);

const unassignedBooks = computed(() => props.books.filter((b) => !b.shelfId));

const activeNode = computed(() => {
  if (!activeShelfId.value || activeShelfId.value === NO_SHELF_FILTER_VALUE) return null;
  return nodeById.value.get(activeShelfId.value) ?? null;
});

const breadcrumbNodes = computed(() => {
  if (!activeNode.value) return [];
  const ids = getShelfAncestorIds(activeNode.value.id, shelfMap.value);
  return ids.map((id) => nodeById.value.get(id)).filter((n): n is ShelfTreeNode => Boolean(n));
});

const childNodes = computed(() => {
  if (!activeShelfId.value) return tree.value;
  return activeNode.value?.children ?? [];
});

const displayedBooks = computed(() => {
  if (!activeShelfId.value) return [];
  if (activeShelfId.value === NO_SHELF_FILTER_VALUE) {
    return unassignedBooks.value;
  }
  const hasChildren = (activeNode.value?.children.length ?? 0) > 0;
  if (!hasChildren || includeDescendants.value) {
    const scope = getShelfSubtreeIds(activeShelfId.value, props.shelves);
    return props.books.filter((b) => Boolean(b.shelfId && scope.has(b.shelfId)));
  }
  return props.books.filter((b) => b.shelfId === activeShelfId.value);
});

function selectShelf(id: string | null): void {
  activeShelfId.value = id;
  includeDescendants.value = false;
}

function levelName(level: number): string {
  return props.levelLabels[level - 1] ?? t('shelves.levelIndexLabel', { n: level });
}

function handleOpenBook(bookId: string): void {
  emit(
    'open-book',
    bookId,
    displayedBooks.value.map((b) => b.id)
  );
}
</script>

<template>
  <div class="ds-stack shelves-browser">
    <!-- Fil d'Ariane -->
    <nav v-if="activeShelfId" class="shelves-breadcrumb" aria-label="Navigation étagères">
      <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" @click="selectShelf(null)">
        {{ t('shelves.allRootBtn') }}
      </button>

      <template v-if="activeShelfId === NO_SHELF_FILTER_VALUE">
        <ChevronRight :size="14" aria-hidden="true" />
        <span class="shelves-breadcrumb__current">{{ t('shelves.unassignedFilterOption') }}</span>
      </template>

      <template v-else>
        <template v-for="(crumb, idx) in breadcrumbNodes" :key="crumb.id">
          <ChevronRight :size="14" aria-hidden="true" />
          <button
            v-if="idx < breadcrumbNodes.length - 1"
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm"
            @click="selectShelf(crumb.id)"
          >
            {{ crumb.name }}
          </button>
          <span v-else class="shelves-breadcrumb__current">{{ crumb.name }}</span>
        </template>
      </template>
    </nav>

    <!-- Cartes de navigation (racine ou sous-emplacements) -->
    <div v-if="childNodes.length > 0 || !activeShelfId" class="ds-grid-2">
      <button
        v-for="node in childNodes"
        :key="node.id"
        type="button"
        class="ds-card shelf-browser-card"
        @click="selectShelf(node.id)"
      >
        <div class="shelf-browser-card__head">
          <FolderTree :size="18" class="shelf-browser-card__icon" aria-hidden="true" />
          <strong class="shelf-browser-card__title">{{ node.name }}</strong>
          <span class="ds-badge">{{ levelName(node.level) }}</span>
        </div>
        <div class="shelf-browser-card__meta ds-text-muted">
          <span>
            {{
              node.children.length > 0
                ? t('shelves.totalCount', { total: node.totalCount })
                : t('shelves.directCount', { count: node.directCount })
            }}
          </span>
          <span v-if="node.children.length > 0">
            · {{ t('shelves.subLocationsCount', { count: node.children.length }) }}
          </span>
        </div>
      </button>

      <button
        v-if="!activeShelfId && unassignedBooks.length > 0"
        type="button"
        class="ds-card shelf-browser-card shelf-browser-card--unassigned"
        @click="selectShelf(NO_SHELF_FILTER_VALUE)"
      >
        <div class="shelf-browser-card__head">
          <Inbox :size="18" class="shelf-browser-card__icon" aria-hidden="true" />
          <strong class="shelf-browser-card__title">{{ t('shelves.unassignedFilterOption') }}</strong>
        </div>
        <div class="shelf-browser-card__meta ds-text-muted">
          <span>{{ t('shelves.directCount', { count: unassignedBooks.length }) }}</span>
        </div>
      </button>
    </div>

    <!-- Livres du niveau actif -->
    <template v-if="activeShelfId">
      <div v-if="activeNode && activeNode.children.length > 0" class="ds-row ds-row--between">
        <label class="ds-checkbox">
          <input v-model="includeDescendants" type="checkbox" />
          <span>{{ t('shelves.includeDescendants') }}</span>
        </label>
        <span class="ds-badge">{{ t('collection.booksCount', { count: displayedBooks.length }) }}</span>
      </div>

      <p
        v-if="displayedBooks.length === 0 && (!activeNode || activeNode.children.length === 0 || includeDescendants)"
        class="ds-card ds-text-muted"
      >
        {{ t('shelves.emptyShelf') }}
      </p>

      <div v-else-if="displayedBooks.length > 0" class="ds-grid-2">
        <BookCard
          v-for="book in displayedBooks"
          :key="book.id"
          :book="book"
          selectable
          :selected="selectedBookIds.has(book.id)"
          :selection-mode="selectedBookIds.size > 0"
          @toggle-select="(id) => emit('toggle-select', id)"
          @open="handleOpenBook"
        />
      </div>
    </template>
  </div>
</template>

<style scoped>
.shelves-breadcrumb {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-1);
}

.shelves-breadcrumb__current {
  font-weight: 600;
  font-size: 0.92rem;
  color: var(--text-primary);
  padding: 0 var(--space-2);
}

.shelf-browser-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
  text-align: left;
  width: 100%;
  cursor: pointer;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  transition: border-color 0.15s ease, transform 0.12s ease;
}

.shelf-browser-card:hover {
  border-color: var(--accent-border);
}

.shelf-browser-card--unassigned {
  border-style: dashed;
}

.shelf-browser-card__head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  width: 100%;
}

.shelf-browser-card__icon {
  color: var(--accent);
  flex-shrink: 0;
}

.shelf-browser-card__title {
  font-size: 1rem;
  color: var(--text-primary);
}

.shelf-browser-card__meta {
  font-size: 0.85rem;
}
</style>

<!-- src/client/components/profile/ShelvesManagerPanel.vue -->
<!-- Onglet Mon Profil → Étagères : configuration des 1 à 3 niveaux + gestion arborescente du foyer. -->
<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { ArrowDown, ArrowUp, Check, FolderTree, Pencil, Plus, Trash2, X } from '@lucide/vue';
import BaseModal from '../base/BaseModal.vue';
import ShelfCascadeSelect from '../shelves/ShelfCascadeSelect.vue';
import { useLibraryStore } from '../../stores/library.store';
import { useUiStore } from '../../stores/ui.store';
import { getErrorMessage } from '../../utils/error.util';
import {
  flattenShelfTree,
  getShelfSubtreeIds,
  NO_SHELF_FILTER_VALUE,
  type ShelfTreeNode
} from '../../../shared/bibliographic/shelf-tree.util';
import { t } from '../../../shared/locales';

const libraryStore = useLibraryStore();
const uiStore = useUiStore();

const loading = ref(false);
const savingConfig = ref(false);
const draftLabels = ref<string[]>([...libraryStore.shelfLevelLabels]);

// Modale overflow lors de la réduction du nombre de niveaux (ex. 3 -> 2)
const overflowModalOpen = ref(false);
const overflowCount = ref(0);

// Création
const newRootName = ref('');
const addingParentId = ref<string | null>(null);
const newChildName = ref('');
const busy = ref(false);

// Renommage inline
const editingId = ref<string | null>(null);
const editingName = ref('');

// Suppression avec choix
const deleteTarget = ref<ShelfTreeNode | null>(null);
const deleteMode = ref<'clear' | 'move'>('clear');
const deleteMoveTargetId = ref<string | null>(null);

watch(
  () => libraryStore.shelfLevelLabels,
  (labels) => {
    draftLabels.value = [...labels];
  }
);

onMounted(async () => {
  loading.value = true;
  try {
    await libraryStore.refreshShelves();
    draftLabels.value = [...libraryStore.shelfLevelLabels];
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    loading.value = false;
  }
});

const flatNodes = computed(() => flattenShelfTree(libraryStore.shelfTree));

const deleteCandidateShelves = computed(() => {
  if (!deleteTarget.value) return [];
  const excluded = getShelfSubtreeIds(deleteTarget.value.id, libraryStore.shelves);
  return libraryStore.shelves.filter((s) => !excluded.has(s.id));
});

const canSaveLevels = computed(() => {
  const cleaned = draftLabels.value.map((l) => l.trim());
  return cleaned.length >= 1 && cleaned.length <= 3 && cleaned.every((l) => l.length > 0);
});

const rootLevelLabel = computed(() => libraryStore.shelfLevelLabels[0] ?? t('shelves.levelIndexLabel', { n: 1 }));

function childLevelLabel(level: number): string {
  return libraryStore.shelfLevelLabels[level] ?? t('shelves.levelIndexLabel', { n: level + 1 });
}

function addLevelDraft(): void {
  if (draftLabels.value.length >= 3) return;
  const defaults = ['Pièce', 'Bibliothèque', 'Étagère'];
  draftLabels.value.push(defaults[draftLabels.value.length] ?? `Niveau ${draftLabels.value.length + 1}`);
}

function removeLevelDraft(index: number): void {
  if (draftLabels.value.length <= 1) return;
  draftLabels.value.splice(index, 1);
}

async function saveLevels(overflowMode: 'reject' | 'promote' | 'clear' = 'reject'): Promise<void> {
  if (!canSaveLevels.value) return;
  const cleaned = draftLabels.value.map((l) => l.trim());
  const tooDeepCount = libraryStore.shelves.filter((s) => s.level > cleaned.length).length;

  if (tooDeepCount > 0 && overflowMode === 'reject') {
    overflowCount.value = tooDeepCount;
    overflowModalOpen.value = true;
    return;
  }

  savingConfig.value = true;
  try {
    await libraryStore.updateShelfConfig(cleaned, overflowMode);
    overflowModalOpen.value = false;
    uiStore.pushToast(t('shelves.levelsSavedToast'), 'success');
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    savingConfig.value = false;
  }
}

async function handleAddRoot(): Promise<void> {
  const name = newRootName.value.trim();
  if (!name || busy.value) return;
  busy.value = true;
  try {
    await libraryStore.createShelf(name, null);
    newRootName.value = '';
    uiStore.pushToast(t('shelves.createdToast'), 'success');
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    busy.value = false;
  }
}

function openAddChild(node: ShelfTreeNode): void {
  addingParentId.value = node.id;
  newChildName.value = '';
}

async function handleAddChild(parentId: string): Promise<void> {
  const name = newChildName.value.trim();
  if (!name || busy.value) return;
  busy.value = true;
  try {
    await libraryStore.createShelf(name, parentId);
    addingParentId.value = null;
    newChildName.value = '';
    uiStore.pushToast(t('shelves.createdToast'), 'success');
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    busy.value = false;
  }
}

function startRename(node: ShelfTreeNode): void {
  editingId.value = node.id;
  editingName.value = node.name;
}

async function saveRename(shelfId: string): Promise<void> {
  const name = editingName.value.trim();
  if (!name || busy.value) return;
  busy.value = true;
  try {
    await libraryStore.updateShelf(shelfId, { name });
    editingId.value = null;
    uiStore.pushToast(t('shelves.updatedToast'), 'success');
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    busy.value = false;
  }
}

function getSiblings(node: ShelfTreeNode): ShelfTreeNode[] {
  return flatNodes.value.filter((n) => (n.parentId ?? null) === (node.parentId ?? null));
}

function canMove(node: ShelfTreeNode, direction: -1 | 1): boolean {
  const siblings = getSiblings(node);
  const idx = siblings.findIndex((s) => s.id === node.id);
  const target = idx + direction;
  return idx >= 0 && target >= 0 && target < siblings.length;
}

async function moveSibling(node: ShelfTreeNode, direction: -1 | 1): Promise<void> {
  const siblings = getSiblings(node);
  const idx = siblings.findIndex((s) => s.id === node.id);
  const target = idx + direction;
  if (idx < 0 || target < 0 || target >= siblings.length) return;
  const ids = siblings.map((s) => s.id);
  const [moved] = ids.splice(idx, 1);
  ids.splice(target, 0, moved);
  busy.value = true;
  try {
    await libraryStore.reorderShelves(node.parentId ?? null, ids);
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    busy.value = false;
  }
}

function openDeleteModal(node: ShelfTreeNode): void {
  deleteTarget.value = node;
  deleteMode.value = 'clear';
  deleteMoveTargetId.value = null;
}

async function confirmDelete(): Promise<void> {
  if (!deleteTarget.value || busy.value) return;
  if (deleteMode.value === 'move' && !deleteMoveTargetId.value) return;
  busy.value = true;
  try {
    await libraryStore.deleteShelf(
      deleteTarget.value.id,
      deleteMode.value,
      deleteMode.value === 'move' ? deleteMoveTargetId.value : null
    );
    deleteTarget.value = null;
    uiStore.pushToast(t('shelves.deletedToast'), 'success');
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="ds-stack shelves-manager">
    <div class="ds-card ds-stack">
      <div class="ds-row ds-row--between shelves-header">
        <div>
          <h2 class="ds-section-title">
            <FolderTree :size="18" aria-hidden="true" />
            <span>{{ t('shelves.title') }}</span>
          </h2>
          <p class="ds-text-muted">{{ t('shelves.subtitle') }}</p>
        </div>
        <RouterLink
          v-if="libraryStore.unassignedOwnedBooksCount > 0"
          :to="{ path: '/collection', query: { shelfId: NO_SHELF_FILTER_VALUE } }"
          class="ds-chip"
        >
          {{ t('shelves.unassignedBadge', { count: libraryStore.unassignedOwnedBooksCount }) }}
        </RouterLink>
      </div>

      <div class="shelves-config-box ds-stack">
        <div class="ds-row ds-row--between">
          <h3 class="shelves-subtitle">{{ t('shelves.levelsTitle') }}</h3>
          <button
            v-if="draftLabels.length < 3"
            type="button"
            class="ds-btn ds-btn--sm"
            @click="addLevelDraft"
          >
            <Plus :size="14" aria-hidden="true" />
            <span>{{ t('shelves.addLevelBtn') }}</span>
          </button>
        </div>
        <p class="ds-text-muted shelves-hint">{{ t('shelves.levelsHint') }}</p>

        <div class="shelves-levels-grid">
          <div v-for="(_label, idx) in draftLabels" :key="idx" class="ds-field shelves-level-item">
            <label class="ds-label" :for="`shelf-level-${idx}`">
              {{ t('shelves.levelIndexLabel', { n: idx + 1 }) }}
            </label>
            <div class="ds-row shelves-level-row">
              <input
                :id="`shelf-level-${idx}`"
                v-model="draftLabels[idx]"
                type="text"
                class="ds-input"
                maxlength="40"
              />
              <button
                v-if="draftLabels.length > 1 && idx === draftLabels.length - 1"
                type="button"
                class="ds-btn ds-btn--sm ds-btn--danger"
                :aria-label="t('shelves.removeLevelBtn')"
                @click="removeLevelDraft(idx)"
              >
                <Trash2 :size="14" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>

        <div class="ds-row">
          <button
            type="button"
            class="ds-btn ds-btn--primary ds-btn--sm"
            :disabled="!canSaveLevels || savingConfig"
            @click="saveLevels('reject')"
          >
            {{ t('shelves.saveLevelsBtn') }}
          </button>
        </div>
      </div>
    </div>

    <div class="ds-card ds-stack">
      <h3 class="shelves-subtitle">{{ t('shelves.treeTitle') }}</h3>

      <form class="ds-row shelves-add-root" @submit.prevent="handleAddRoot">
        <input
          v-model="newRootName"
          type="text"
          class="ds-input"
          maxlength="80"
          :placeholder="t('shelves.addRootPlaceholder', { level: rootLevelLabel })"
        />
        <button type="submit" class="ds-btn ds-btn--primary" :disabled="!newRootName.trim() || busy">
          <Plus :size="15" aria-hidden="true" />
          <span>{{ t('shelves.addBtn') }}</span>
        </button>
      </form>

      <div v-if="loading && flatNodes.length === 0" class="ds-text-muted">…</div>
      <p v-else-if="flatNodes.length === 0" class="ds-text-muted">{{ t('shelves.treeEmpty') }}</p>

      <ul v-else class="shelves-tree">
        <li
          v-for="node in flatNodes"
          :key="node.id"
          class="shelf-node"
          :class="`shelf-node--lvl-${node.level}`"
        >
          <div class="shelf-node__row">
            <template v-if="editingId === node.id">
              <input
                v-model="editingName"
                type="text"
                class="ds-input shelf-node__edit-input"
                maxlength="80"
                @keyup.enter="saveRename(node.id)"
                @keyup.escape="editingId = null"
              />
              <button
                type="button"
                class="ds-btn ds-btn--sm ds-btn--primary"
                :aria-label="t('shelves.saveBtn')"
                @click="saveRename(node.id)"
              >
                <Check :size="14" aria-hidden="true" />
              </button>
              <button
                type="button"
                class="ds-btn ds-btn--sm"
                :aria-label="t('shelves.cancelBtn')"
                @click="editingId = null"
              >
                <X :size="14" aria-hidden="true" />
              </button>
            </template>

            <template v-else>
              <div class="shelf-node__main">
                <span class="shelf-node__name">{{ node.name }}</span>
                <span class="shelf-node__badge">
                  {{ libraryStore.shelfLevelLabels[node.level - 1] ?? t('shelves.levelIndexLabel', { n: node.level }) }}
                </span>
                <RouterLink
                  :to="{ path: '/collection', query: { shelfId: node.id } }"
                  class="shelf-node__count ds-link"
                >
                  {{
                    node.children.length > 0
                      ? t('shelves.totalCount', { total: node.totalCount })
                      : t('shelves.directCount', { count: node.directCount })
                  }}
                </RouterLink>
              </div>

              <div class="shelf-node__actions">
                <button
                  v-if="node.level < libraryStore.shelfLevelLabels.length"
                  type="button"
                  class="ds-btn ds-btn--sm ds-btn--soft"
                  :title="t('shelves.addSubBtn', { level: childLevelLabel(node.level) })"
                  @click="openAddChild(node)"
                >
                  <Plus :size="14" aria-hidden="true" />
                  <span class="shelf-node__action-label">{{ childLevelLabel(node.level) }}</span>
                </button>
                <button
                  type="button"
                  class="ds-btn ds-btn--sm"
                  :disabled="!canMove(node, -1) || busy"
                  :aria-label="t('shelves.moveUpBtn')"
                  @click="moveSibling(node, -1)"
                >
                  <ArrowUp :size="14" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  class="ds-btn ds-btn--sm"
                  :disabled="!canMove(node, 1) || busy"
                  :aria-label="t('shelves.moveDownBtn')"
                  @click="moveSibling(node, 1)"
                >
                  <ArrowDown :size="14" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  class="ds-btn ds-btn--sm"
                  :aria-label="t('shelves.renameBtn')"
                  @click="startRename(node)"
                >
                  <Pencil :size="14" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  class="ds-btn ds-btn--sm ds-btn--danger"
                  :aria-label="t('shelves.deleteBtn')"
                  @click="openDeleteModal(node)"
                >
                  <Trash2 :size="14" aria-hidden="true" />
                </button>
              </div>
            </template>
          </div>

          <form
            v-if="addingParentId === node.id"
            class="shelf-node__add-child ds-row"
            @submit.prevent="handleAddChild(node.id)"
          >
            <input
              v-model="newChildName"
              type="text"
              class="ds-input"
              maxlength="80"
              :placeholder="t('shelves.addChildPlaceholder', { level: childLevelLabel(node.level), parent: node.name })"
              autofocus
            />
            <button type="submit" class="ds-btn ds-btn--sm ds-btn--primary" :disabled="!newChildName.trim() || busy">
              {{ t('shelves.addBtn') }}
            </button>
            <button type="button" class="ds-btn ds-btn--sm" @click="addingParentId = null">
              {{ t('shelves.cancelBtn') }}
            </button>
          </form>
        </li>
      </ul>
    </div>

    <!-- Modale réduction du nombre de niveaux -->
    <BaseModal
      :open="overflowModalOpen"
      :title="t('shelves.overflowTitle')"
      size="sm"
      @close="overflowModalOpen = false"
    >
      <p class="ds-text-muted">{{ t('shelves.overflowDesc', { count: overflowCount }) }}</p>
      <template #footer>
        <button type="button" class="ds-btn" @click="overflowModalOpen = false">
          {{ t('shelves.cancelBtn') }}
        </button>
        <button type="button" class="ds-btn" :disabled="savingConfig" @click="saveLevels('clear')">
          {{ t('shelves.overflowClearBtn') }}
        </button>
        <button type="button" class="ds-btn ds-btn--primary" :disabled="savingConfig" @click="saveLevels('promote')">
          {{ t('shelves.overflowPromoteBtn') }}
        </button>
      </template>
    </BaseModal>

    <!-- Modale suppression sécurisée -->
    <BaseModal
      :open="Boolean(deleteTarget)"
      :title="t('shelves.deleteTitle', { name: deleteTarget?.name ?? '' })"
      size="sm"
      @close="deleteTarget = null"
    >
      <div v-if="deleteTarget" class="ds-stack">
        <p class="ds-text-muted">
          {{
            t('shelves.deleteDesc', {
              books: deleteTarget.totalCount,
              children: deleteTarget.children.length
            })
          }}
        </p>

        <label class="shelf-radio">
          <input v-model="deleteMode" type="radio" value="clear" />
          <span>{{ t('shelves.deleteModeClear') }}</span>
        </label>

        <label v-if="deleteCandidateShelves.length > 0" class="shelf-radio">
          <input v-model="deleteMode" type="radio" value="move" />
          <span>{{ t('shelves.deleteModeMove') }}</span>
        </label>

        <ShelfCascadeSelect
          v-if="deleteMode === 'move' && deleteCandidateShelves.length > 0"
          v-model="deleteMoveTargetId"
          :shelves="deleteCandidateShelves"
          :level-labels="libraryStore.shelfLevelLabels"
        />
      </div>

      <template #footer>
        <button type="button" class="ds-btn" @click="deleteTarget = null">
          {{ t('shelves.cancelBtn') }}
        </button>
        <button
          type="button"
          class="ds-btn ds-btn--danger"
          :disabled="busy || (deleteMode === 'move' && !deleteMoveTargetId)"
          @click="confirmDelete"
        >
          {{ t('shelves.deleteConfirmBtn') }}
        </button>
      </template>
    </BaseModal>
  </div>
</template>

<style scoped>
.shelves-header {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.shelves-subtitle {
  margin: 0;
  font-size: var(--text-base);
  font-weight: 600;
}

.shelves-hint {
  font-size: var(--text-sm);
}

.shelves-config-box {
  padding-top: var(--space-2);
  border-top: 1px solid var(--color-border);
}

.shelves-levels-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: var(--space-2);
}

.shelves-level-row {
  gap: var(--space-2);
}

.shelves-add-root {
  gap: var(--space-2);
}

.shelves-tree {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.shelf-node {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: var(--space-2) var(--space-3);
  background: var(--color-surface);
}

.shelf-node--lvl-2 {
  margin-left: var(--space-4);
}

.shelf-node--lvl-3 {
  margin-left: calc(var(--space-4) * 2);
}

.shelf-node__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.shelf-node__main {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  min-width: 0;
}

.shelf-node__name {
  font-weight: 600;
}

.shelf-node__badge {
  font-size: var(--text-xs);
  color: var(--color-text-muted);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-pill);
  padding: 1px var(--space-2);
}

.shelf-node__count {
  font-size: var(--text-xs);
}

.shelf-node__actions {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  flex-wrap: wrap;
}

.shelf-node__edit-input {
  flex: 1;
  min-width: 160px;
}

.shelf-node__add-child {
  margin-top: var(--space-2);
  padding-top: var(--space-2);
  border-top: 1px dashed var(--color-border);
  gap: var(--space-2);
}

.shelf-radio {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  cursor: pointer;
}

@media (max-width: 640px) {
  .shelf-node__action-label {
    display: none;
  }
}
</style>

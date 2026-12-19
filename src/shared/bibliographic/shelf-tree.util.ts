// src/shared/bibliographic/shelf-tree.util.ts
// Utilitaires purs pour la hiérarchie d'étagères du foyer (1 à 3 niveaux).

import type { ShelfItem, ShelfLevelLabels } from '../types/domain.types';

export const DEFAULT_SHELF_LEVEL_LABELS: ShelfLevelLabels = ['Pièce', 'Bibliothèque', 'Étagère'];
export const NO_SHELF_FILTER_VALUE = '__none__';

export interface ShelfTreeNode extends ShelfItem {
  children: ShelfTreeNode[];
  pathLabels: string[];
  pathString: string;
  directCount: number;
  totalCount: number;
}

export function normalizeShelfLevelLabels(raw: unknown): ShelfLevelLabels {
  if (!Array.isArray(raw)) return [...DEFAULT_SHELF_LEVEL_LABELS];
  const cleaned = raw
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((item) => item.length > 0)
    .slice(0, 3);
  if (cleaned.length === 0) return [...DEFAULT_SHELF_LEVEL_LABELS];
  return cleaned;
}

export function parseShelfLevelLabelsJson(json: string | null | undefined): ShelfLevelLabels {
  if (!json) return [...DEFAULT_SHELF_LEVEL_LABELS];
  try {
    return normalizeShelfLevelLabels(JSON.parse(json));
  } catch {
    return [...DEFAULT_SHELF_LEVEL_LABELS];
  }
}

export function compareShelves(a: Pick<ShelfItem, 'sortOrder' | 'name'>, b: Pick<ShelfItem, 'sortOrder' | 'name'>): number {
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  return a.name.localeCompare(b.name, 'fr', { sensitivity: 'base', numeric: true });
}

export function buildShelfMap(shelves: readonly ShelfItem[]): Map<string, ShelfItem> {
  const map = new Map<string, ShelfItem>();
  for (const s of shelves) {
    map.set(s.id, s);
  }
  return map;
}

export function getShelfPathLabels(shelfId: string | null | undefined, shelfMap: ReadonlyMap<string, ShelfItem>): string[] {
  if (!shelfId) return [];
  const labels: string[] = [];
  const visited = new Set<string>();
  let current = shelfMap.get(shelfId) ?? null;
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    labels.unshift(current.name);
    current = current.parentId ? (shelfMap.get(current.parentId) ?? null) : null;
  }
  return labels;
}

export function formatShelfPath(shelfId: string | null | undefined, shelfMap: ReadonlyMap<string, ShelfItem>): string {
  const parts = getShelfPathLabels(shelfId, shelfMap);
  return parts.join(' › ');
}

export function getShelfAncestorIds(
  shelfId: string | null | undefined,
  shelfMap: ReadonlyMap<string, ShelfItem>
): string[] {
  if (!shelfId) return [];
  const ids: string[] = [];
  const visited = new Set<string>();
  let current = shelfMap.get(shelfId) ?? null;
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    ids.unshift(current.id);
    current = current.parentId ? (shelfMap.get(current.parentId) ?? null) : null;
  }
  return ids;
}

/**
 * Retourne l'ensemble contenant `shelfId` et tous ses descendants.
 */
export function getShelfSubtreeIds(shelfId: string, shelves: readonly ShelfItem[]): Set<string> {
  const result = new Set<string>([shelfId]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const s of shelves) {
      if (s.parentId && result.has(s.parentId) && !result.has(s.id)) {
        result.add(s.id);
        expanded = true;
      }
    }
  }
  return result;
}

export function buildShelfTree(
  shelves: readonly ShelfItem[],
  directCounts?: ReadonlyMap<string, number>
): ShelfTreeNode[] {
  const shelfMap = buildShelfMap(shelves);
  const childrenByParent = new Map<string | null, ShelfItem[]>();

  for (const s of shelves) {
    const key = s.parentId && shelfMap.has(s.parentId) ? s.parentId : null;
    const list = childrenByParent.get(key) ?? [];
    list.push(s);
    childrenByParent.set(key, list);
  }

  for (const list of childrenByParent.values()) {
    list.sort(compareShelves);
  }

  const visited = new Set<string>();
  const buildNode = (item: ShelfItem): ShelfTreeNode => {
    visited.add(item.id);
    const rawChildren = (childrenByParent.get(item.id) ?? []).filter((c) => !visited.has(c.id));
    const children = rawChildren.map(buildNode);
    const pathLabels = getShelfPathLabels(item.id, shelfMap);
    const directCount = directCounts?.get(item.id) ?? item.directBooksCount ?? 0;
    const totalCount = directCount + children.reduce((sum, c) => sum + c.totalCount, 0);
    return {
      ...item,
      children,
      pathLabels,
      pathString: pathLabels.join(' › '),
      directCount,
      totalCount
    };
  };

  return (childrenByParent.get(null) ?? []).map(buildNode);
}

export function flattenShelfTree(nodes: readonly ShelfTreeNode[]): ShelfTreeNode[] {
  const out: ShelfTreeNode[] = [];
  const walk = (list: readonly ShelfTreeNode[]) => {
    for (const n of list) {
      out.push(n);
      if (n.children.length > 0) walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

export function getMaxShelfDepth(shelves: readonly ShelfItem[]): number {
  let max = 0;
  for (const s of shelves) {
    if (s.level > max) max = s.level;
  }
  return max;
}

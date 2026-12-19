// src/shared/bibliographic/shelf-tree.util.test.ts
import { describe, expect, it } from 'vitest';
import type { BookView, ShelfItem } from '../types/domain.types';
import {
  buildShelfMap,
  buildShelfTree,
  flattenShelfTree,
  formatShelfPath,
  getShelfAncestorIds,
  getShelfSubtreeIds,
  NO_SHELF_FILTER_VALUE,
  normalizeShelfLevelLabels
} from './shelf-tree.util';
import { applyBookListFilters, createEmptyListFilters } from './list-filter.util';

const sampleShelves: ShelfItem[] = [
  { id: 'r1', parentId: null, level: 1, name: 'Salon', sortOrder: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
  { id: 'b1', parentId: 'r1', level: 2, name: 'Billy gauche', sortOrder: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
  { id: 's1', parentId: 'b1', level: 3, name: 'Rayon 2', sortOrder: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
  { id: 's2', parentId: 'b1', level: 3, name: 'Rayon 1', sortOrder: 0, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
  { id: 'r2', parentId: null, level: 1, name: 'Bureau', sortOrder: 1, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }
];

function makeBook(id: string, shelfId: string | null): BookView {
  return {
    id,
    workCanonicalId: `w:${id}`,
    title: `Livre ${id}`,
    seriesId: null,
    seriesName: null,
    franchiseId: null,
    volumeNumber: null,
    volumeLabel: null,
    sortOrder: null,
    isHorsSerie: false,
    isIntegral: false,
    includedVolumes: [],
    authors: ['Auteur'],
    scriptwriters: [],
    illustrators: [],
    colorists: [],
    publisher: null,
    collectionName: null,
    publishYear: null,
    pageCount: null,
    description: null,
    language: 'fr',
    mainCategory: 'Roman',
    genres: [],
    coverKey: null,
    coverUrl: null,
    primaryIsbn13: null,
    knownIsbns: [],
    editions: [],
    ownershipStatus: 'owned',
    wishedByName: null,
    ownedViaIntegral: null,
    activeLoan: null,
    readingState: null,
    hasUserOverrides: false,
    hiddenSeriesIds: [],
    shelfId,
    updatedAt: '2026-01-01T00:00:00Z'
  };
}

describe('shelf-tree.util', () => {
  it('normalise 1 à 3 libellés avec valeurs par défaut', () => {
    expect(normalizeShelfLevelLabels(undefined)).toEqual(['Pièce', 'Bibliothèque', 'Étagère']);
    expect(normalizeShelfLevelLabels(['', '  '])).toEqual(['Pièce', 'Bibliothèque', 'Étagère']);
    expect(normalizeShelfLevelLabels([' Zone ', 'Meuble', 'Niveau', 'Trop'])).toEqual(['Zone', 'Meuble', 'Niveau']);
  });

  it('construit l’arbre trié, les chemins et les compteurs cumulés', () => {
    const counts = new Map([
      ['s1', 2],
      ['s2', 3],
      ['b1', 1]
    ]);
    const tree = buildShelfTree(sampleShelves, counts);
    expect(tree.map((n) => n.id)).toEqual(['r1', 'r2']);
    expect(tree[0].totalCount).toBe(6);
    expect(tree[0].children[0].directCount).toBe(1);
    expect(tree[0].children[0].children.map((c) => c.id)).toEqual(['s2', 's1']);

    const map = buildShelfMap(sampleShelves);
    expect(formatShelfPath('s1', map)).toBe('Salon › Billy gauche › Rayon 2');
    expect(getShelfAncestorIds('s1', map)).toEqual(['r1', 'b1', 's1']);
    expect(flattenShelfTree(tree).map((n) => n.id)).toEqual(['r1', 'b1', 's2', 's1', 'r2']);
    expect(Array.from(getShelfSubtreeIds('r1', sampleShelves)).sort()).toEqual(['b1', 'r1', 's1', 's2']);
  });

  it('filtre par étagère descendante et par sans étagère', () => {
    const books = [makeBook('a', 's1'), makeBook('b', 'b1'), makeBook('c', 'r2'), makeBook('d', null)];

    const inSalon = applyBookListFilters(books, { ...createEmptyListFilters(), shelfId: 'r1' }, sampleShelves);
    expect(inSalon.map((b) => b.id)).toEqual(['a', 'b']);

    const inBureau = applyBookListFilters(books, { ...createEmptyListFilters(), shelfId: 'r2' }, sampleShelves);
    expect(inBureau.map((b) => b.id)).toEqual(['c']);

    const unassigned = applyBookListFilters(
      books,
      { ...createEmptyListFilters(), shelfId: NO_SHELF_FILTER_VALUE },
      sampleShelves
    );
    expect(unassigned.map((b) => b.id)).toEqual(['d']);
  });
});

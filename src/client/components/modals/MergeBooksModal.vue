<!-- src/client/components/modals/MergeBooksModal.vue -->
<!-- Modale de fusion de 2 tomes / livres en un seul (Couche 3 Foyer) :
     comparaison champ par champ façon ImportCompareModal (gardé net/actif vs écarté grisé). -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { BookOpen, Check, GitMerge } from '@lucide/vue';
import BaseModal from '../base/BaseModal.vue';
import { useLibraryStore } from '../../stores/library.store';
import { useUiStore } from '../../stores/ui.store';
import { ApiClientError } from '../../api/client';
import { normalizeTextKey } from '../../../shared/bibliographic/text-normalize.util';
import type { BookView, LibraryBookOverrides } from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

type Side = 'a' | 'b';
type FieldKey =
  | 'cover'
  | 'title'
  | 'series'
  | 'volume'
  | 'authors'
  | 'publisher'
  | 'year'
  | 'genres'
  | 'integral';

interface MergeCompareRow {
  key: FieldKey;
  label: string;
  aDisplay: string;
  bDisplay: string;
  isDifferent: boolean;
  aImageUrl?: string | null;
  bImageUrl?: string | null;
}

const props = defineProps<{
  open: boolean;
  books: BookView[];
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'merged', payload: { keepBookId: string; dropBookId: string; book: BookView }): void;
}>();

const libraryStore = useLibraryStore();
const uiStore = useUiStore();

const saving = ref(false);
const baseSide = ref<Side>('a');
const choices = ref<Record<FieldKey, Side>>({
  cover: 'a',
  title: 'a',
  series: 'a',
  volume: 'a',
  authors: 'a',
  publisher: 'a',
  year: 'a',
  genres: 'a',
  integral: 'a'
});

const bookA = computed<BookView | null>(() => props.books[0] ?? null);
const bookB = computed<BookView | null>(() => props.books[1] ?? null);

function bookRichnessScore(b: BookView): number {
  let score = 0;
  if (b.ownershipStatus === 'owned') score += 40;
  else if (b.ownershipStatus === 'wish') score += 20;
  if (b.primaryIsbn13) score += 25;
  if (b.coverUrl) score += 15;
  if (b.authors.length > 0) score += 5;
  if (b.publisher) score += 4;
  if (b.publishYear) score += 3;
  if (b.description) score += 3;
  return score;
}

function statusBadgeLabel(b: BookView): string {
  if (b.ownershipStatus === 'owned') return t('book.statusOwned');
  if (b.ownershipStatus === 'wish') return t('book.statusWished');
  return t('book.statusUnowned');
}

function formatVolumeDisplay(b: BookView): string {
  if (b.volumeLabel) return `Tome ${b.volumeLabel}`;
  if (b.volumeNumber !== null) return `Tome ${b.volumeNumber}`;
  return t('profile.importCompareEmptyValue');
}

function formatGenresDisplay(b: BookView): string {
  const parts = Array.from(new Set([b.mainCategory, ...(b.genres ?? [])].filter(Boolean)));
  return parts.join(', ') || t('profile.importCompareEmptyValue');
}

function formatIntegralDisplay(b: BookView): string {
  if (!b.isIntegral) return t('profile.importCompareIntegralNo');
  const vols = (b.includedVolumes ?? []).join(', ');
  return vols ? `${t('profile.importCompareIntegralYes')} (${vols})` : t('profile.importCompareIntegralYes');
}

const allRows = computed<MergeCompareRow[]>(() => {
  const a = bookA.value;
  const b = bookB.value;
  if (!a || !b) return [];

  const rows: MergeCompareRow[] = [];

  // 1. Couverture
  if (a.coverUrl || b.coverUrl) {
    const sameCover = (a.coverKey ?? a.coverUrl ?? '') === (b.coverKey ?? b.coverUrl ?? '');
    rows.push({
      key: 'cover',
      label: t('book.mergeFieldCover'),
      aDisplay: a.coverUrl ? t('book.mergeKeepCover') : t('book.mergeNoCover'),
      bDisplay: b.coverUrl ? t('book.mergeKeepCover') : t('book.mergeNoCover'),
      isDifferent: !sameCover,
      aImageUrl: a.coverUrl,
      bImageUrl: b.coverUrl
    });
  }

  // 2. Titre
  rows.push({
    key: 'title',
    label: t('profile.importCompareFieldTitle'),
    aDisplay: a.title || t('profile.importCompareEmptyValue'),
    bDisplay: b.title || t('profile.importCompareEmptyValue'),
    isDifferent: normalizeTextKey(a.title) !== normalizeTextKey(b.title)
  });

  // 3. Série
  if (a.seriesName || b.seriesName) {
    rows.push({
      key: 'series',
      label: t('profile.importCompareFieldSeries'),
      aDisplay: a.seriesName || t('profile.importCompareEmptyValue'),
      bDisplay: b.seriesName || t('profile.importCompareEmptyValue'),
      isDifferent:
        (a.seriesId ?? '') !== (b.seriesId ?? '') ||
        normalizeTextKey(a.seriesName ?? '') !== normalizeTextKey(b.seriesName ?? '')
    });
  }

  // 4. Numéro de tome
  if (a.volumeNumber !== null || b.volumeNumber !== null || a.volumeLabel || b.volumeLabel) {
    rows.push({
      key: 'volume',
      label: t('profile.importCompareFieldVolume'),
      aDisplay: formatVolumeDisplay(a),
      bDisplay: formatVolumeDisplay(b),
      isDifferent: a.volumeNumber !== b.volumeNumber || (a.volumeLabel ?? '') !== (b.volumeLabel ?? '')
    });
  }

  // 5. Auteurs
  const aAuth = a.authors.join(', ');
  const bAuth = b.authors.join(', ');
  if (aAuth || bAuth) {
    rows.push({
      key: 'authors',
      label: t('profile.importCompareFieldAuthors'),
      aDisplay: aAuth || t('profile.importCompareEmptyValue'),
      bDisplay: bAuth || t('profile.importCompareEmptyValue'),
      isDifferent: normalizeTextKey(aAuth) !== normalizeTextKey(bAuth)
    });
  }

  // 6. Éditeur
  if (a.publisher || b.publisher) {
    rows.push({
      key: 'publisher',
      label: t('profile.importCompareFieldPublisher'),
      aDisplay: a.publisher || t('profile.importCompareEmptyValue'),
      bDisplay: b.publisher || t('profile.importCompareEmptyValue'),
      isDifferent: normalizeTextKey(a.publisher ?? '') !== normalizeTextKey(b.publisher ?? '')
    });
  }

  // 7. Année
  if (a.publishYear || b.publishYear) {
    rows.push({
      key: 'year',
      label: t('book.mergeFieldYear'),
      aDisplay: a.publishYear || t('profile.importCompareEmptyValue'),
      bDisplay: b.publishYear || t('profile.importCompareEmptyValue'),
      isDifferent: (a.publishYear ?? '') !== (b.publishYear ?? '')
    });
  }

  // 8. Genres / Catégorie
  const aGenres = formatGenresDisplay(a);
  const bGenres = formatGenresDisplay(b);
  rows.push({
    key: 'genres',
    label: t('book.mergeFieldGenres'),
    aDisplay: aGenres,
    bDisplay: bGenres,
    isDifferent: normalizeTextKey(aGenres) !== normalizeTextKey(bGenres)
  });

  // 9. Intégrale
  if (a.isIntegral || b.isIntegral) {
    rows.push({
      key: 'integral',
      label: t('profile.importCompareFieldIntegral'),
      aDisplay: formatIntegralDisplay(a),
      bDisplay: formatIntegralDisplay(b),
      isDifferent:
        a.isIntegral !== b.isIntegral ||
        (a.includedVolumes ?? []).join(',') !== (b.includedVolumes ?? []).join(',')
    });
  }

  return rows;
});

const diffRows = computed(() => allRows.value.filter((r) => r.isDifferent));
const identicalRows = computed(() => allRows.value.filter((r) => !r.isDifferent));

function initDefaults(): void {
  const a = bookA.value;
  const b = bookB.value;
  if (!a || !b) return;
  const preferred: Side = bookRichnessScore(b) > bookRichnessScore(a) ? 'b' : 'a';
  baseSide.value = preferred;

  // Par défaut : choisir la fiche la plus riche, mais si un seul des deux a une valeur (ex. couverture ou année), la pré-sélectionner !
  const pickNonEmpty = (hasA: boolean, hasB: boolean): Side => {
    if (hasA && !hasB) return 'a';
    if (hasB && !hasA) return 'b';
    return preferred;
  };

  choices.value = {
    cover: pickNonEmpty(Boolean(a.coverUrl), Boolean(b.coverUrl)),
    title: pickNonEmpty(Boolean(a.title.trim()), Boolean(b.title.trim())),
    series: pickNonEmpty(Boolean(a.seriesName), Boolean(b.seriesName)),
    volume: pickNonEmpty(a.volumeNumber !== null || Boolean(a.volumeLabel), b.volumeNumber !== null || Boolean(b.volumeLabel)),
    authors: pickNonEmpty(a.authors.length > 0, b.authors.length > 0),
    publisher: pickNonEmpty(Boolean(a.publisher), Boolean(b.publisher)),
    year: pickNonEmpty(Boolean(a.publishYear), Boolean(b.publishYear)),
    genres: pickNonEmpty(a.genres.length > 0, b.genres.length > 0),
    integral: preferred
  };
}

watch(
  () => [props.open, bookA.value?.id, bookB.value?.id] as const,
  ([isOpen]) => {
    if (isOpen) {
      initDefaults();
    }
  },
  { immediate: true }
);

function selectAll(side: Side): void {
  baseSide.value = side;
  const next = { ...choices.value };
  for (const k of Object.keys(next) as FieldKey[]) {
    next[k] = side;
  }
  choices.value = next;
}

function setFieldChoice(key: FieldKey, side: Side): void {
  choices.value = { ...choices.value, [key]: side };
}

async function handleMerge(): Promise<void> {
  const a = bookA.value;
  const b = bookB.value;
  if (!a || !b || saving.value) return;

  const keepBook = baseSide.value === 'a' ? a : b;
  const dropBook = baseSide.value === 'a' ? b : a;
  const dropSide: Side = baseSide.value === 'a' ? 'b' : 'a';

  const overrides: LibraryBookOverrides = {};
  for (const row of diffRows.value) {
    if (choices.value[row.key] !== dropSide) continue;

    if (row.key === 'cover') {
      overrides.coverKey = dropBook.coverKey ?? null;
    } else if (row.key === 'title' && dropBook.title.trim()) {
      overrides.title = dropBook.title.trim();
    } else if (row.key === 'series') {
      overrides.seriesId = dropBook.seriesId;
      overrides.seriesName = dropBook.seriesName;
    } else if (row.key === 'volume') {
      overrides.volumeNumber = dropBook.volumeNumber;
      overrides.volumeLabel = dropBook.volumeLabel;
      overrides.sortOrder = dropBook.sortOrder ?? dropBook.volumeNumber;
    } else if (row.key === 'authors') {
      overrides.authors = [...dropBook.authors];
      overrides.scriptwriters = [...dropBook.scriptwriters];
      overrides.illustrators = [...dropBook.illustrators];
      overrides.colorists = [...(dropBook.colorists ?? [])];
    } else if (row.key === 'publisher') {
      overrides.publisher = dropBook.publisher;
    } else if (row.key === 'year') {
      overrides.publishYear = dropBook.publishYear;
    } else if (row.key === 'genres') {
      overrides.mainCategory = dropBook.mainCategory;
      overrides.genres = [...dropBook.genres];
    } else if (row.key === 'integral') {
      overrides.isIntegral = dropBook.isIntegral;
      overrides.includedVolumes = [...dropBook.includedVolumes];
    }
  }

  saving.value = true;
  try {
    const outcome = await libraryStore.mergeBooks({
      keepBookId: keepBook.id,
      dropBookId: dropBook.id,
      overrides: Object.keys(overrides).length > 0 ? overrides : undefined
    });
    uiStore.pushToast(t('book.mergeSuccessToast'), 'success');
    emit('merged', outcome);
    emit('close');
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <BaseModal
    :open="open && Boolean(bookA && bookB)"
    :title="t('book.mergeModalTitle')"
    max-width="720px"
    @close="emit('close')"
  >
    <div v-if="bookA && bookB" class="ds-stack">
      <p class="ds-text-muted merge-books__subtitle">{{ t('book.mergeModalSubtitle') }}</p>

      <!-- Choix de la fiche principale conservée (A vs B) -->
      <div class="ds-stack--sm">
        <span class="merge-books__section-label">{{ t('book.mergeBaseLabel') }}</span>
        <div class="merge-books__pair">
          <button
            type="button"
            class="compare-choice"
            :class="baseSide === 'a' ? 'compare-choice--kept' : 'compare-choice--discarded'"
            :aria-pressed="baseSide === 'a'"
            :disabled="saving"
            @click="baseSide = 'a'"
          >
            <span class="compare-choice__top">
              <span class="compare-choice__origin-visible">{{ t('book.mergeBookALabel') }}</span>
              <span class="compare-choice__state">
                <Check v-if="baseSide === 'a'" :size="13" aria-hidden="true" />
                <span>{{ baseSide === 'a' ? t('profile.importCompareKeptBadge') : t('profile.importCompareDiscardedBadge') }}</span>
              </span>
            </span>
            <span class="merge-books__head-card">
              <img v-if="bookA.coverUrl" :src="bookA.coverUrl" :alt="bookA.title" width="36" height="52" class="compare-choice__thumb" />
              <span v-else class="merge-books__placeholder"><BookOpen :size="16" aria-hidden="true" /></span>
              <span class="merge-books__head-text">
                <strong>{{ bookA.title }}</strong>
                <span class="ds-text-muted merge-books__meta">
                  {{ statusBadgeLabel(bookA) }}
                  <template v-if="bookA.primaryIsbn13"> · {{ bookA.primaryIsbn13 }}</template>
                </span>
              </span>
            </span>
          </button>

          <button
            type="button"
            class="compare-choice"
            :class="baseSide === 'b' ? 'compare-choice--kept' : 'compare-choice--discarded'"
            :aria-pressed="baseSide === 'b'"
            :disabled="saving"
            @click="baseSide = 'b'"
          >
            <span class="compare-choice__top">
              <span class="compare-choice__origin-visible">{{ t('book.mergeBookBLabel') }}</span>
              <span class="compare-choice__state">
                <Check v-if="baseSide === 'b'" :size="13" aria-hidden="true" />
                <span>{{ baseSide === 'b' ? t('profile.importCompareKeptBadge') : t('profile.importCompareDiscardedBadge') }}</span>
              </span>
            </span>
            <span class="merge-books__head-card">
              <img v-if="bookB.coverUrl" :src="bookB.coverUrl" :alt="bookB.title" width="36" height="52" class="compare-choice__thumb" />
              <span v-else class="merge-books__placeholder"><BookOpen :size="16" aria-hidden="true" /></span>
              <span class="merge-books__head-text">
                <strong>{{ bookB.title }}</strong>
                <span class="ds-text-muted merge-books__meta">
                  {{ statusBadgeLabel(bookB) }}
                  <template v-if="bookB.primaryIsbn13"> · {{ bookB.primaryIsbn13 }}</template>
                </span>
              </span>
            </span>
          </button>
        </div>
      </div>

      <!-- Boutons rapides -->
      <div v-if="diffRows.length > 0" class="ds-row merge-books__quickbar">
        <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" :disabled="saving" @click="selectAll('a')">
          {{ t('book.mergeTakeAllA') }}
        </button>
        <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" :disabled="saving" @click="selectAll('b')">
          {{ t('book.mergeTakeAllB') }}
        </button>
      </div>

      <!-- En-têtes colonnes -->
      <div v-if="diffRows.length > 0" class="merge-books__col-headers" aria-hidden="true">
        <span>{{ t('book.mergeBookALabel') }}</span>
        <span>{{ t('book.mergeBookBLabel') }}</span>
      </div>

      <!-- Champs en divergence : net (gardé) vs grisé (écarté) -->
      <div v-if="diffRows.length > 0" class="ds-stack--sm">
        <div
          v-for="row in diffRows"
          :key="row.key"
          class="merge-books__field"
          role="group"
          :aria-label="row.label"
        >
          <span class="merge-books__field-label">{{ row.label }}</span>
          <div class="merge-books__pair">
            <button
              type="button"
              class="compare-choice"
              :class="choices[row.key] === 'a' ? 'compare-choice--kept' : 'compare-choice--discarded'"
              :aria-pressed="choices[row.key] === 'a'"
              :disabled="saving"
              @click="setFieldChoice(row.key, 'a')"
            >
              <span class="compare-choice__top">
                <span class="compare-choice__origin">{{ t('book.mergeBookALabel') }}</span>
                <span class="compare-choice__state">
                  <Check v-if="choices[row.key] === 'a'" :size="13" aria-hidden="true" />
                  <span>{{ choices[row.key] === 'a' ? t('profile.importCompareKeptBadge') : t('profile.importCompareDiscardedBadge') }}</span>
                </span>
              </span>
              <span class="compare-choice__value">
                <img
                  v-if="row.aImageUrl"
                  :src="row.aImageUrl"
                  :alt="row.aDisplay"
                  width="36"
                  height="52"
                  class="compare-choice__thumb"
                />
                <span>{{ row.aDisplay }}</span>
              </span>
            </button>

            <button
              type="button"
              class="compare-choice"
              :class="choices[row.key] === 'b' ? 'compare-choice--kept' : 'compare-choice--discarded'"
              :aria-pressed="choices[row.key] === 'b'"
              :disabled="saving"
              @click="setFieldChoice(row.key, 'b')"
            >
              <span class="compare-choice__top">
                <span class="compare-choice__origin">{{ t('book.mergeBookBLabel') }}</span>
                <span class="compare-choice__state">
                  <Check v-if="choices[row.key] === 'b'" :size="13" aria-hidden="true" />
                  <span>{{ choices[row.key] === 'b' ? t('profile.importCompareKeptBadge') : t('profile.importCompareDiscardedBadge') }}</span>
                </span>
              </span>
              <span class="compare-choice__value">
                <img
                  v-if="row.bImageUrl"
                  :src="row.bImageUrl"
                  :alt="row.bDisplay"
                  width="36"
                  height="52"
                  class="compare-choice__thumb"
                />
                <span>{{ row.bDisplay }}</span>
              </span>
            </button>
          </div>
        </div>
      </div>

      <p v-else class="ds-text-muted merge-books__nodiff">
        {{ t('profile.importCompareNoDiffHint') }}
      </p>

      <!-- Champs déjà identiques repliés -->
      <details v-if="identicalRows.length > 0" class="merge-books__identical">
        <summary class="merge-books__identical-summary">
          {{ t('profile.importCompareIdenticalSection', { count: identicalRows.length }) }}
        </summary>
        <dl class="merge-books__identical-list">
          <div v-for="row in identicalRows" :key="row.key" class="merge-books__identical-row">
            <dt>{{ row.label }}</dt>
            <dd>{{ row.aDisplay }}</dd>
          </div>
        </dl>
      </details>

      <p class="ds-text-muted merge-books__note">{{ t('book.mergeLayer3Note') }}</p>
    </div>

    <template #footer>
      <button type="button" class="ds-btn ds-btn--ghost" :disabled="saving" @click="emit('close')">
        {{ t('app.cancel') }}
      </button>
      <button type="button" class="ds-btn ds-btn--primary" :disabled="saving || !bookA || !bookB" @click="handleMerge">
        <GitMerge :size="15" aria-hidden="true" />
        <span>{{ saving ? t('book.mergeSavingBtn') : t('book.mergeConfirmBtn') }}</span>
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.merge-books__subtitle,
.merge-books__nodiff,
.merge-books__note {
  margin: 0;
  font-size: 0.86rem;
  line-height: 1.4;
}

.merge-books__note {
  font-size: 0.8rem;
  border-top: 1px solid var(--border-subtle);
  padding-top: var(--space-2);
}

.merge-books__section-label,
.merge-books__field-label {
  font-size: 0.8rem;
  font-weight: 700;
  color: var(--text-secondary);
}

.merge-books__quickbar {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.merge-books__col-headers {
  display: none;
}

@media (min-width: 560px) {
  .merge-books__col-headers {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--space-2);
    font-size: 0.74rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--text-muted);
    padding: 0 2px;
  }
}

.merge-books__field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.merge-books__pair {
  display: grid;
  grid-template-columns: 1fr;
  gap: var(--space-2);
}

@media (min-width: 560px) {
  .merge-books__pair {
    grid-template-columns: 1fr 1fr;
  }
}

.merge-books__head-card {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}

.merge-books__head-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.merge-books__head-text strong {
  font-size: 0.9rem;
  line-height: 1.25;
  word-break: break-word;
}

.merge-books__meta {
  font-size: 0.76rem;
}

.merge-books__placeholder {
  width: 36px;
  height: 52px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.compare-choice {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  text-align: left;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease, opacity 0.15s ease, filter 0.15s ease;
}

.compare-choice:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.compare-choice:disabled {
  cursor: not-allowed;
}

.compare-choice--kept {
  background: var(--bg-surface);
  border: 2px solid var(--accent);
  color: var(--text-primary);
  opacity: 1;
  box-shadow: var(--shadow-sm);
}

.compare-choice--discarded {
  background: var(--bg-elevated);
  border: 1px dashed var(--border-subtle);
  color: var(--text-muted);
  opacity: 0.52;
  filter: grayscale(85%);
}

.compare-choice--discarded:not(:disabled):hover {
  opacity: 0.82;
  border-color: var(--border-strong);
}

.compare-choice__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  font-size: 0.72rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.compare-choice__origin,
.compare-choice__origin-visible {
  color: var(--text-muted);
}

@media (min-width: 560px) {
  .compare-choice__origin {
    visibility: hidden;
  }
}

.compare-choice__state {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: var(--radius-pill);
  font-size: 0.7rem;
}

.compare-choice--kept .compare-choice__state {
  background: var(--accent-soft);
  color: var(--accent);
}

.compare-choice--discarded .compare-choice__state {
  background: transparent;
  color: var(--text-muted);
}

.compare-choice__value {
  display: flex;
  align-items: center;
  font-size: 0.92rem;
  font-weight: 600;
  line-height: 1.35;
  word-break: break-word;
}

.compare-choice--discarded .compare-choice__value {
  font-weight: 500;
}

.compare-choice__thumb {
  width: 36px;
  height: 52px;
  object-fit: cover;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  flex-shrink: 0;
  margin-right: var(--space-2);
}

.merge-books__identical {
  border-top: 1px solid var(--border-subtle);
  padding-top: var(--space-2);
}

.merge-books__identical-summary {
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--text-muted);
  cursor: pointer;
}

.merge-books__identical-summary::-webkit-details-marker {
  display: none;
}

.merge-books__identical-summary::before {
  content: '▸';
  display: inline-block;
  transition: transform 0.15s ease;
}

.merge-books__identical[open] > .merge-books__identical-summary::before {
  transform: rotate(90deg);
}

.merge-books__identical-list {
  margin: var(--space-2) 0 0;
  display: grid;
  gap: 4px;
  font-size: 0.82rem;
}

.merge-books__identical-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  color: var(--text-secondary);
}

.merge-books__identical-row dt {
  font-weight: 600;
  color: var(--text-muted);
}

.merge-books__identical-row dd {
  margin: 0;
}
</style>

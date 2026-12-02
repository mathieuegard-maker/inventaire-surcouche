<!-- src/client/components/import/ImportCompareModal.vue -->
<!-- Modale de comparaison champ par champ (Votre fichier vs Catalogue en ligne) :
     l'utilisateur clique sur la valeur qu'il souhaite garder (nette/active) tandis que l'autre est grisée.
     Les choix issus du fichier sont enregistrés en Couche 3 Foyer (sans modifier le Catalogue Central). -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { BellOff, BookOpen, Check, ExternalLink, Search, XCircle } from '@lucide/vue';
import BaseModal from '../base/BaseModal.vue';
import { normalizeSeriesNumber, normalizeTextKey } from '../../../shared/bibliographic/text-normalize.util';
import type { ImportReportItemView, LibraryBookOverrides } from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

type FieldKey = 'title' | 'series' | 'volume' | 'authors' | 'publisher' | 'publishYear' | 'integral' | 'cover';
type ChoiceSide = 'file' | 'online';

interface CompareRow {
  key: FieldKey;
  label: string;
  fileDisplay: string;
  onlineDisplay: string;
  fileAvailable: boolean;
  isDifferent: boolean;
  fileImageUrl?: string | null;
  onlineImageUrl?: string | null;
}

const props = defineProps<{
  open: boolean;
  item: ImportReportItemView | null;
  busy?: boolean;
  mode?: 'import' | 'manual_match';
  titleOverride?: string;
  subtitleOverride?: string;
  leftLabel?: string;
  rightLabel?: string;
  takeAllLeftLabel?: string;
  takeAllRightLabel?: string;
  leftCoverUrl?: string | null;
  leftCoverKey?: string | null;
  saveLabel?: string;
  savingLabel?: string;
  cancelLabel?: string;
  progressLabel?: string;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'save', payload: { overrides: LibraryBookOverrides; hasOverrides: boolean }): void;
  (e: 'reject'): void;
  (e: 'lookup'): void;
  (e: 'mute'): void;
}>();

const choices = ref<Record<FieldKey, ChoiceSide>>({
  title: 'online',
  series: 'online',
  volume: 'online',
  authors: 'online',
  publisher: 'online',
  publishYear: 'online',
  integral: 'online',
  cover: 'online'
});

const isManualMatchMode = computed(() => props.mode === 'manual_match');
const effectiveLeftLabel = computed(() => props.leftLabel || t('profile.importCompareFileCol'));
const effectiveRightLabel = computed(() => props.rightLabel || t('profile.importCompareOnlineCol'));
const effectiveTakeAllLeftLabel = computed(() => props.takeAllLeftLabel || t('profile.importCompareTakeAllFile'));
const effectiveTakeAllRightLabel = computed(() => props.takeAllRightLabel || t('profile.importCompareTakeAllOnline'));
const effectiveSaveLabel = computed(() => props.saveLabel || t('profile.importCompareSaveBtn'));
const effectiveSavingLabel = computed(() => props.savingLabel || t('profile.importCompareSavingBtn'));
const effectiveCancelLabel = computed(() => props.cancelLabel || t('app.cancel'));

function parseFileAuthors(raw: string | null | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(/[;/|&]|,\s+(?=[A-ZÀ-Ÿ])/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 2);
}

function parseFileVolumeNumber(raw: string | null | undefined): number | null {
  if (!raw?.trim()) return null;
  const norm = normalizeSeriesNumber(raw);
  if (!norm || !/^\d+$/.test(norm)) return null;
  const n = parseInt(norm, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const allRows = computed<CompareRow[]>(() => {
  const it = props.item;
  if (!it || !it.matched) return [];

  const rows: CompareRow[] = [];

  // 1. Titre
  const fileTitle = (it.input.title ?? '').trim();
  const onlineTitle = (it.matched.title ?? '').trim();
  if (fileTitle || onlineTitle) {
    rows.push({
      key: 'title',
      label: t('profile.importCompareFieldTitle'),
      fileDisplay: fileTitle || t('profile.importCompareEmptyValue'),
      onlineDisplay: onlineTitle || t('profile.importCompareEmptyValue'),
      fileAvailable: Boolean(fileTitle),
      isDifferent: Boolean(fileTitle) && normalizeTextKey(fileTitle) !== normalizeTextKey(onlineTitle)
    });
  }

  // 2. Série
  const fileSeries = (it.input.series ?? '').trim();
  const onlineSeries = (it.matched.seriesName ?? '').trim();
  if (fileSeries || onlineSeries) {
    rows.push({
      key: 'series',
      label: t('profile.importCompareFieldSeries'),
      fileDisplay: fileSeries || t('profile.importCompareEmptyValue'),
      onlineDisplay: onlineSeries || t('profile.importCompareEmptyValue'),
      fileAvailable: Boolean(fileSeries),
      isDifferent: Boolean(fileSeries) && normalizeTextKey(fileSeries) !== normalizeTextKey(onlineSeries)
    });
  }

  // 3. Numéro de tome
  const fileVolRaw = (it.input.volumeNumber ?? '').trim();
  const fileVolNum = parseFileVolumeNumber(fileVolRaw);
  const onlineVolNum = it.matched.volumeNumber;
  if (fileVolRaw || onlineVolNum !== null) {
    const fileVolLabel = fileVolNum !== null ? `Tome ${fileVolNum}` : fileVolRaw || t('profile.importCompareEmptyValue');
    const onlineVolLabel = onlineVolNum !== null ? `Tome ${onlineVolNum}` : t('profile.importCompareEmptyValue');
    const diff =
      Boolean(fileVolRaw) &&
      (fileVolNum !== null ? fileVolNum !== onlineVolNum : normalizeTextKey(fileVolRaw) !== String(onlineVolNum ?? ''));
    rows.push({
      key: 'volume',
      label: t('profile.importCompareFieldVolume'),
      fileDisplay: fileVolLabel,
      onlineDisplay: onlineVolLabel,
      fileAvailable: Boolean(fileVolRaw),
      isDifferent: diff
    });
  }

  // 4. Auteurs
  const fileAuthorsList = parseFileAuthors(it.input.author);
  const fileAuthorsStr = fileAuthorsList.join(', ');
  const onlineAuthorsStr = it.matched.authors.join(', ');
  if (fileAuthorsStr || onlineAuthorsStr) {
    rows.push({
      key: 'authors',
      label: t('profile.importCompareFieldAuthors'),
      fileDisplay: fileAuthorsStr || t('profile.importCompareEmptyValue'),
      onlineDisplay: onlineAuthorsStr || t('profile.importCompareEmptyValue'),
      fileAvailable: fileAuthorsList.length > 0,
      isDifferent:
        fileAuthorsList.length > 0 && normalizeTextKey(fileAuthorsStr) !== normalizeTextKey(onlineAuthorsStr)
    });
  }

  // 5. Éditeur
  const filePub = (it.input.publisher ?? '').trim();
  const onlinePub = (it.matched.publisher ?? '').trim();
  if (filePub || onlinePub) {
    rows.push({
      key: 'publisher',
      label: t('profile.importCompareFieldPublisher'),
      fileDisplay: filePub || t('profile.importCompareEmptyValue'),
      onlineDisplay: onlinePub || t('profile.importCompareEmptyValue'),
      fileAvailable: Boolean(filePub),
      isDifferent: Boolean(filePub) && normalizeTextKey(filePub) !== normalizeTextKey(onlinePub)
    });
  }

  // 5b. Date de parution (année)
  const fileYear = (it.input.publishYear ?? '').trim();
  const onlineYear = (it.matched.publishYear ?? '').trim();
  if (fileYear || onlineYear) {
    rows.push({
      key: 'publishYear',
      label: t('profile.importCompareFieldPublishYear'),
      fileDisplay: fileYear || t('profile.importCompareEmptyValue'),
      onlineDisplay: onlineYear || t('profile.importCompareEmptyValue'),
      fileAvailable: Boolean(fileYear),
      isDifferent: Boolean(fileYear) && normalizeTextKey(fileYear) !== normalizeTextKey(onlineYear)
    });
  }

  // 6. Intégrale
  if (it.input.isIntegral !== null || it.matched.isIntegral) {
    const fileInt = Boolean(it.input.isIntegral);
    const onlineInt = Boolean(it.matched.isIntegral);
    rows.push({
      key: 'integral',
      label: t('profile.importCompareFieldIntegral'),
      fileDisplay: fileInt ? t('profile.importCompareIntegralYes') : t('profile.importCompareIntegralNo'),
      onlineDisplay: onlineInt ? t('profile.importCompareIntegralYes') : t('profile.importCompareIntegralNo'),
      fileAvailable: it.input.isIntegral !== null,
      isDifferent: it.input.isIntegral !== null && fileInt !== onlineInt
    });
  }

  // 7. Couverture (uniquement si la fiche gauche possède une couverture perso distincte)
  if (props.leftCoverUrl && props.leftCoverKey && props.leftCoverUrl !== it.matched.coverUrl) {
    rows.push({
      key: 'cover',
      label: t('manualMatch.coverField'),
      fileDisplay: t('manualMatch.keepManualCover'),
      onlineDisplay: it.matched.coverUrl ? t('manualMatch.takeCatalogCover') : t('profile.importCompareEmptyValue'),
      fileAvailable: true,
      isDifferent: true,
      fileImageUrl: props.leftCoverUrl,
      onlineImageUrl: it.matched.coverUrl
    });
  }

  return rows;
});

const diffRows = computed(() => allRows.value.filter((r) => r.isDifferent));
const identicalRows = computed(() => allRows.value.filter((r) => !r.isDifferent));

const modalTitle = computed(() => {
  if (props.titleOverride) return props.titleOverride;
  return props.item ? t('profile.importCompareTitle', { row: props.item.rowNumber }) : '';
});

watch(
  () => [props.open, props.item?.rowNumber, props.item?.resolvedBookId, props.item?.resolvedIsbn13] as const,
  ([isOpen]) => {
    if (!isOpen) return;
    choices.value = {
      title: 'online',
      series: 'online',
      volume: 'online',
      authors: 'online',
      publisher: 'online',
      publishYear: props.item?.input.publishYear && !props.item?.matched?.publishYear ? 'file' : 'online',
      integral: 'online',
      cover: props.leftCoverKey && !props.item?.matched?.coverUrl ? 'file' : 'online'
    };
  },
  { immediate: true }
);

function selectAll(side: ChoiceSide): void {
  const next = { ...choices.value };
  for (const row of diffRows.value) {
    next[row.key] = side === 'file' && !row.fileAvailable ? 'online' : side;
  }
  choices.value = next;
}

function setFieldChoice(key: FieldKey, side: ChoiceSide): void {
  choices.value = { ...choices.value, [key]: side };
}

function handleSave(): void {
  const it = props.item;
  if (!it || !it.matched) return;

  const overrides: LibraryBookOverrides = {};

  for (const row of diffRows.value) {
    if (choices.value[row.key] !== 'file' || !row.fileAvailable) continue;

    if (row.key === 'title' && it.input.title?.trim()) {
      overrides.title = it.input.title.trim();
    } else if (row.key === 'series' && it.input.series?.trim()) {
      overrides.seriesName = it.input.series.trim();
    } else if (row.key === 'volume' && it.input.volumeNumber?.trim()) {
      const volNum = parseFileVolumeNumber(it.input.volumeNumber);
      if (volNum !== null) {
        overrides.volumeNumber = volNum;
        overrides.volumeLabel = String(volNum);
        overrides.sortOrder = volNum;
      } else {
        overrides.volumeLabel = it.input.volumeNumber.trim();
      }
    } else if (row.key === 'authors') {
      const list = parseFileAuthors(it.input.author);
      if (list.length > 0) overrides.authors = list;
    } else if (row.key === 'publisher' && it.input.publisher?.trim()) {
      overrides.publisher = it.input.publisher.trim();
    } else if (row.key === 'publishYear' && it.input.publishYear?.trim()) {
      overrides.publishYear = it.input.publishYear.trim();
    } else if (row.key === 'integral' && it.input.isIntegral !== null) {
      overrides.isIntegral = it.input.isIntegral;
      if (it.input.isIntegral && it.input.includedVolumes.length > 0) {
        overrides.includedVolumes = it.input.includedVolumes;
      }
    } else if (row.key === 'cover' && props.leftCoverKey) {
      overrides.coverKey = props.leftCoverKey;
    }
  }

  emit('save', {
    overrides,
    hasOverrides: Object.keys(overrides).length > 0
  });
}
</script>

<template>
  <BaseModal :open="open" :title="modalTitle" max-width="720px" @close="emit('close')">
    <div v-if="item && item.matched" class="ds-stack import-compare">
      <!-- En-tête livre + raccourcis -->
      <div class="import-compare__head">
        <div class="import-compare__cover-wrap">
          <img
            v-if="item.matched.coverUrl"
            :src="item.matched.coverUrl"
            :alt="item.matched.title"
            width="48"
            height="68"
            fetchpriority="low"
            class="import-compare__cover"
          />
          <span v-else class="import-compare__cover-placeholder" aria-hidden="true">
            <BookOpen :size="20" />
          </span>
        </div>

        <div class="import-compare__head-body">
          <p class="import-compare__subtitle">{{ subtitleOverride || t('profile.importCompareSubtitle') }}</p>
          <div class="ds-row import-compare__meta-row">
            <span v-if="progressLabel" class="ds-badge ds-badge--accent">{{ progressLabel }}</span>
            <span v-if="item.resolvedIsbn13" class="ds-badge">ISBN {{ item.resolvedIsbn13 }}</span>
            <span v-if="item.matched.mainCategory" class="ds-badge ds-badge--accent">
              {{ item.matched.mainCategory }}
            </span>
          </div>
        </div>
      </div>

      <!-- Barre de bascule rapide -->
      <div v-if="diffRows.length > 0" class="ds-row import-compare__quickbar">
        <button
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm"
          :disabled="busy"
          @click="selectAll('file')"
        >
          {{ effectiveTakeAllLeftLabel }}
        </button>
        <button
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm"
          :disabled="busy"
          @click="selectAll('online')"
        >
          {{ effectiveTakeAllRightLabel }}
        </button>
      </div>

      <!-- En-têtes de colonnes -->
      <div v-if="diffRows.length > 0" class="import-compare__col-headers" aria-hidden="true">
        <span>{{ effectiveLeftLabel }}</span>
        <span>{{ effectiveRightLabel }}</span>
      </div>

      <!-- Champs en divergence : choix côte à côte net (gardé) vs grisé (écarté) -->
      <div v-if="diffRows.length > 0" class="ds-stack--sm">
        <div
          v-for="row in diffRows"
          :key="row.key"
          class="import-compare__field"
          role="group"
          :aria-label="row.label"
        >
          <span class="import-compare__field-label">{{ row.label }}</span>
          <div class="import-compare__pair">
            <button
              type="button"
              class="compare-choice"
              :class="choices[row.key] === 'file' ? 'compare-choice--kept' : 'compare-choice--discarded'"
              :aria-pressed="choices[row.key] === 'file'"
              :disabled="busy || !row.fileAvailable"
              @click="setFieldChoice(row.key, 'file')"
            >
              <span class="compare-choice__top">
                <span class="compare-choice__origin">{{ effectiveLeftLabel }}</span>
                <span class="compare-choice__state">
                  <Check v-if="choices[row.key] === 'file'" :size="13" aria-hidden="true" />
                  <span>
                    {{
                      choices[row.key] === 'file'
                        ? t('profile.importCompareKeptBadge')
                        : t('profile.importCompareDiscardedBadge')
                    }}
                  </span>
                </span>
              </span>
              <span class="compare-choice__value">
                <img
                  v-if="row.fileImageUrl"
                  :src="row.fileImageUrl"
                  :alt="row.fileDisplay"
                  width="36"
                  height="52"
                  class="compare-choice__thumb"
                />
                <span>{{ row.fileDisplay }}</span>
              </span>
            </button>

            <button
              type="button"
              class="compare-choice"
              :class="choices[row.key] === 'online' ? 'compare-choice--kept' : 'compare-choice--discarded'"
              :aria-pressed="choices[row.key] === 'online'"
              :disabled="busy"
              @click="setFieldChoice(row.key, 'online')"
            >
              <span class="compare-choice__top">
                <span class="compare-choice__origin">{{ effectiveRightLabel }}</span>
                <span class="compare-choice__state">
                  <Check v-if="choices[row.key] === 'online'" :size="13" aria-hidden="true" />
                  <span>
                    {{
                      choices[row.key] === 'online'
                        ? t('profile.importCompareKeptBadge')
                        : t('profile.importCompareDiscardedBadge')
                    }}
                  </span>
                </span>
              </span>
              <span class="compare-choice__value">
                <img
                  v-if="row.onlineImageUrl"
                  :src="row.onlineImageUrl"
                  :alt="row.onlineDisplay"
                  width="36"
                  height="52"
                  class="compare-choice__thumb"
                />
                <span>{{ row.onlineDisplay }}</span>
              </span>
            </button>
          </div>
        </div>
      </div>

      <p v-else class="ds-text-muted import-compare__nodiff">
        {{ t('profile.importCompareNoDiffHint') }}
      </p>

      <!-- Champs déjà identiques (repliés par défaut pour limiter le bruit) -->
      <details v-if="identicalRows.length > 0" class="import-compare__identical">
        <summary class="import-compare__identical-summary">
          {{ t('profile.importCompareIdenticalSection', { count: identicalRows.length }) }}
        </summary>
        <dl class="import-compare__identical-list">
          <div v-for="row in identicalRows" :key="row.key" class="import-compare__identical-row">
            <dt>{{ row.label }}</dt>
            <dd>{{ row.onlineDisplay }}</dd>
          </div>
        </dl>
      </details>
      <!-- Actions alternatives en mode rattrapage de fiche manuelle -->
      <div v-if="isManualMatchMode" class="ds-row import-compare__alt-actions">
        <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" :disabled="busy" @click="emit('reject')">
          <XCircle :size="14" aria-hidden="true" />
          <span>{{ t('manualMatch.notRightBookBtn') }}</span>
        </button>
        <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" :disabled="busy" @click="emit('lookup')">
          <Search :size="14" aria-hidden="true" />
          <span>{{ t('manualMatch.lookupOtherBtn') }}</span>
        </button>
        <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" :disabled="busy" @click="emit('mute')">
          <BellOff :size="14" aria-hidden="true" />
          <span>{{ t('manualMatch.muteBtn') }}</span>
        </button>
      </div>
    </div>

    <template #footer>
      <div class="ds-row ds-row--between import-compare__footer">
        <router-link
          v-if="!isManualMatchMode && item?.resolvedBookId"
          :to="`/book/${encodeURIComponent(item.resolvedBookId)}/edit`"
          class="ds-btn ds-btn--ghost ds-btn--sm"
          @click="emit('close')"
        >
          <ExternalLink :size="14" aria-hidden="true" />
          <span>{{ t('profile.importCompareFullEditLink') }}</span>
        </router-link>
        <span v-else />

        <div class="ds-row">
          <button type="button" class="ds-btn ds-btn--ghost" :disabled="busy" @click="emit('close')">
            {{ effectiveCancelLabel }}
          </button>
          <button type="button" class="ds-btn ds-btn--primary" :disabled="busy" @click="handleSave">
            <Check :size="15" aria-hidden="true" />
            <span>{{ busy ? effectiveSavingLabel : effectiveSaveLabel }}</span>
          </button>
        </div>
      </div>
    </template>
  </BaseModal>
</template>

<style scoped>
.import-compare__head {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
}

.import-compare__cover-wrap {
  flex-shrink: 0;
}

.import-compare__cover {
  width: 48px;
  height: 68px;
  object-fit: cover;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  display: block;
}

.import-compare__cover-placeholder {
  width: 48px;
  height: 68px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.import-compare__head-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.import-compare__subtitle {
  margin: 0;
  font-size: 0.86rem;
  color: var(--text-secondary);
  line-height: 1.4;
}

.import-compare__meta-row {
  flex-wrap: wrap;
  gap: var(--space-1);
}

.import-compare__quickbar {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.import-compare__col-headers {
  display: none;
}

@media (min-width: 560px) {
  .import-compare__col-headers {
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

.import-compare__field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.import-compare__field-label {
  font-size: 0.8rem;
  font-weight: 700;
  color: var(--text-secondary);
}

.import-compare__pair {
  display: grid;
  grid-template-columns: 1fr;
  gap: var(--space-2);
}

@media (min-width: 560px) {
  .import-compare__pair {
    grid-template-columns: 1fr 1fr;
  }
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

/* Choix gardé : net, actif, encadré accent */
.compare-choice--kept {
  background: var(--bg-surface);
  border: 2px solid var(--accent);
  color: var(--text-primary);
  opacity: 1;
  box-shadow: var(--shadow-sm);
}

/* Choix écarté : grisé et atténué */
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

.compare-choice__origin {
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
  font-size: 0.92rem;
  font-weight: 600;
  line-height: 1.35;
  word-break: break-word;
}

.compare-choice--discarded .compare-choice__value {
  font-weight: 500;
}

.import-compare__nodiff {
  margin: 0;
  font-size: 0.88rem;
}

.import-compare__identical {
  border-top: 1px solid var(--border-subtle);
  padding-top: var(--space-2);
}

.import-compare__identical-summary {
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--text-muted);
  cursor: pointer;
}

.import-compare__identical-summary::-webkit-details-marker {
  display: none;
}

.import-compare__identical-summary::before {
  content: '▸';
  display: inline-block;
  transition: transform 0.15s ease;
}

.import-compare__identical[open] > .import-compare__identical-summary::before {
  transform: rotate(90deg);
}

.import-compare__identical-list {
  margin: var(--space-2) 0 0;
  display: grid;
  gap: 4px;
  font-size: 0.82rem;
}

.import-compare__identical-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  color: var(--text-secondary);
}

.import-compare__identical-row dt {
  font-weight: 600;
  color: var(--text-muted);
}

.import-compare__identical-row dd {
  margin: 0;
}

.compare-choice__thumb {
  width: 36px;
  height: 52px;
  object-fit: cover;
  border-radius: var(--radius-xs, 4px);
  border: 1px solid var(--border-subtle);
  flex-shrink: 0;
  vertical-align: middle;
  margin-right: var(--space-2);
}

.import-compare__alt-actions {
  flex-wrap: wrap;
  gap: var(--space-2);
  padding-top: var(--space-2);
  border-top: 1px solid var(--border-subtle);
}

.import-compare__footer {
  width: 100%;
  flex-wrap: wrap;
  gap: var(--space-2);
}
</style>

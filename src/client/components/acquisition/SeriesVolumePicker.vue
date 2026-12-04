<!-- src/client/components/acquisition/SeriesVolumePicker.vue -->
<!-- Sélecteur de série unifié (DRY) partagé entre Dictée vocale IA, Recherche manuelle et Photo IA :
     1. Si plusieurs découpages éditoriaux existent : cartes radio (bordure constante 2px sans saut de mise en page,
        miniature couverture, nb tomes, pagination médiane, liste complète dépliable <details>).
     2. Si un seul découpage existe : en-tête sobre direct sans sélecteur d'édition superflu.
     3. Grille visuelle de miniatures couvertures par tome : couleur nette si sélectionné, grisé si désélectionné,
        badges discrets « Possédé » / « Souhaité » et bouton Tout cocher / Tout décocher. -->
<script setup lang="ts">
import { computed, ref } from 'vue';
import { AlertTriangle, BookOpen, Check } from '@lucide/vue';
import type { VoiceSeriesOption, VoiceSeriesVolumeOption } from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

export interface SeriesPickerBadge {
  label: string;
  variant?: 'default' | 'accent' | 'owned';
}

const props = withDefaults(
  defineProps<{
    idPrefix: string;
    titleFallback: string;
    seriesOptions: VoiceSeriesOption[];
    selectedOptionId: string | null;
    selectedVolumes: string[];
    detectedVolumes?: string[];
    badges?: SeriesPickerBadge[];
    subtitleHint?: string | null;
    warningMessage?: string | null;
    ignored?: boolean;
    canIgnore?: boolean;
    disabled?: boolean;
    requestedEditionHint?: boolean;
  }>(),
  {
    detectedVolumes: () => [],
    badges: () => [],
    subtitleHint: null,
    warningMessage: null,
    ignored: false,
    canIgnore: false,
    disabled: false,
    requestedEditionHint: false
  }
);

const emit = defineEmits<{
  (e: 'select-option', optionId: string): void;
  (e: 'update:selected-volumes', volumes: string[]): void;
  (e: 'toggle-ignore'): void;
}>();

const failedCoverUrls = ref<Record<string, boolean>>({});
const activeVolumeHint = ref<string>('');

const activeOption = computed<VoiceSeriesOption | null>(() => {
  if (props.seriesOptions.length === 0) return null;
  return props.seriesOptions.find((o) => o.id === props.selectedOptionId) ?? props.seriesOptions[0] ?? null;
});

const selectedSet = computed(() => new Set(props.selectedVolumes));
const detectedSet = computed(() => new Set(props.detectedVolumes ?? []));

function formatSeriesSourceLabel(source: VoiceSeriesOption['source']): string {
  if (source === 'local') return t('scan.voice.seriesEditionSourceLocal');
  if (source === 'wikidata') return t('scan.voice.seriesEditionSourceWikidata');
  return t('scan.voice.seriesEditionSourceBnf');
}

function formatSeriesOptionMeta(opt: VoiceSeriesOption): string {
  const parts: string[] = [];
  if (opt.publisher) parts.push(opt.publisher);
  const col =
    opt.collectionName ||
    (opt.editionSignature && opt.editionSignature !== opt.publisher ? opt.editionSignature : null);
  if (col && col.toLowerCase() !== (opt.publisher || '').toLowerCase()) {
    parts.push(col);
  }
  parts.push(t('scan.voice.seriesEditionVolumesBadge', { count: opt.volumes.length }));
  if (opt.medianPageCount && opt.medianPageCount > 0) {
    parts.push(t('scan.voice.seriesEditionPagesApprox', { pages: Math.round(opt.medianPageCount) }));
  }
  parts.push(formatSeriesSourceLabel(opt.source));
  return parts.join(' · ');
}

function resolveVolumeCoverSrc(
  vol: VoiceSeriesVolumeOption,
  opt: VoiceSeriesOption | null = activeOption.value
): string | null {
  if (vol.coverUrl?.startsWith('/api/covers/')) return vol.coverUrl;
  const seriesName = opt?.canonicalName?.trim() || '';
  const primaryAuthor = opt?.authors?.[0]?.trim() || '';
  const distinctiveTitle = isDistinctiveVolTitle(vol, seriesName) ? vol.title.trim() : '';

  if (vol.isbn13) {
    const params = new URLSearchParams();
    if (vol.fallbackIsbns && vol.fallbackIsbns.length > 0) {
      params.set('alt', vol.fallbackIsbns.slice(0, 3).join(','));
    }
    if (distinctiveTitle) {
      params.set('title', distinctiveTitle);
      if (seriesName) params.set('series', seriesName);
      if (primaryAuthor) params.set('author', primaryAuthor);
    }
    const qs = params.toString();
    return `/api/covers/preview/${encodeURIComponent(vol.isbn13)}${qs ? `?${qs}` : ''}`;
  }

  if (vol.coverUrl) return vol.coverUrl;

  if (distinctiveTitle) {
    const params = new URLSearchParams({ title: distinctiveTitle });
    if (seriesName) params.set('series', seriesName);
    if (primaryAuthor) params.set('author', primaryAuthor);
    return `/api/covers/preview-by-title?${params.toString()}`;
  }

  return null;
}

function resolveSeriesOptionCoverSrc(opt: VoiceSeriesOption | null): string | null {
  if (!opt) return null;
  if (opt.coverUrl?.startsWith('/api/covers/')) return opt.coverUrl;
  const repLocal = opt.volumes.find((v) => !v.isHorsSerie && v.coverUrl?.startsWith('/api/covers/'));
  if (repLocal?.coverUrl) return repLocal.coverUrl;
  const repVol =
    opt.volumes.find((v) => !v.isHorsSerie && Boolean(v.isbn13)) ??
    opt.volumes.find((v) => Boolean(v.isbn13)) ??
    opt.volumes.find((v) => !v.isHorsSerie && isDistinctiveVolTitle(v, opt.canonicalName)) ??
    null;
  if (repVol) return resolveVolumeCoverSrc(repVol, opt);
  return opt.coverUrl ?? null;
}

function isCoverVisible(url: string | null): boolean {
  return Boolean(url && !failedCoverUrls.value[url]);
}

function markCoverFailed(url: string | null): void {
  if (!url || failedCoverUrls.value[url]) return;
  failedCoverUrls.value = { ...failedCoverUrls.value, [url]: true };
}

function isDistinctiveVolTitle(vol: VoiceSeriesVolumeOption, seriesName: string): boolean {
  const cleanT = vol.title.trim().toLowerCase();
  const normSeries = seriesName.trim().toLowerCase();
  if (!cleanT || cleanT === normSeries) return false;
  if (
    normSeries &&
    new RegExp(
      `^${normSeries.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(?:[-–—:,]|tome|vol\\.?|t\\.?)?\\s*\\d*$`,
      'i'
    ).test(cleanT)
  ) {
    return false;
  }
  return !/^(?:tome|vol\.?|volume|t\.?|n°|#)?\s*\d+$/i.test(cleanT);
}

function handleSelectOption(optionId: string): void {
  if (props.disabled || !optionId || optionId === props.selectedOptionId) return;
  activeVolumeHint.value = '';
  emit('select-option', optionId);
}

function toggleVolume(vol: VoiceSeriesVolumeOption): void {
  if (props.disabled) return;
  activeVolumeHint.value = t('scan.voice.volumeTooltip', { vol: vol.volumeLabel, title: vol.title });
  const next = new Set(props.selectedVolumes);
  if (next.has(vol.volumeLabel)) next.delete(vol.volumeLabel);
  else next.add(vol.volumeLabel);
  emit('update:selected-volumes', Array.from(next));
}

function selectAllVolumes(): void {
  if (props.disabled || !activeOption.value) return;
  const all = activeOption.value.volumes.filter((v) => !v.isHorsSerie).map((v) => v.volumeLabel);
  emit('update:selected-volumes', all);
}

function unselectAllVolumes(): void {
  if (props.disabled) return;
  emit('update:selected-volumes', []);
}
</script>

<template>
  <article
    class="ds-card ds-stack svp-card"
    :class="{ 'svp-card--ignored': ignored }"
  >
    <!-- En-tête de la série -->
    <header class="ds-row ds-row--between svp-head">
      <div class="svp-head-left">
        <div v-if="seriesOptions.length === 1" class="svp-head-cover">
          <img
            v-if="isCoverVisible(resolveSeriesOptionCoverSrc(activeOption))"
            :src="resolveSeriesOptionCoverSrc(activeOption)!"
            :alt="t('scan.voice.seriesCoverAlt', { title: activeOption?.canonicalName || titleFallback })"
            width="48"
            height="68"
            loading="lazy"
            class="svp-head-cover-img"
            @error="markCoverFailed(resolveSeriesOptionCoverSrc(activeOption))"
          />
          <span v-else class="svp-head-cover-fallback" aria-hidden="true">
            <BookOpen :size="18" />
          </span>
        </div>

        <div class="svp-title-block">
          <div class="ds-row svp-badges-row">
            <strong>{{ activeOption?.canonicalName || titleFallback }}</strong>
            <span
              v-for="(badge, idx) in badges"
              :key="idx"
              class="ds-badge"
              :class="{
                'ds-badge--accent': badge.variant === 'accent',
                'ds-badge--owned': badge.variant === 'owned'
              }"
            >
              {{ badge.label }}
            </span>
            <span v-if="ignored" class="ds-badge">{{ t('scan.voice.ignoredBadge') }}</span>
          </div>

          <p
            v-if="activeOption?.authors.length"
            class="ds-text-muted svp-meta svp-meta--truncate"
            :title="activeOption.authors.join(', ')"
          >
            {{
              activeOption.authors.length > 2
                ? `${activeOption.authors.slice(0, 2).join(', ')}, …`
                : activeOption.authors.join(', ')
            }}
          </p>
          <p v-if="seriesOptions.length === 1 && activeOption" class="ds-text-muted svp-meta">
            {{ formatSeriesOptionMeta(activeOption) }}
          </p>
          <p v-if="subtitleHint && !ignored" class="ds-text-muted svp-hint">
            {{ subtitleHint }}
          </p>
        </div>
      </div>

      <div class="ds-row svp-head-actions">
        <slot name="header-actions" />
        <button
          v-if="canIgnore"
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm"
          :disabled="disabled"
          @click="emit('toggle-ignore')"
        >
          {{ ignored ? t('scan.voice.restoreBtn') : t('scan.voice.ignoreBtn') }}
        </button>
      </div>
    </header>

    <template v-if="!ignored">
      <p v-if="seriesOptions.length === 0" class="ds-text-muted">
        {{ t('scan.voice.seriesUnresolvedHint') }}
      </p>

      <template v-else>
        <!-- Avertissement si l'édition/collection demandée n'a pas pu être confirmée -->
        <p v-if="warningMessage" class="svp-warning" role="status" aria-live="polite">
          <AlertTriangle :size="15" aria-hidden="true" />
          <span>{{ warningMessage }}</span>
        </p>

        <!-- Étape 1 : Sélecteur comparatif UNIQUEMENT s'il existe plusieurs découpages éditoriaux distincts -->
        <fieldset v-if="seriesOptions.length > 1" class="svp-edition-fieldset">
          <legend class="svp-edition-legend">
            {{ t('scan.voice.seriesMultiEditionLegend') }}
          </legend>
          <div class="svp-edition-grid">
            <div
              v-for="opt in seriesOptions"
              :key="opt.id"
              class="svp-edition-card"
              :class="{ 'is-selected': activeOption?.id === opt.id }"
            >
              <div class="svp-edition-main">
                <input
                  :id="`${idPrefix}-opt-${opt.id}`"
                  type="radio"
                  class="svp-edition-radio"
                  :name="`${idPrefix}-series-opt`"
                  :value="opt.id"
                  :checked="activeOption?.id === opt.id"
                  :disabled="disabled"
                  @change="handleSelectOption(opt.id)"
                />
                <label :for="`${idPrefix}-opt-${opt.id}`" class="svp-edition-label">
                  <span class="svp-edition-thumb-wrap">
                    <img
                      v-if="isCoverVisible(resolveSeriesOptionCoverSrc(opt))"
                      :src="resolveSeriesOptionCoverSrc(opt)!"
                      :alt="t('scan.voice.seriesCoverAlt', { title: opt.canonicalName })"
                      width="52"
                      height="74"
                      loading="lazy"
                      class="svp-edition-thumb"
                      @error="markCoverFailed(resolveSeriesOptionCoverSrc(opt))"
                    />
                    <span v-else class="svp-edition-thumb-fallback" aria-hidden="true">
                      <BookOpen :size="18" />
                    </span>
                  </span>

                  <span class="svp-edition-body">
                    <span class="svp-edition-head">
                      <strong class="svp-edition-name">{{ opt.canonicalName }}</strong>
                      <span v-if="opt.mediaLabel" class="ds-badge">{{ opt.mediaLabel }}</span>
                      <span v-if="opt.isIntegralGroup" class="ds-badge ds-badge--accent">
                        {{ t('scan.voice.seriesEditionIntegralBadge') }}
                      </span>
                      <span
                        v-if="opt.matchesRequestedEdition && requestedEditionHint"
                        class="ds-badge ds-badge--owned"
                      >
                        {{ t('scan.voice.seriesEditionMatchBadge') }}
                      </span>
                    </span>
                    <span class="svp-edition-meta">{{ formatSeriesOptionMeta(opt) }}</span>
                    <span v-if="opt.sampleTitles && opt.sampleTitles.length > 0" class="svp-edition-samples">
                      {{ opt.sampleTitles.join(' · ') }}
                    </span>
                  </span>
                </label>
              </div>

              <details v-if="opt.volumes.length > 0" class="svp-edition-volumes">
                <summary class="svp-edition-volumes-summary">
                  {{ t('scan.voice.seriesExpandVolumesBtn', { count: opt.volumes.length }) }}
                </summary>
                <ol class="svp-edition-volumes-list">
                  <li v-for="v in opt.volumes" :key="`${opt.id}-list-${v.volumeLabel}`">
                    <span class="svp-edition-volumes-num">{{ v.volumeLabel }}</span>
                    <span class="svp-edition-volumes-title">{{ v.title }}</span>
                  </li>
                </ol>
              </details>
            </div>
          </div>
        </fieldset>

        <!-- Liste complète dépliable même lorsqu'un seul découpage est présent -->
        <details
          v-else-if="activeOption && activeOption.volumes.length > 0"
          class="svp-edition-volumes svp-edition-volumes--standalone"
        >
          <summary class="svp-edition-volumes-summary">
            {{ t('scan.voice.seriesExpandVolumesBtn', { count: activeOption.volumes.length }) }}
          </summary>
          <ol class="svp-edition-volumes-list">
            <li v-for="v in activeOption.volumes" :key="`${idPrefix}-single-list-${v.volumeLabel}`">
              <span class="svp-edition-volumes-num">{{ v.volumeLabel }}</span>
              <span class="svp-edition-volumes-title">{{ v.title }}</span>
            </li>
          </ol>
        </details>

        <!-- Étape 2 : Barre Tout cocher / Tout décocher + grille visuelle de couvertures par tome -->
        <div class="ds-row ds-row--between svp-toolbar">
          <span class="svp-volume-count">
            {{
              t('scan.voice.volumeLegendTitle', {
                selected: selectedVolumes.length,
                total: activeOption?.volumes.length ?? 0
              })
            }}
          </span>
          <div class="ds-row">
            <button
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--sm"
              :disabled="disabled"
              @click="selectAllVolumes"
            >
              {{ t('scan.voice.seriesSelectAllBtn') }}
            </button>
            <button
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--sm"
              :disabled="disabled"
              @click="unselectAllVolumes"
            >
              {{ t('scan.voice.seriesUnselectAllBtn') }}
            </button>
          </div>
        </div>

        <div
          class="svp-volume-cover-grid"
          role="group"
          :aria-label="activeOption?.canonicalName || titleFallback"
        >
          <button
            v-for="vol in activeOption?.volumes ?? []"
            :key="`${idPrefix}-${activeOption?.id ?? 'opt'}-${vol.volumeLabel}`"
            type="button"
            class="svp-vol-card"
            :class="{
              'svp-vol-card--selected': selectedSet.has(vol.volumeLabel),
              'svp-vol-card--owned': vol.alreadyStatus === 'owned',
              'svp-vol-card--detected': detectedSet.has(vol.volumeLabel)
            }"
            :aria-pressed="selectedSet.has(vol.volumeLabel)"
            :disabled="disabled"
            :title="t('scan.voice.volumeTooltip', { vol: vol.volumeLabel, title: vol.title })"
            @click="toggleVolume(vol)"
          >
            <span class="svp-vol-cover-frame">
              <img
                v-if="isCoverVisible(resolveVolumeCoverSrc(vol))"
                :src="resolveVolumeCoverSrc(vol)!"
                :alt="t('scan.voice.volumeCoverAlt', { vol: vol.volumeLabel, title: vol.title })"
                width="80"
                height="120"
                loading="lazy"
                class="svp-vol-cover-img"
                @error="markCoverFailed(resolveVolumeCoverSrc(vol))"
              />
              <span v-else class="svp-vol-cover-fallback" aria-hidden="true">
                <BookOpen :size="18" />
                <span class="svp-vol-cover-fallback-title">
                  {{
                    isDistinctiveVolTitle(vol, activeOption?.canonicalName || '')
                      ? vol.title
                      : activeOption?.canonicalName || ''
                  }}
                </span>
              </span>

              <span class="svp-vol-num-badge">{{ vol.volumeLabel }}</span>
              <span v-if="selectedSet.has(vol.volumeLabel)" class="svp-vol-check-badge" aria-hidden="true">
                <Check :size="12" :stroke-width="2.6" />
              </span>
              <span
                v-if="vol.alreadyStatus === 'owned'"
                class="svp-vol-status-pill svp-vol-status-pill--owned"
              >
                {{ t('scan.seriesPickerOwnedPill') }}
              </span>
              <span
                v-else-if="vol.alreadyStatus === 'wish'"
                class="svp-vol-status-pill svp-vol-status-pill--wish"
              >
                {{ t('scan.seriesPickerWishPill') }}
              </span>
              <span
                v-else-if="detectedSet.has(vol.volumeLabel)"
                class="svp-vol-status-pill svp-vol-status-pill--detected"
              >
                {{ t('scan.seriesPickerDetectedPill') }}
              </span>
            </span>

            <span
              v-if="isDistinctiveVolTitle(vol, activeOption?.canonicalName || '')"
              class="svp-vol-card-caption"
            >
              {{ vol.title }}
            </span>
          </button>
        </div>

        <p v-if="activeVolumeHint" class="ds-text-muted svp-vol-caption">
          {{ activeVolumeHint }}
        </p>

        <footer v-if="$slots.footer" class="svp-footer">
          <slot name="footer" />
        </footer>
      </template>
    </template>
  </article>
</template>

<style scoped>
.svp-card--ignored {
  opacity: 0.58;
}

.svp-head {
  align-items: flex-start;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.svp-head-left {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  min-width: 0;
  flex: 1;
}

.svp-head-actions {
  flex-wrap: wrap;
  gap: var(--space-1);
}

.svp-badges-row {
  flex-wrap: wrap;
  gap: 6px;
}

.svp-head-cover {
  flex-shrink: 0;
}

.svp-head-cover-img,
.svp-head-cover-fallback {
  width: 48px;
  height: 68px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  display: flex;
  align-items: center;
  justify-content: center;
}

.svp-head-cover-img {
  object-fit: cover;
}

.svp-head-cover-fallback {
  background: var(--bg-elevated);
  color: var(--text-muted);
}

.svp-title-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.svp-meta,
.svp-hint {
  margin: 0;
  font-size: 0.84rem;
}

.svp-meta--truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.svp-hint {
  line-height: 1.38;
}

.svp-warning {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background: var(--status-wish-bg);
  color: var(--status-wish-text);
  font-size: 0.84rem;
  line-height: 1.4;
}

.svp-edition-fieldset {
  margin: 0;
  padding: 0;
  border: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.svp-edition-legend {
  padding: 0;
  margin-bottom: var(--space-1);
  font-size: 0.84rem;
  font-weight: 600;
  color: var(--text-secondary);
}

.svp-edition-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: var(--space-2);
}

/* Bordure constante de 2px pour éviter tout décalage de mise en page à la sélection */
.svp-edition-card {
  --ed-bg: var(--bg-subtle);
  --ed-border: var(--border-strong);
  position: relative;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  border: 2px solid var(--ed-border);
  background: var(--ed-bg);
  transition: background-color 0.14s ease, border-color 0.14s ease;
}

.svp-edition-card:has(.svp-edition-radio:checked) {
  --ed-bg: var(--accent-soft);
  --ed-border: var(--accent);
}

@supports not selector(:has(*)) {
  .svp-edition-card.is-selected {
    --ed-bg: var(--accent-soft);
    --ed-border: var(--accent);
  }
}

.svp-edition-card:has(.svp-edition-radio:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.svp-edition-main {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
}

.svp-edition-radio {
  margin-top: 3px;
  accent-color: var(--accent);
  flex-shrink: 0;
  min-inline-size: 18px;
  min-block-size: 18px;
  cursor: pointer;
}

.svp-edition-label {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  flex: 1;
  min-width: 0;
  cursor: pointer;
}

.svp-edition-thumb-wrap {
  flex-shrink: 0;
}

.svp-edition-thumb,
.svp-edition-thumb-fallback {
  width: 52px;
  height: 74px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  display: flex;
  align-items: center;
  justify-content: center;
}

.svp-edition-thumb {
  object-fit: cover;
  display: block;
}

.svp-edition-thumb-fallback {
  background: var(--bg-elevated);
  color: var(--text-muted);
}

.svp-edition-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex: 1;
  min-width: 0;
}

.svp-edition-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.svp-edition-name {
  font-size: 0.9rem;
  color: var(--text-primary);
}

.svp-edition-meta {
  font-size: 0.8rem;
  color: var(--text-secondary);
}

.svp-edition-samples {
  font-size: 0.78rem;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.svp-edition-volumes {
  border-top: 1px solid var(--border-subtle);
  padding-top: 6px;
}

.svp-edition-volumes--standalone {
  border-top: 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
}

.svp-edition-volumes-summary {
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.78rem;
  font-weight: 600;
  color: var(--accent);
  cursor: pointer;
  user-select: none;
}

.svp-edition-volumes-summary::-webkit-details-marker {
  display: none;
}

.svp-edition-volumes-summary::before {
  content: '▸';
  display: inline-block;
  font-size: 0.76rem;
}

.svp-edition-volumes[open] > .svp-edition-volumes-summary::before {
  rotate: 90deg;
}

@media (prefers-reduced-motion: no-preference) {
  .svp-edition-volumes-summary::before {
    transition: rotate 0.16s ease;
  }

  .svp-edition-volumes::details-content {
    interpolate-size: allow-keywords;
    overflow: clip;
    contain: layout;
    transition: block-size 0.22s ease, content-visibility 0.22s ease;
    transition-behavior: allow-discrete;
  }

  .svp-edition-volumes:not([open])::details-content {
    block-size: 0;
  }
}

.svp-edition-volumes-list {
  margin: var(--space-2) 0 0;
  padding: 0;
  list-style: none;
  max-height: 200px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 0.78rem;
  color: var(--text-secondary);
}

.svp-edition-volumes-list li {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.svp-edition-volumes-num {
  font-weight: 700;
  color: var(--text-primary);
  min-width: 24px;
  flex-shrink: 0;
}

.svp-edition-volumes-title {
  min-width: 0;
  word-break: break-word;
}

.svp-toolbar {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.svp-volume-count {
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--text-secondary);
}

.svp-volume-cover-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(76px, 1fr));
  gap: var(--space-2);
}

@media (min-width: 640px) {
  .svp-volume-cover-grid {
    grid-template-columns: repeat(auto-fill, minmax(88px, 1fr));
  }
}

.svp-vol-card {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
  text-align: left;
  min-width: 0;
  transition: opacity 0.14s ease, filter 0.14s ease;
}

.svp-vol-card:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}

.svp-vol-card:not(.svp-vol-card--selected) {
  filter: grayscale(100%);
  opacity: 0.44;
}

.svp-vol-card:not(.svp-vol-card--selected):hover {
  opacity: 0.8;
}

.svp-vol-card--selected {
  filter: none;
  opacity: 1;
}

.svp-vol-cover-frame {
  position: relative;
  display: block;
  width: 100%;
  aspect-ratio: 2 / 3;
  border-radius: var(--radius-sm);
  overflow: hidden;
  border: 2px solid var(--border-subtle);
  background: var(--bg-elevated);
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}

.svp-vol-card--selected .svp-vol-cover-frame {
  border-color: var(--accent);
  box-shadow: var(--shadow-sm);
}

.svp-vol-card--owned:not(.svp-vol-card--selected) .svp-vol-cover-frame {
  border-color: var(--status-owned-text);
}

.svp-vol-cover-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.svp-vol-cover-fallback {
  width: 100%;
  height: 100%;
  padding: 26px 6px 8px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  color: var(--text-muted);
  text-align: center;
}

.svp-vol-cover-fallback-title {
  font-size: 0.68rem;
  line-height: 1.2;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.svp-vol-num-badge {
  position: absolute;
  top: 4px;
  left: 4px;
  max-width: calc(100% - 28px);
  padding: 2px 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-surface);
  border: 1px solid var(--border-strong);
  color: var(--text-primary);
  font-size: 0.72rem;
  font-weight: 800;
  line-height: 1.15;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  box-shadow: var(--shadow-sm);
}

.svp-vol-card--selected .svp-vol-num-badge {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-contrast);
}

.svp-vol-check-badge {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-pill);
  background: var(--accent);
  color: var(--accent-contrast);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-shadow: var(--shadow-sm);
}

.svp-vol-status-pill {
  position: absolute;
  left: 4px;
  right: 4px;
  bottom: 4px;
  padding: 2px 5px;
  border-radius: var(--radius-sm);
  font-size: 0.64rem;
  font-weight: 700;
  text-align: center;
  line-height: 1.2;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.svp-vol-status-pill--owned {
  background: var(--status-owned-bg);
  color: var(--status-owned-text);
}

.svp-vol-status-pill--wish {
  background: var(--status-wish-bg);
  color: var(--status-wish-text);
}

.svp-vol-status-pill--detected {
  background: var(--accent);
  color: var(--accent-contrast);
}

.svp-vol-card-caption {
  font-size: 0.72rem;
  line-height: 1.25;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.svp-vol-card--selected .svp-vol-card-caption {
  color: var(--text-primary);
}

.svp-vol-caption {
  margin: 0;
  font-size: 0.82rem;
}

.svp-footer {
  border-top: 1px solid var(--border-subtle);
  padding-top: var(--space-2);
}
</style>

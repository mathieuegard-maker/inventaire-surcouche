<!-- src/client/views/BookDetailView.vue -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  FolderTree,
  Image,
  Layers,
  Link2,
  Pencil,
  RotateCcw,
  Star,
  Unlink
} from '@lucide/vue';
import BaseModal from '../components/base/BaseModal.vue';
import HelpTooltip from '../components/base/HelpTooltip.vue';
import BookActions from '../components/books/BookActions.vue';
import IntegralFields from '../components/books/IntegralFields.vue';
import CoverChangeModal from '../components/modals/CoverChangeModal.vue';
import SeriesAttachModal from '../components/modals/SeriesAttachModal.vue';
import ShelfCascadeSelect from '../components/shelves/ShelfCascadeSelect.vue';
import { useLibraryStore, type BookSeriesContext } from '../stores/library.store';
import { useScanStore } from '../stores/scan.store';
import { useUiStore } from '../stores/ui.store';
import { apiRequest } from '../api/client';
import { getErrorMessage } from '../utils/error.util';
import { formatIncludedVolumeNumbers, formatIntegralRangeLabel } from '../../shared/bibliographic/integral.util';
import { normalizeTextKey } from '../../shared/bibliographic/text-normalize.util';
import type { BookView, ReadingStatus } from '../../shared/types/domain.types';
import { t } from '../../shared/locales';

const route = useRoute();
const router = useRouter();
const libraryStore = useLibraryStore();
const scanStore = useScanStore();
const uiStore = useUiStore();

const bookShelfPath = computed(() => libraryStore.getShelfPath(book.value?.shelfId));
const draftShelfId = ref<string | null>(null);
const propagateShelfToSeries = ref(false);

function handleSimpleScanStatusSaved(status: 'owned' | 'wish'): void {
  const b = book.value;
  if (!b) return;
  const from = route.query.from;
  const confirmMsg = t(
    status === 'wish' ? 'scan.commitSuccessBannerSingleWish' : 'scan.commitSuccessBannerSingleOwned',
    { title: b.title }
  );
  if (from === 'simple-scan') {
    scanStore.recordRecentSearchHistory({
      source: 'simple',
      action: status,
      title: b.title,
      count: 1,
      bookId: b.id,
      isbn13: b.primaryIsbn13 ?? null,
      coverUrl: b.coverUrl
    });
    scanStore.setCommitBanner(confirmMsg, status);
    uiStore.pushToast(confirmMsg, 'success');
    void router.push({ path: '/scan', query: { tab: 'simple' } });
  } else if (from === 'search') {
    scanStore.recordRecentSearchHistory({
      source: 'search',
      action: status,
      title: b.title,
      count: 1,
      bookId: b.id,
      isbn13: b.primaryIsbn13 ?? null,
      coverUrl: b.coverUrl
    });
    uiStore.pushToast(confirmMsg, 'success');
  }
}

const loading = ref(true);
const book = ref<BookView | null>(null);
const seriesContext = ref<BookSeriesContext | null>(null);
const moreActionsOpen = ref(false);
const descExpanded = ref(false);
let loadSeq = 0;

// Bloc Lecture individuelle (strictement user_id)
const readingStatus = ref<ReadingStatus>('none');
const readingRating = ref(0);
const readingNotes = ref('');
const savingReading = ref(false);

// Modale Intégrale rapide
const integralModalOpen = ref(false);
const draftIsIntegral = ref(false);
const draftIncludedVolumes = ref<string[]>([]);
const integralModalMode = ref<'create_separate' | 'convert_self'>('create_separate');
const savingOverrides = ref(false);

// Modales secondaires & confirmations
const resetModalOpen = ref(false);
const excludeModalOpen = ref(false);
const attachModalOpen = ref(false);
const coverModalOpen = ref(false);

const readingOptions = computed<Array<{ value: ReadingStatus; label: string }>>(() => [
  { value: 'none', label: t('book.readingNone') },
  { value: 'to_read', label: t('book.readingToRead') },
  { value: 'reading', label: t('book.readingInProgress') },
  { value: 'read', label: t('book.readingRead') },
  { value: 'abandoned', label: t('book.readingAbandoned') }
]);

// Genres cliquables : catégorie principale distincte + genres secondaires dédupliqués
const displaySecondaryGenres = computed(() => {
  if (!book.value) return [];
  const mainKey = (book.value.mainCategory ?? '').trim().toLowerCase();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const g of book.value.genres ?? []) {
    const clean = (g ?? '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (key === mainKey || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
});

const hasDetailedCreators = computed(() => {
  const b = book.value;
  if (!b) return false;
  return b.scriptwriters.length > 0 || b.illustrators.length > 0 || (b.colorists?.length ?? 0) > 0;
});

const remainingAuthors = computed(() => {
  const b = book.value;
  if (!b || !hasDetailedCreators.value) return [];
  const categorized = new Set<string>();
  for (const name of [...b.scriptwriters, ...b.illustrators, ...(b.colorists ?? [])]) {
    const key = normalizeTextKey(name);
    if (key) categorized.add(key);
  }
  return b.authors.filter((name) => {
    const key = normalizeTextKey(name);
    return key && !categorized.has(key);
  });
});

// Navigation contextuelle ‹ / › : suit l'ordre de la liste d'origine si présente, sinon les tomes de la série
const contextualNav = computed<{
  prevBookId: string | null;
  nextBookId: string | null;
  active: boolean;
}>(() => {
  const currentId = book.value?.id;
  if (!currentId) return { prevBookId: null, nextBookId: null, active: false };
  const list = libraryStore.navBookIds;
  const idx = list.indexOf(currentId);
  if (idx >= 0 && list.length > 1) {
    return {
      prevBookId: idx > 0 ? list[idx - 1] : null,
      nextBookId: idx < list.length - 1 ? list[idx + 1] : null,
      active: true
    };
  }
  if (seriesContext.value && seriesContext.value.totalVolumes > 1) {
    return {
      prevBookId: seriesContext.value.prevBookId,
      nextBookId: seriesContext.value.nextBookId,
      active: true
    };
  }
  return { prevBookId: null, nextBookId: null, active: false };
});

const isLongDescription = computed(() => {
  const desc = book.value?.description ?? '';
  return desc.length > 200 || desc.split('\n').length > 4;
});

const relatedOwnershipBanner = computed<{
  bannerClass: string;
  message: string;
  linkTo: string | null;
  linkLabel: string;
} | null>(() => {
  const b = book.value;
  if (!b || b.ownershipStatus === 'owned' || b.ownedViaIntegral) return null;
  const rel = b.relatedOwnership;

  if (rel?.kind === 'integral_volumes_owned') {
    const includedLabel =
      formatIncludedVolumeNumbers(rel.includedVolumes ?? b.includedVolumes ?? []) ||
      (rel.includedVolumes ?? b.includedVolumes ?? []).join(', ');
    const ownedLabel = formatIncludedVolumeNumbers(rel.ownedVolumes ?? []) || (rel.ownedVolumes ?? []).join(', ');
    const missingLabel =
      formatIncludedVolumeNumbers(rel.missingVolumes ?? []) || (rel.missingVolumes ?? []).join(', ');
    if (rel.isFullyCovered) {
      return {
        bannerClass: 'ds-banner--success',
        message: t('book.relatedIntegralAllOwnedBanner', { included: includedLabel || ownedLabel }),
        linkTo: b.seriesId ? `/series/${encodeURIComponent(b.seriesId)}` : null,
        linkLabel: t('book.openRelatedSeriesBtn')
      };
    }
    return {
      bannerClass: 'ds-banner--warning',
      message: t('book.relatedIntegralPartialBanner', {
        included: includedLabel || ownedLabel,
        owned: ownedLabel,
        missing: missingLabel || '?'
      }),
      linkTo: b.seriesId ? `/series/${encodeURIComponent(b.seriesId)}` : null,
      linkLabel: t('book.openRelatedSeriesBtn')
    };
  }

  if (!rel && b.isIntegral && b.includedVolumes.length > 0) {
    const includedLabel = formatIncludedVolumeNumbers(b.includedVolumes) || b.includedVolumes.join(', ');
    return {
      bannerClass: 'ds-banner--info',
      message: t('book.relatedIntegralNoneBanner', { included: includedLabel }),
      linkTo: b.seriesId ? `/series/${encodeURIComponent(b.seriesId)}` : null,
      linkLabel: t('book.openRelatedSeriesBtn')
    };
  }

  if (!rel) return null;

  if (rel.kind === 'same_volume_other_edition') {
    return {
      bannerClass: 'ds-banner--warning',
      message: t('book.relatedSameVolumeBanner', {
        volume: rel.matchedVolumeLabel || '?',
        title: rel.matchedBookTitle || ''
      }),
      linkTo: rel.matchedBookId ? `/book/${encodeURIComponent(rel.matchedBookId)}` : null,
      linkLabel: t('book.openOwnedMatchBtn')
    };
  }

  if (rel.kind === 'other_edition_in_franchise') {
    return {
      bannerClass: 'ds-banner--warning',
      message: t('book.relatedOtherCutBanner', {
        count: rel.ownedCountInRelatedSeries ?? 0,
        series: rel.relatedSeriesName || b.seriesName || ''
      }),
      linkTo: rel.relatedSeriesId ? `/series/${encodeURIComponent(rel.relatedSeriesId)}` : null,
      linkLabel: t('book.openRelatedSeriesBtn')
    };
  }

  return null;
});

function syncReadingForm(b: BookView | null): void {
  readingStatus.value = b?.readingState?.status ?? 'none';
  readingRating.value = b?.readingState?.rating ?? 0;
  readingNotes.value = b?.readingState?.notes ?? '';
  draftShelfId.value = b?.shelfId ?? null;
  propagateShelfToSeries.value = false;
}

async function loadBook(): Promise<void> {
  const rawId = typeof route.params.bookId === 'string' ? route.params.bookId : '';
  if (!rawId) return;
  const seq = ++loadSeq;
  loading.value = true;
  moreActionsOpen.value = false;
  descExpanded.value = false;
  // Pré-affiche immédiatement la version en cache local si elle existe pour éviter tout clignotement
  const cachedImmediate = libraryStore.books.find((b) => b.id === rawId);
  if (cachedImmediate && book.value?.id !== rawId) {
    book.value = cachedImmediate;
    syncReadingForm(cachedImmediate);
  }
  try {
    if (libraryStore.shelves.length === 0) {
      void libraryStore.refreshShelves().catch(() => {});
    }
    const res = await libraryStore.fetchBookDetail(rawId);
    if (seq !== loadSeq) return;
    book.value = res?.book ?? null;
    seriesContext.value = res?.seriesContext ?? null;
    syncReadingForm(book.value);
  } finally {
    if (seq === loadSeq) {
      loading.value = false;
    }
  }
}

watch(
  () => route.params.bookId,
  () => {
    void loadBook();
  },
  { immediate: true }
);

function navigateAdjacent(targetBookId: string | null): void {
  if (!targetBookId) return;
  // Remplace l'entrée d'historique pour qu'un seul Retour ramène directement à la série / liste d'origine
  void router.replace(`/book/${encodeURIComponent(targetBookId)}`);
}

function openMainCategoryFilter(category: string): void {
  void router.push({ path: '/collection', query: { category } });
}

function openGenreFilter(genre: string): void {
  void router.push({ path: '/collection', query: { genre } });
}

async function handleSaveReading(): Promise<void> {
  if (!book.value) return;
  savingReading.value = true;
  try {
    const prevReading = book.value.readingState;
    const readingChanged =
      readingStatus.value !== (prevReading?.status ?? 'none') ||
      readingRating.value !== (prevReading?.rating ?? 0) ||
      readingNotes.value !== (prevReading?.notes ?? '');

    const prevShelfId = book.value.shelfId ?? null;
    const shelfChanged = book.value.ownershipStatus === 'owned' && draftShelfId.value !== prevShelfId;
    const applyWholeSeries =
      book.value.ownershipStatus === 'owned' && propagateShelfToSeries.value && Boolean(book.value.seriesId);

    let nextReadingState = prevReading;
    let offlineQueued = false;
    if (readingChanged || (!shelfChanged && !applyWholeSeries)) {
      const res = await libraryStore.saveReadingState(book.value.id, {
        status: readingStatus.value,
        rating: readingRating.value,
        notes: readingNotes.value
      });
      nextReadingState = res.readingState;
      offlineQueued = res.offlineQueued;
      book.value = { ...book.value, readingState: nextReadingState };
    }

    let nextShelfId = prevShelfId;
    let seriesUpdatedCount = 0;
    if (book.value.ownershipStatus === 'owned') {
      if (applyWholeSeries && book.value.seriesId) {
        const shelfRes = await libraryStore.assignBatchShelf({
          seriesIds: [book.value.seriesId],
          shelfId: draftShelfId.value
        });
        nextShelfId = draftShelfId.value;
        seriesUpdatedCount = shelfRes.updatedCount;
        propagateShelfToSeries.value = false;
      } else if (shelfChanged) {
        await libraryStore.assignBatchShelf({ bookIds: [book.value.id], shelfId: draftShelfId.value });
        nextShelfId = draftShelfId.value;
      }
    }
    book.value = { ...book.value, readingState: nextReadingState, shelfId: nextShelfId };

    if (offlineQueued) {
      uiStore.pushToast(t('batch.offlineQueuedToast'), 'success', 2400);
    } else if (applyWholeSeries && seriesUpdatedCount > 0) {
      uiStore.pushToast(t('shelves.batchSuccessToast', { count: seriesUpdatedCount }), 'success', 2400);
    } else if (shelfChanged && !readingChanged) {
      uiStore.pushToast(nextShelfId ? t('shelves.assignedToast') : t('shelves.removedToast'), 'success', 2400);
    } else {
      uiStore.pushToast(t('book.readingSavedToast'), 'success', 2400);
    }
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    savingReading.value = false;
  }
}

function openIntegralModal(): void {
  if (!book.value) return;
  if (!book.value.isIntegral && book.value.seriesId) {
    integralModalMode.value = 'create_separate';
    draftIsIntegral.value = true;
    draftIncludedVolumes.value =
      book.value.volumeNumber !== null ? [String(book.value.volumeNumber)] : [];
  } else {
    integralModalMode.value = 'convert_self';
    draftIsIntegral.value = book.value.isIntegral;
    draftIncludedVolumes.value = [...book.value.includedVolumes];
  }
  integralModalOpen.value = true;
}

async function saveIntegralModal(): Promise<void> {
  if (!book.value) return;
  savingOverrides.value = true;
  try {
    if (!book.value.isIntegral && book.value.seriesId && integralModalMode.value === 'create_separate') {
      if (draftIncludedVolumes.value.length === 0) {
        uiStore.pushToast(t('book.integralVolumesRequiredError'), 'warning');
        return;
      }
      await apiRequest(`/api/series/${encodeURIComponent(book.value.seriesId)}/integrals`, {
        method: 'POST',
        body: {
          includedVolumes: draftIncludedVolumes.value,
          sourceBookId: book.value.id,
          ownershipStatus: 'owned'
        }
      });
      integralModalOpen.value = false;
      await libraryStore.syncNow();
      await loadBook();
      uiStore.pushToast(t('book.integralSeparateCreatedToast'), 'success');
      return;
    }

    book.value = await libraryStore.saveBookOverrides(book.value.id, {
      isIntegral: draftIsIntegral.value,
      includedVolumes: draftIsIntegral.value ? draftIncludedVolumes.value : []
    });
    integralModalOpen.value = false;
    uiStore.pushToast(t('book.overridesSavedToast'), 'success');
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    savingOverrides.value = false;
  }
}

async function confirmExcludeFromSeries(): Promise<void> {
  if (!book.value || !book.value.seriesId) return;
  savingOverrides.value = true;
  try {
    const nextHidden = Array.from(new Set([...book.value.hiddenSeriesIds, book.value.seriesId]));
    book.value = await libraryStore.saveBookOverrides(book.value.id, {
      hiddenSeriesIds: nextHidden,
      oneShotForced: true
    });
    seriesContext.value = null;
    excludeModalOpen.value = false;
    uiStore.pushToast(t('book.excludedFromSeriesToast'), 'info');
  } finally {
    savingOverrides.value = false;
  }
}

async function confirmResetOverrides(): Promise<void> {
  if (!book.value) return;
  savingOverrides.value = true;
  try {
    book.value = await libraryStore.resetBookOverrides(book.value.id);
    resetModalOpen.value = false;
    await loadBook();
    uiStore.pushToast(t('book.resetOverridesDone'), 'success');
  } finally {
    savingOverrides.value = false;
  }
}
</script>

<template>
  <section class="ds-stack">
    <div v-if="loading && !book" class="ds-card ds-text-muted">
      {{ t('app.loading') }}
    </div>

    <div v-else-if="!book" class="ds-card ds-text-muted">
      {{ t('book.notFound') }}
    </div>

    <template v-else>
      <article class="ds-card book-hero" :class="{ 'book-hero--refreshing': loading }">
        <!-- Couverture centrée + flèches latérales œuvre précédente / suivante -->
        <div class="book-cover-stage">
          <button
            v-if="contextualNav.active"
            type="button"
            class="ds-btn ds-btn--icon book-cover-stage__arrow"
            :disabled="!contextualNav.prevBookId"
            :aria-label="t('book.prevBook')"
            @click="navigateAdjacent(contextualNav.prevBookId)"
          >
            <ChevronLeft :size="22" aria-hidden="true" />
          </button>

          <div class="book-hero__cover">
            <img v-if="book.coverUrl" :src="book.coverUrl" :alt="book.title" />
            <div v-else class="book-hero__placeholder">
              {{ book.title.slice(0, 2).toUpperCase() }}
            </div>
          </div>

          <button
            v-if="contextualNav.active"
            type="button"
            class="ds-btn ds-btn--icon book-cover-stage__arrow"
            :disabled="!contextualNav.nextBookId"
            :aria-label="t('book.nextBook')"
            @click="navigateAdjacent(contextualNav.nextBookId)"
          >
            <ChevronRight :size="22" aria-hidden="true" />
          </button>
        </div>

        <div class="book-hero__info ds-stack--sm">
          <div class="ds-row">
            <span v-if="book.isIntegral" class="detail-badge detail-badge--integral">
              {{ formatIntegralRangeLabel(book.includedVolumes, book.volumeLabel ?? undefined) }}
            </span>
            <span v-else-if="book.volumeLabel" class="ds-badge">T.{{ book.volumeLabel }}</span>

            <span v-if="book.activeLoan" class="detail-badge detail-badge--lent">
              {{ t('loans.lentTo', { name: book.activeLoan.borrowerName }) }}
            </span>
            <span v-else-if="book.ownershipStatus === 'owned'" class="detail-badge detail-badge--owned">
              {{ t('book.statusOwned') }}
            </span>
            <span v-else-if="book.ownershipStatus === 'wish'" class="detail-badge detail-badge--wish">
              {{ t('book.statusWished') }}
              <template v-if="book.wishedByName"> · {{ t('wishlist.wishedBy', { name: book.wishedByName }) }}</template>
            </span>
            <span v-else-if="book.ownedViaIntegral" class="detail-badge detail-badge--integral">
              {{ t('book.includedIn', { title: book.ownedViaIntegral.title }) }}
            </span>
            <span v-else class="ds-badge">{{ t('book.statusUnowned') }}</span>
          </div>

          <div
            v-if="relatedOwnershipBanner"
            class="ds-banner book-related-banner"
            :class="relatedOwnershipBanner.bannerClass"
            role="status"
          >
            <span>{{ relatedOwnershipBanner.message }}</span>
            <router-link
              v-if="relatedOwnershipBanner.linkTo"
              :to="relatedOwnershipBanner.linkTo"
              class="ds-btn ds-btn--sm"
            >
              {{ relatedOwnershipBanner.linkLabel }}
            </router-link>
          </div>

          <h1 class="book-hero__title">{{ book.title }}</h1>

          <div v-if="book.seriesName && book.seriesId" class="ds-row">
            <router-link :to="`/series/${encodeURIComponent(book.seriesId)}`" class="book-hero__series-link">
              {{ book.seriesName }}
              <span v-if="seriesContext">
                · {{ t('book.seeWholeSeries', { count: seriesContext.totalVolumes }) }}
              </span>
            </router-link>
          </div>

          <div v-if="book.ownershipStatus === 'owned' && bookShelfPath && book.shelfId" class="ds-row book-shelf-row">
            <FolderTree :size="15" aria-hidden="true" />
            <router-link
              :to="{ path: '/collection', query: { shelfId: book.shelfId } }"
              class="ds-link"
            >
              {{ bookShelfPath }}
            </router-link>
          </div>

          <div v-if="hasDetailedCreators" class="book-creators-roles">
            <div v-if="book.scriptwriters.length > 0" class="book-creator-role-row">
              <span class="book-creator-role-label">{{ t('book.scriptwritersLabel') }} :</span>
              <div class="ds-chips">
                <router-link
                  v-for="name in book.scriptwriters"
                  :key="`sc-${name}`"
                  :to="`/author/${encodeURIComponent(name)}`"
                  class="ds-chip ds-chip--clickable"
                >
                  {{ name }}
                </router-link>
              </div>
            </div>

            <div v-if="book.illustrators.length > 0" class="book-creator-role-row">
              <span class="book-creator-role-label">{{ t('book.illustratorsLabel') }} :</span>
              <div class="ds-chips">
                <router-link
                  v-for="name in book.illustrators"
                  :key="`il-${name}`"
                  :to="`/author/${encodeURIComponent(name)}`"
                  class="ds-chip ds-chip--clickable"
                >
                  {{ name }}
                </router-link>
              </div>
            </div>

            <div v-if="(book.colorists?.length ?? 0) > 0" class="book-creator-role-row">
              <span class="book-creator-role-label">{{ t('book.coloristsLabel') }} :</span>
              <div class="ds-chips">
                <router-link
                  v-for="name in book.colorists"
                  :key="`co-${name}`"
                  :to="`/author/${encodeURIComponent(name)}`"
                  class="ds-chip ds-chip--clickable"
                >
                  {{ name }}
                </router-link>
              </div>
            </div>

            <div v-if="remainingAuthors.length > 0" class="book-creator-role-row">
              <span class="book-creator-role-label">{{ t('book.otherAuthorsLabel') }} :</span>
              <div class="ds-chips">
                <router-link
                  v-for="name in remainingAuthors"
                  :key="`au-${name}`"
                  :to="`/author/${encodeURIComponent(name)}`"
                  class="ds-chip ds-chip--clickable"
                >
                  {{ name }}
                </router-link>
              </div>
            </div>
          </div>

          <div v-else-if="book.authors.length > 0" class="ds-chips">
            <router-link
              v-for="author in book.authors"
              :key="author"
              :to="`/author/${encodeURIComponent(author)}`"
              class="ds-chip ds-chip--clickable"
            >
              {{ author }}
            </router-link>
          </div>

          <p v-if="book.publisher || book.publishYear || book.pageCount || book.collectionName" class="ds-text-muted book-hero__meta">
            <span v-if="book.publisher">{{ book.publisher }}</span>
            <span v-if="book.publishYear"> · {{ book.publishYear }}</span>
            <span v-if="book.pageCount"> · {{ t('book.pagesShort', { count: book.pageCount }) }}</span>
            <span v-if="book.collectionName"> · {{ book.collectionName }}</span>
          </p>

          <!-- Genres cliquables : Genre principal mis en avant + genres secondaires -->
          <div v-if="book.mainCategory || displaySecondaryGenres.length > 0" class="book-genres-row">
            <span class="book-genres-label">{{ t('book.genresPrefix') }}</span>
            <div class="ds-chips">
              <button
                v-if="book.mainCategory"
                type="button"
                class="ds-chip ds-chip--clickable ds-badge--accent"
                @click="openMainCategoryFilter(book.mainCategory)"
              >
                {{ book.mainCategory }}
              </button>
              <button
                v-for="genre in displaySecondaryGenres"
                :key="genre"
                type="button"
                class="ds-chip ds-chip--clickable"
                @click="openGenreFilter(genre)"
              >
                {{ genre }}
              </button>
            </div>
          </div>

          <!-- Actions principales en gros boutons -->
          <div class="book-actions-block">
            <BookActions :book="book" @updated="loadBook" @status-saved="handleSimpleScanStatusSaved" />

            <!-- Tiroir « Autres actions » -->
            <button
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--sm book-more-toggle"
              :aria-expanded="moreActionsOpen"
              @click="moreActionsOpen = !moreActionsOpen"
            >
              <span>{{ moreActionsOpen ? t('app.lessActions') : t('app.moreActions') }}</span>
              <ChevronUp v-if="moreActionsOpen" :size="16" aria-hidden="true" />
              <ChevronDown v-else :size="16" aria-hidden="true" />
            </button>

            <div v-if="moreActionsOpen" class="book-more-panel ds-panel ds-stack--sm">
              <div class="book-more-item">
                <router-link :to="`/book/${encodeURIComponent(book.id)}/edit`" class="ds-btn ds-btn--sm book-more-item__btn">
                  <Pencil :size="15" aria-hidden="true" />
                  <span>{{ t('book.editBtn') }}</span>
                </router-link>
                <HelpTooltip :title="t('book.editBtn')" :text="t('book.editHelp')" />
              </div>

              <div class="book-more-item">
                <button type="button" class="ds-btn ds-btn--sm book-more-item__btn" @click="coverModalOpen = true">
                  <Image :size="15" aria-hidden="true" />
                  <span>{{ t('book.changeCoverBtn') }}</span>
                </button>
                <HelpTooltip :title="t('book.changeCoverBtn')" :text="t('book.changeCoverHelp')" />
              </div>

              <div class="book-more-item">
                <button type="button" class="ds-btn ds-btn--sm book-more-item__btn" @click="attachModalOpen = true">
                  <Link2 :size="15" aria-hidden="true" />
                  <span>{{ t('book.attachSeriesBtn') }}</span>
                </button>
                <HelpTooltip :title="t('book.attachSeriesBtn')" :text="t('book.attachSeriesHelp')" />
              </div>

              <div class="book-more-item">
                <button type="button" class="ds-btn ds-btn--sm book-more-item__btn" @click="openIntegralModal">
                  <Layers :size="15" aria-hidden="true" />
                  <span>{{ book.isIntegral ? t('book.editIntegralBtn') : t('book.integralBtn') }}</span>
                </button>
                <HelpTooltip :title="t('book.integralBtn')" :text="t('book.integralHelp')" />
              </div>

              <div v-if="book.seriesId" class="book-more-item">
                <button
                  type="button"
                  class="ds-btn ds-btn--sm book-more-item__btn"
                  :disabled="savingOverrides"
                  @click="excludeModalOpen = true"
                >
                  <Unlink :size="15" aria-hidden="true" />
                  <span>{{ t('book.excludeFromSeriesBtn') }}</span>
                </button>
                <HelpTooltip :title="t('book.excludeFromSeriesBtn')" :text="t('book.excludeFromSeriesHelp')" />
              </div>

              <div v-if="book.hasUserOverrides" class="book-more-item">
                <button
                  type="button"
                  class="ds-btn ds-btn--ghost ds-btn--sm book-more-item__btn"
                  @click="resetModalOpen = true"
                >
                  <RotateCcw :size="15" aria-hidden="true" />
                  <span>{{ t('book.resetOverridesBtn') }}</span>
                </button>
                <HelpTooltip :title="t('book.resetOverridesBtn')" :text="t('book.resetOverridesHelp')" />
              </div>
            </div>
          </div>
        </div>
      </article>

      <!-- Résumé pliable sur 4 lignes avec flèche intégrée sur la ligne du titre -->
      <div v-if="book.description" class="ds-card ds-stack--sm">
        <div class="book-desc-header">
          <h2>{{ t('book.descriptionLabel') }}</h2>
          <button
            v-if="isLongDescription"
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm book-desc-toggle"
            :aria-expanded="descExpanded"
            :aria-label="descExpanded ? t('book.descriptionCollapse') : t('book.descriptionExpand')"
            @click="descExpanded = !descExpanded"
          >
            <ChevronUp v-if="descExpanded" :size="18" aria-hidden="true" />
            <ChevronDown v-else :size="18" aria-hidden="true" />
          </button>
        </div>
        <p
          class="book-desc-text"
          :class="{ 'book-desc-text--clamped': isLongDescription && !descExpanded }"
        >
          {{ book.description }}
        </p>
      </div>

      <!-- Bloc Lecture, Note & Notes personnelles (conservé tel quel) -->
      <div class="ds-card ds-stack">
        <h2>{{ t('book.myReadingLabel') }}</h2>

        <form class="ds-stack" @submit.prevent="handleSaveReading">
          <div class="ds-grid-2">
            <div class="ds-field">
              <label class="ds-label" for="reading-status-select">{{ t('book.myReadingLabel') }}</label>
              <select id="reading-status-select" v-model="readingStatus" class="ds-input">
                <option v-for="opt in readingOptions" :key="opt.value" :value="opt.value">
                  {{ opt.label }}
                </option>
              </select>
            </div>

            <div class="ds-field">
              <span class="ds-label">{{ t('book.myRatingLabel') }}</span>
              <div class="ds-row">
                <button
                  v-for="star in [1, 2, 3, 4, 5]"
                  :key="star"
                  type="button"
                  class="ds-btn ds-btn--sm rating-star"
                  :class="{ 'rating-star--active': star <= readingRating }"
                  :aria-label="t('book.ratingStarLabel', { n: star })"
                  @click="readingRating = star"
                >
                  <Star :size="16" :fill="star <= readingRating ? 'currentColor' : 'none'" aria-hidden="true" />
                </button>
                <button
                  v-if="readingRating > 0"
                  type="button"
                  class="ds-btn ds-btn--ghost ds-btn--sm"
                  @click="readingRating = 0"
                >
                  {{ t('book.ratingClear') }}
                </button>
              </div>
            </div>
          </div>

          <div class="ds-field">
            <label class="ds-label" for="reading-notes-area">{{ t('book.personalNotesLabel') }}</label>
            <textarea
              id="reading-notes-area"
              v-model="readingNotes"
              rows="3"
              class="ds-input"
              :placeholder="t('book.personalNotesPlaceholder')"
            />
          </div>

          <div class="book-personal-shelf ds-stack">
            <div class="ds-row ds-row--between">
              <span class="ds-label book-personal-shelf__title">
                <FolderTree :size="15" aria-hidden="true" />
                <span>{{ t('shelves.fieldLabel') }}</span>
              </span>
              <router-link
                v-if="book.ownershipStatus === 'owned'"
                to="/profile?tab=shelves"
                class="ds-link book-personal-shelf__link"
              >
                {{ t('shelves.manageLink') }}
              </router-link>
            </div>

            <template v-if="book.ownershipStatus === 'owned'">
              <p v-if="libraryStore.shelves.length === 0" class="ds-text-muted book-personal-shelf__hint">
                {{ t('shelves.noShelvesYetHint') }}
              </p>
              <template v-else>
                <ShelfCascadeSelect
                  v-model="draftShelfId"
                  :shelves="libraryStore.shelves"
                  :level-labels="libraryStore.shelfLevelLabels"
                />
                <label v-if="book.seriesId" class="ds-checkbox">
                  <input v-model="propagateShelfToSeries" type="checkbox" />
                  <span>{{ t('shelves.propagateToSeriesCheckbox') }}</span>
                </label>
                <p class="ds-text-muted book-personal-shelf__hint">{{ t('shelves.privateNote') }}</p>
              </template>
            </template>

            <div v-else-if="book.ownedViaIntegral" class="ds-row ds-row--between">
              <p class="ds-text-muted book-personal-shelf__hint">
                {{ t('shelves.integralManagedHint', { title: book.ownedViaIntegral.title }) }}
              </p>
              <router-link
                :to="`/book/${encodeURIComponent(book.ownedViaIntegral.integralBookId)}`"
                class="ds-btn ds-btn--sm"
              >
                {{ t('shelves.openIntegralBtn') }}
              </router-link>
            </div>

            <p v-else class="ds-text-muted book-personal-shelf__hint">
              {{ t('shelves.mustOwnHint') }}
            </p>
          </div>

          <div class="ds-row detail-actions-end">
            <button type="submit" class="ds-btn ds-btn--primary" :disabled="savingReading">
              {{ savingReading ? t('app.loading') : t('app.save') }}
            </button>
          </div>
        </form>
      </div>

      <!-- Modale Intégrale rapide (radios proprement alignés en début de ligne) -->
      <BaseModal
        :open="integralModalOpen"
        :title="book.isIntegral ? t('book.editIntegralBtn') : t('book.integralBtn')"
        @close="integralModalOpen = false"
      >
        <div class="ds-stack">
          <div v-if="!book.isIntegral && book.seriesId" class="ds-stack--sm">
            <label class="ds-radio-option">
              <input v-model="integralModalMode" type="radio" value="create_separate" />
              <span class="ds-radio-option__body">
                <span>{{ t('book.integralCreateSeparateMode') }}</span>
              </span>
            </label>
            <label class="ds-radio-option">
              <input v-model="integralModalMode" type="radio" value="convert_self" />
              <span class="ds-radio-option__body">
                <span>{{ t('book.integralConvertSelfMode') }}</span>
              </span>
            </label>
            <p v-if="integralModalMode === 'create_separate'" class="ds-text-muted">
              {{ t('book.integralSeparateHint') }}
            </p>
          </div>
          <IntegralFields
            v-model:is-integral="draftIsIntegral"
            v-model:included-volumes="draftIncludedVolumes"
          />
        </div>
        <template #footer>
          <button type="button" class="ds-btn" :disabled="savingOverrides" @click="integralModalOpen = false">
            {{ t('app.cancel') }}
          </button>
          <button type="button" class="ds-btn ds-btn--primary" :disabled="savingOverrides" @click="saveIntegralModal">
            {{ savingOverrides ? t('app.loading') : t('app.save') }}
          </button>
        </template>
      </BaseModal>

      <!-- Modale Confirmation « Ne fait pas partie de cette série » -->
      <BaseModal
        :open="excludeModalOpen"
        :title="t('book.excludeFromSeriesConfirmTitle')"
        max-width="420px"
        @close="excludeModalOpen = false"
      >
        <p>{{ t('book.excludeFromSeriesConfirmDesc', { series: book.seriesName ?? '' }) }}</p>
        <template #footer>
          <button type="button" class="ds-btn" :disabled="savingOverrides" @click="excludeModalOpen = false">
            {{ t('app.cancel') }}
          </button>
          <button type="button" class="ds-btn ds-btn--danger" :disabled="savingOverrides" @click="confirmExcludeFromSeries">
            {{ t('app.confirm') }}
          </button>
        </template>
      </BaseModal>

      <!-- Modale Confirmation Réinitialisation -->
      <BaseModal
        :open="resetModalOpen"
        :title="t('book.resetOverridesConfirmTitle')"
        max-width="420px"
        @close="resetModalOpen = false"
      >
        <p>{{ t('book.resetOverridesConfirmDesc') }}</p>
        <template #footer>
          <button type="button" class="ds-btn" :disabled="savingOverrides" @click="resetModalOpen = false">
            {{ t('app.cancel') }}
          </button>
          <button type="button" class="ds-btn ds-btn--danger" :disabled="savingOverrides" @click="confirmResetOverrides">
            {{ t('app.confirm') }}
          </button>
        </template>
      </BaseModal>

      <SeriesAttachModal
        :open="attachModalOpen"
        :book-ids="[book.id]"
        :source-series-id="book.seriesId"
        @close="attachModalOpen = false"
        @attached="loadBook"
      />
      <CoverChangeModal
        :open="coverModalOpen"
        :book="book"
        @close="coverModalOpen = false"
        @saved="loadBook"
      />
    </template>
  </section>
</template>

<style scoped>
.book-hero {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  transition: opacity 0.14s ease;
}

.book-hero--refreshing {
  opacity: 0.88;
}

@media (min-width: 760px) {
  .book-hero {
    flex-direction: row;
    align-items: flex-start;
    gap: var(--space-5);
  }
}

.book-cover-stage {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-3);
  width: 100%;
}

@media (min-width: 760px) {
  .book-cover-stage {
    width: auto;
    flex: 0 0 auto;
  }
}

.book-cover-stage__arrow {
  flex-shrink: 0;
  min-inline-size: 42px;
  min-block-size: 42px;
}

.book-hero__cover {
  width: clamp(148px, 44vw, 200px);
  aspect-ratio: 2 / 3;
  border-radius: var(--radius-md);
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-md);
}

.book-hero__cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.book-hero__placeholder {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 2rem;
  font-weight: 700;
  color: var(--text-muted);
}

.book-hero__info {
  flex: 1;
  min-width: 0;
}

.book-hero__title {
  margin: 0;
}

.book-hero__meta {
  margin: 0;
}

.book-hero__series-link {
  font-weight: 700;
  color: var(--accent);
}

.book-creators-roles {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.book-creator-role-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

.book-creator-role-label {
  font-size: 0.86rem;
  font-weight: 700;
  color: var(--text-secondary);
}

.book-genres-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-1);
}

.book-genres-label {
  font-size: 0.86rem;
  font-weight: 700;
  color: var(--text-secondary);
}

.book-actions-block {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-top: var(--space-2);
}

.book-more-toggle {
  width: 100%;
  justify-content: center;
}

.book-more-panel {
  padding: var(--space-3);
}

.book-more-item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.book-more-item__btn {
  flex: 1;
  justify-content: flex-start;
}

.book-desc-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.book-desc-header h2 {
  margin: 0;
}

.book-desc-toggle {
  min-inline-size: 36px;
  min-block-size: 36px;
  padding: 4px 8px;
}

.book-desc-text {
  margin: 0;
  white-space: pre-line;
}

.book-desc-text--clamped {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 4;
  line-clamp: 4;
  overflow: hidden;
}

.detail-badge {
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  border-radius: var(--radius-pill);
  font-size: 0.8rem;
  font-weight: 600;
}

.detail-badge--owned {
  background: var(--status-owned-bg);
  color: var(--status-owned-text);
}

.detail-badge--wish {
  background: var(--status-wish-bg);
  color: var(--status-wish-text);
}

.detail-badge--lent {
  background: var(--status-lent-bg);
  color: var(--status-lent-text);
}

.detail-badge--integral {
  background: var(--status-integral-bg);
  color: var(--status-integral-text);
}

.rating-star {
  min-inline-size: 40px;
  color: var(--text-muted);
}

.rating-star--active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
}

.detail-actions-end {
  justify-content: flex-end;
}

.book-related-banner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  font-size: 0.88rem;
}

.book-personal-shelf {
  padding-top: var(--space-3);
  border-top: 1px solid var(--border-subtle);
}

.book-personal-shelf__title {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}

.book-personal-shelf__link,
.book-personal-shelf__hint {
  font-size: 0.84rem;
}
</style>

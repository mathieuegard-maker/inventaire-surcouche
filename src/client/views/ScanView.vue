<!-- src/client/views/ScanView.vue -->
<!-- Hub d'acquisition unifié (V2.6 mobile-first) : Photo IA (multi-photos, notification push & historique 30j),
     Mode Rafale (sélection persistante), Scan simple, Recherche multi-critères, Importer et Création manuelle. -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Bell,
  Camera,
  CheckCircle2,
  Clock,
  Image as ImageIcon,
  Mic,
  PlusCircle,
  QrCode,
  RefreshCw,
  ScanBarcode,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X
} from '@lucide/vue';
import BookCard from '../components/books/BookCard.vue';
import BookCreatePanel from '../components/books/BookCreatePanel.vue';
import type { BookLookupHints } from '../components/books/BookLookupPanel.vue';
import SeriesCard from '../components/books/SeriesCard.vue';
import BatchActionBar from '../components/books/BatchActionBar.vue';
import HelpTooltip from '../components/base/HelpTooltip.vue';
import CameraBarcodeModal from '../components/modals/CameraBarcodeModal.vue';
import PhotoItemModal from '../components/modals/PhotoItemModal.vue';
import ConfirmDeleteModal from '../components/modals/ConfirmDeleteModal.vue';
import LendModal from '../components/modals/LendModal.vue';
import BatchGenreModal, { type BatchGenresSubmitPayload } from '../components/modals/BatchGenreModal.vue';
import UnknownIsbnModal from '../components/modals/UnknownIsbnModal.vue';
import CancelJobModal from '../components/modals/CancelJobModal.vue';
import CollectionImportPanel from '../components/import/CollectionImportPanel.vue';
import VoiceDictationPanel from '../components/scan/VoiceDictationPanel.vue';
import SeriesVolumePicker from '../components/acquisition/SeriesVolumePicker.vue';
import LibraryCommitProgressCard from '../components/acquisition/LibraryCommitProgressCard.vue';
import RecentSearchHistoryAccordion from '../components/acquisition/RecentSearchHistoryAccordion.vue';
import { useScanStore, type PhotoJobItem, type PhotoJobResultPayload, type ScanTab } from '../stores/scan.store';
import { useJobsStore } from '../stores/jobs.store';
import { useLibraryStore } from '../stores/library.store';
import { useAuthStore } from '../stores/auth.store';
import { blurActiveTextInput, createResultsScrollController } from '../utils/scroll-to-results';
import { useUiStore } from '../stores/ui.store';
import { filterEligibleBooksForBatchAction, type BatchActionType } from '../../shared/bibliographic/batch-actions.util';
import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import { getErrorMessage } from '../utils/error.util';
import { useWebPushPrompt } from '../composables/useWebPushPrompt';
import { formatShortDateTimeFr } from '../utils/date-format.util';
import type { BackgroundJobView, BookView, JobCancelMode } from '../../shared/types/domain.types';
import { t } from '../../shared/locales';

const route = useRoute();
const router = useRouter();
const scanStore = useScanStore();
const jobsStore = useJobsStore();
const libraryStore = useLibraryStore();
const authStore = useAuthStore();
const uiStore = useUiStore();

const validTabs: ScanTab[] = ['photo', 'voice', 'burst', 'simple', 'search', 'import', 'create'];

const createQueryIsbn = computed(() => (typeof route.query.isbn === 'string' ? route.query.isbn.trim() : ''));
const createPrefillHints = ref<BookLookupHints | null>(null);
const createInitialStep = ref<'search' | 'create'>('search');
const createPrefillVersion = ref(0);

const burstCameraOpen = ref(false);
const simpleCameraOpen = ref(false);

function openCameraForTab(tab: ScanTab, explicitClick = false): void {
  if (tab === 'burst') {
    simpleCameraOpen.value = false;
    // N'ouvre pas automatiquement la caméra au retour arrière si la liste Rafale contient déjà des livres
    burstCameraOpen.value = explicitClick || scanStore.burstItems.length === 0;
  } else if (tab === 'simple') {
    burstCameraOpen.value = false;
    simpleCameraOpen.value = true;
  } else {
    burstCameraOpen.value = false;
    simpleCameraOpen.value = false;
  }
}

watch(
  () => route.query.tab,
  (raw) => {
    if (typeof raw === 'string' && validTabs.includes(raw as ScanTab)) {
      const nextTab = raw as ScanTab;
      const changed = scanStore.activeTab !== nextTab;
      scanStore.activeTab = nextTab;
      if (changed || nextTab === 'simple') {
        openCameraForTab(nextTab, false);
      }
      if (nextTab === 'photo') {
        void jobsStore.refreshPhotoHistory();
      }
    }
  },
  { immediate: true }
);

onMounted(() => {
  if (scanStore.activeTab === 'photo') {
    void jobsStore.refreshPhotoHistory();
  }
});

function selectTab(tab: ScanTab): void {
  if (tab === 'create') {
    createPrefillHints.value = null;
    createInitialStep.value = 'search';
    createPrefillVersion.value += 1;
  }
  scanStore.activeTab = tab;
  openCameraForTab(tab, true);
  if (tab === 'photo') {
    void jobsStore.refreshPhotoHistory();
  }
  void router.replace({ path: '/scan', query: { tab } });
}

// ==================== ONGLET 1 : PHOTO IA 100 % SERVEUR ====================
interface QueuedPhoto {
  id: string;
  dataUrl: string;
}

const cameraPhotoInputRef = ref<HTMLInputElement | null>(null);
const galleryPhotoInputRef = ref<HTMLInputElement | null>(null);
const queuedPhotos = ref<QueuedPhoto[]>([]);
const { notifyOnComplete, enabling: notifyEnabling, toggleNotify: handleToggleNotify } = useWebPushPrompt();
const lastPhotoCommitTarget = ref<'owned' | 'wish'>('owned');
const photoUploading = ref(false);
const photoRetryingOcr = ref(false);
const photoCommitting = ref(false);
const activePhotoItemId = ref<string | null>(null);

// Navigation entre plusieurs photos actives ou consultation d'une photo de l'historique 30j
const selectedActiveJobId = ref<string | null>(null);
const viewingHistoryJobId = ref<string | null>(null);

const displayedPhotoJob = computed<BackgroundJobView | null>(() => {
  if (viewingHistoryJobId.value) {
    return (
      jobsStore.photoHistory.find((j) => j.id === viewingHistoryJobId.value) ??
      jobsStore.jobs.find((j) => j.id === viewingHistoryJobId.value) ??
      null
    );
  }
  if (selectedActiveJobId.value) {
    const found = jobsStore.activePhotoJobs.find((j) => j.id === selectedActiveJobId.value);
    if (found) return found;
  }
  return jobsStore.latestPhotoJob;
});

const isViewingHistory = computed(() => Boolean(viewingHistoryJobId.value && displayedPhotoJob.value));

function parsePhotoResult(job: BackgroundJobView | null): PhotoJobResultPayload | null {
  const raw = job?.result;
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<PhotoJobResultPayload>;
  return {
    mode: obj.mode === 'cover' ? 'cover' : obj.mode === 'shelf' ? 'shelf' : 'auto',
    previewCoverKey: obj.previewCoverKey ?? null,
    previewUrl:
      obj.previewUrl ??
      (obj.previewCoverKey ? `/api/jobs/photo/${encodeURIComponent(job.id)}/preview` : null),
    notifyOnComplete: obj.notifyOnComplete,
    committedAt: obj.committedAt ?? null,
    stoppedEarly: Boolean(obj.stoppedEarly),
    cancelMode: obj.cancelMode,
    items: Array.isArray(obj.items) ? obj.items : []
  };
}

const isPhotoJobLocked = computed(() =>
  Boolean(
    displayedPhotoJob.value &&
      (displayedPhotoJob.value.status === 'pending' || displayedPhotoJob.value.status === 'running')
  )
);

watch(isPhotoJobLocked, (locked) => {
  if (locked) {
    activePhotoItemId.value = null;
  }
});

const cancelPhotoModalOpen = ref(false);
const cancelPhotoKind = ref<'photo_ocr' | 'photo_commit'>('photo_ocr');
const cancellingPhotoJob = ref(false);

const cancelTargetPhotoJob = computed<BackgroundJobView | null>(() => {
  if (cancelPhotoKind.value === 'photo_commit') {
    return jobsStore.activePhotoCommitJob;
  }
  return isPhotoJobLocked.value ? displayedPhotoJob.value : null;
});

function openCancelPhotoModal(kind: 'photo_ocr' | 'photo_commit'): void {
  cancelPhotoKind.value = kind;
  cancelPhotoModalOpen.value = true;
}

async function handleConfirmCancelPhotoJob(mode: JobCancelMode): Promise<void> {
  const target = cancelTargetPhotoJob.value;
  if (!target || cancellingPhotoJob.value) return;
  cancellingPhotoJob.value = true;
  try {
    const doneCount = target.progressDone;
    await jobsStore.cancelJob(target.id, mode);
    cancelPhotoModalOpen.value = false;
    uiStore.pushToast(
      mode === 'discard'
        ? t('scan.cancelJobDiscardedToast')
        : t('scan.cancelJobStoppingKeepToast', { count: doneCount }),
      'info'
    );
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    cancellingPhotoJob.value = false;
  }
}

const photoResult = computed<PhotoJobResultPayload | null>(() => parsePhotoResult(displayedPhotoJob.value));

const identifiedItems = computed(() =>
  (photoResult.value?.items ?? []).filter((it) => it.status === 'identified')
);
const doubtItems = computed(() =>
  (photoResult.value?.items ?? []).filter((it) => it.status === 'doubt')
);
const unresolvedItems = computed(() =>
  (photoResult.value?.items ?? []).filter((it) => it.status === 'unresolved')
);

const selectedPhotoCount = computed(() =>
  (photoResult.value?.items ?? []).filter((it) => it.selected && !it.ignored && Boolean(it.selectedOptionIsbn13)).length
);

const activePhotoItem = computed<PhotoJobItem | null>(() => {
  if (!activePhotoItemId.value || !photoResult.value) return null;
  return photoResult.value.items.find((it) => it.id === activePhotoItemId.value) ?? null;
});

function findSelectedPhotoOption(item: PhotoJobItem) {
  return (
    item.options.find(
      (o) =>
        o.isbn13 === item.selectedOptionIsbn13 ||
        (item.selectedOptionIsbn13 ? (o.siblingIsbns ?? []).includes(item.selectedOptionIsbn13) : false)
    ) ?? item.options[0]
  );
}

function getPhotoItemCoverUrl(item: PhotoJobItem): string | null {
  if (item.selectedCoverUrl) return item.selectedCoverUrl;
  if (item.selectedCoverKey) return `/api/covers/${item.selectedCoverKey}`;
  const chosen = findSelectedPhotoOption(item);
  return chosen?.coverUrl || item.fallbackCoverUrl || null;
}

function getPhotoItemDisplayTitle(item: PhotoJobItem): string {
  if (item.editedFields?.title) return item.editedFields.title;
  const chosen = findSelectedPhotoOption(item);
  return chosen?.title || item.hint.title;
}

function getPhotoItemSubtitle(item: PhotoJobItem): string {
  const chosen = findSelectedPhotoOption(item);
  const ef = item.editedFields;
  const parts: string[] = [];
  const series = ef?.seriesName !== undefined ? ef.seriesName : (chosen?.seriesName || item.hint.series);
  const vol =
    ef?.volumeNumber !== undefined
      ? (ef.volumeNumber !== null ? String(ef.volumeNumber) : null)
      : (chosen?.volumeNumber || item.hint.volumeNumber);
  const publisher = ef?.publisher !== undefined ? ef.publisher : (chosen?.publisher || item.hint.publisher);
  const author =
    (ef?.authors?.length ? ef.authors.join(', ') : '') ||
    (chosen?.authors.length ? chosen.authors.join(', ') : '') ||
    item.hint.author;

  if (series) parts.push(series);
  if (vol) parts.push(`T.${vol}`);
  if (publisher) parts.push(publisher);
  else if (author) parts.push(author);
  if ((chosen?.editionCount ?? 1) > 1) {
    parts.push(t('scan.photoEditionsGroupedBadge', { count: chosen!.editionCount! }));
  } else if (item.selectedOptionIsbn13) {
    parts.push(item.selectedOptionIsbn13);
  }
  return parts.join(' · ') || '—';
}

function formatPhotoDate(iso: string): string {
  return formatShortDateTimeFr(iso, {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function summarizeHistoryJob(job: BackgroundJobView): {
  previewUrl: string | null;
  total: number;
  owned: number;
  wish: number;
  ignored: number;
} {
  const parsed = parsePhotoResult(job);
  const items = parsed?.items ?? [];
  const owned = items.filter((it) => it.committedAction === 'owned' || (!it.committedAction && it.committedBookId)).length;
  const wish = items.filter((it) => it.committedAction === 'wish').length;
  const ignored = items.filter((it) => it.ignored).length;
  return {
    previewUrl: parsed?.previewUrl ?? null,
    total: items.length,
    owned,
    wish,
    ignored
  };
}

const photoHistoryEntries = computed(() =>
  jobsStore.photoHistory.map((job) => ({
    job,
    summary: summarizeHistoryJob(job)
  }))
);

async function compressPhotoForUpload(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const img = new Image();
      img.onload = () => {
        const maxDim = 2048;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(dataUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/webp', 0.88));
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    };
    reader.onerror = () => reject(new Error('FileReader error'));
    reader.readAsDataURL(file);
  });
}

async function handlePhotoFilesAdded(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  if (files.length === 0) return;

  viewingHistoryJobId.value = null;

  for (const file of files) {
    try {
      const dataUrl = await compressPhotoForUpload(file);
      queuedPhotos.value.push({
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        dataUrl
      });
    } catch {
      uiStore.pushToast(t('app.retry'), 'danger');
    }
  }
  input.value = '';
}

function removeQueuedPhoto(photoId: string): void {
  queuedPhotos.value = queuedPhotos.value.filter((p) => p.id !== photoId);
}

async function handleLaunchPhotoBatch(): Promise<void> {
  if (queuedPhotos.value.length === 0 || photoUploading.value) return;
  photoUploading.value = true;
  scanStore.clearCommitBanner();
  const photosToSend = [...queuedPhotos.value];
  const wantsNotify = notifyOnComplete.value;
  let lastJob: BackgroundJobView | null = null;

  try {
    for (let i = 0; i < photosToSend.length; i++) {
      const isLast = i === photosToSend.length - 1;
      lastJob = await scanStore.submitPhotoJob({
        mode: 'auto',
        imageDataUrl: photosToSend[i].dataUrl,
        mimeType: 'image/webp',
        notifyOnComplete: wantsNotify && isLast
      });
    }
    queuedPhotos.value = [];
    viewingHistoryJobId.value = null;
    if (lastJob) {
      selectedActiveJobId.value = lastJob.id;
    }
    void jobsStore.refreshPhotoHistory();
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    photoUploading.value = false;
  }
}

async function togglePhotoItemSelected(item: PhotoJobItem): Promise<void> {
  if (!displayedPhotoJob.value) return;
  try {
    await scanStore.updatePhotoItem(displayedPhotoJob.value.id, item.id, { selected: !item.selected });
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  }
}

async function handleRetryFailed(): Promise<void> {
  if (!displayedPhotoJob.value) return;
  try {
    await scanStore.retryPhotoJobFailed(displayedPhotoJob.value.id);
    uiStore.pushToast(t('scan.photoRetryBnfSuccess'), 'success');
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  }
}

async function handleRetryOcr(): Promise<void> {
  if (!displayedPhotoJob.value) return;
  photoRetryingOcr.value = true;
  try {
    await scanStore.retryPhotoJobOcr(displayedPhotoJob.value.id);
    uiStore.pushToast(t('scan.photoRetryOcrToast'), 'info');
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    photoRetryingOcr.value = false;
  }
}

async function handleCommitPhoto(target: 'owned' | 'wish'): Promise<void> {
  if (!displayedPhotoJob.value || selectedPhotoCount.value === 0) return;
  photoCommitting.value = true;
  lastPhotoCommitTarget.value = target;
  const wasHistory = isViewingHistory.value;
  try {
    const outcome = await scanStore.commitPhotoJob(displayedPhotoJob.value.id, target, {
      archiveAfterCommit: true
    });
    if (outcome.queued) {
      uiStore.pushToast(t('scan.photoCommitStartedToast', { count: outcome.targetCount }), 'info');
    } else {
      const msg =
        outcome.committedCount > 0
          ? t(target === 'wish' ? 'scan.commitSuccessBannerCountWish' : 'scan.commitSuccessBannerCountOwned', {
              count: outcome.committedCount
            })
          : t(target === 'wish' ? 'scan.commitSuccessBannerWish' : 'scan.commitSuccessBannerOwned');
      scanStore.setCommitBanner(msg, target);
      uiStore.pushToast(t('scan.photoCommittedToast', { count: outcome.committedCount }), 'success');
    }
    if (!wasHistory) {
      selectedActiveJobId.value = null;
    }
    void jobsStore.refreshPhotoHistory();
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    photoCommitting.value = false;
  }
}

async function handleClearActivePhotoJob(): Promise<void> {
  if (!displayedPhotoJob.value) return;
  try {
    if (isViewingHistory.value) {
      await scanStore.deletePhotoJob(displayedPhotoJob.value.id);
      viewingHistoryJobId.value = null;
    } else {
      // Archive dans l'historique 30j et retire immédiatement de la zone active et du bandeau
      await scanStore.archivePhotoJob(displayedPhotoJob.value.id);
      selectedActiveJobId.value = null;
    }
    activePhotoItemId.value = null;
    uiStore.pushToast(t('scan.photoDeletedToast'), 'info');
    void jobsStore.refreshPhotoHistory();
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  }
}

function openHistoryJob(jobId: string): void {
  viewingHistoryJobId.value = jobId;
  activePhotoItemId.value = null;
  if (typeof window !== 'undefined') {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

function closeHistoryJob(): void {
  viewingHistoryJobId.value = null;
  activePhotoItemId.value = null;
}

watch(
  () => jobsStore.activePhotoCommitJob,
  (nextJob, prevJob) => {
    if (prevJob && !nextJob) {
      const finished = jobsStore.jobs.find((j) => j.id === prevJob.id);
      if (finished?.status === 'done') {
        const resObj = (finished.result ?? {}) as { committedCount?: number };
        const count = resObj.committedCount ?? 0;
        const kind = lastPhotoCommitTarget.value;
        const msg =
          count > 0
            ? t(kind === 'wish' ? 'scan.commitSuccessBannerCountWish' : 'scan.commitSuccessBannerCountOwned', {
                count
              })
            : t(kind === 'wish' ? 'scan.commitSuccessBannerWish' : 'scan.commitSuccessBannerOwned');
        scanStore.setCommitBanner(msg, kind);
      }
      viewingHistoryJobId.value = null;
      selectedActiveJobId.value = null;
      void jobsStore.refreshPhotoHistory();
    }
  }
);

// ==================== ONGLET 2 : MODE RAFALE ====================
const burstFlash = ref<'none' | 'added' | 'duplicate'>('none');
const lastBurstLabel = ref('');
const burstDeleteOpen = ref(false);
const burstLendOpen = ref(false);
const burstGenreOpen = ref(false);
const burstBusy = ref(false);
const burstCommitting = ref(false);

const burstFoundBooks = computed(() =>
  scanStore.burstItems
    .map((it) => it.book)
    .filter((b): b is NonNullable<typeof b> => Boolean(b))
);

const burstSelectedSet = computed(() => new Set(scanStore.burstSelectedBookIds));

const burstSelectedBooks = computed(() =>
  burstFoundBooks.value.filter((b) => burstSelectedSet.value.has(b.id))
);

function openBurstBook(bookId: string): void {
  libraryStore.setNavigationList(burstFoundBooks.value.map((b) => b.id));
  void router.push(`/book/${encodeURIComponent(bookId)}`);
}

function triggerBurstFlash(state: 'added' | 'duplicate'): void {
  burstFlash.value = state;
  window.setTimeout(() => {
    burstFlash.value = 'none';
  }, 550);
}

function handleBurstCapture(rawIsbn: string): void {
  const res = scanStore.captureBurstIsbn(rawIsbn);
  if (res.status === 'added') {
    triggerBurstFlash('added');
    lastBurstLabel.value = t('scan.burstModalLastScanned', { label: res.isbn13 });
  } else if (res.status === 'duplicate') {
    triggerBurstFlash('duplicate');
    lastBurstLabel.value = t('scan.burstDuplicateToast', { isbn: res.isbn13 });
  }
}

async function handleBurstBatchAction(action: BatchActionType): Promise<void> {
  const eligible = filterEligibleBooksForBatchAction(burstSelectedBooks.value, action);
  if (eligible.length === 0) return;

  if (action === 'DELETE') {
    burstDeleteOpen.value = true;
    return;
  }
  if (action === 'LEND') {
    burstLendOpen.value = true;
    return;
  }
  if (action === 'RETURN') {
    await libraryStore.returnBooks(eligible.map((b) => b.id));
    scanStore.clearBurstSelection();
    uiStore.pushToast(t('loans.returnedToast'), 'success');
    return;
  }
  const target = action === 'ADD_OWNED' ? 'owned' : 'wish';
  burstCommitting.value = true;
  try {
    await libraryStore.applyBatchStatus({ bookIds: eligible.map((b) => b.id), status: target });
    const firstBook = eligible[0];
    // Met à jour individuellement chaque livre validé dans l'historique (remplace son entrée "Consulté" sans doublon)
    for (const book of [...eligible].reverse()) {
      scanStore.recordRecentSearchHistory({
        source: 'burst',
        action: target,
        title: book.title,
        count: 1,
        bookId: book.id,
        isbn13: book.primaryIsbn13 ?? null,
        coverUrl: book.coverUrl ?? null
      });
    }
    scanStore.clearBurstItems();
    const bannerMsg =
      eligible.length === 1
        ? t(target === 'wish' ? 'scan.commitSuccessBannerSingleWish' : 'scan.commitSuccessBannerSingleOwned', {
            title: firstBook.title
          })
        : t(target === 'wish' ? 'scan.commitSuccessBannerCountWish' : 'scan.commitSuccessBannerCountOwned', {
            count: eligible.length
          });
    scanStore.setCommitBanner(bannerMsg, target);
    uiStore.pushToast(t('batch.statusUpdatedToast'), 'success');
  } finally {
    burstCommitting.value = false;
  }
}

async function confirmBurstDelete(payload: {
  bookIds: string[];
  lentDecisions: Record<string, 'keep' | 'return_and_delete'>;
}): Promise<void> {
  burstBusy.value = true;
  try {
    await libraryStore.applyBatchStatus({
      bookIds: payload.bookIds,
      status: 'none',
      lentDecisions: payload.lentDecisions
    });
    burstDeleteOpen.value = false;
    scanStore.clearBurstSelection();
    uiStore.pushToast(t('batch.statusUpdatedToast'), 'success');
  } finally {
    burstBusy.value = false;
  }
}

async function confirmBurstLend(payload: { borrowerName: string; notes?: string }): Promise<void> {
  const eligible = filterEligibleBooksForBatchAction(burstSelectedBooks.value, 'LEND');
  if (eligible.length === 0) return;
  burstBusy.value = true;
  try {
    await libraryStore.lendBooks({
      bookIds: eligible.map((b) => b.id),
      borrowerName: payload.borrowerName,
      notes: payload.notes
    });
    burstLendOpen.value = false;
    scanStore.clearBurstSelection();
    uiStore.pushToast(t('loans.lentToast', { name: payload.borrowerName }), 'success');
  } finally {
    burstBusy.value = false;
  }
}

async function confirmBurstGenres(payload: BatchGenresSubmitPayload): Promise<void> {
  const ids = burstSelectedBooks.value.map((b) => b.id);
  if (ids.length === 0) return;
  burstBusy.value = true;
  try {
    const res = await libraryStore.applyBatchGenres({ bookIds: ids, ...payload });
    burstGenreOpen.value = false;
    scanStore.clearBurstSelection();
    uiStore.pushToast(t('batch.genresAppliedToast', { count: res.updatedCount }), 'success');
  } finally {
    burstBusy.value = false;
  }
}

// ==================== MODALE DRY ISBN INCONNU (SCAN SIMPLE, RAFALE, RECHERCHE) ====================
const unknownIsbnModalOpen = ref(false);
const unknownIsbnValue = ref('');
const unknownIsbnSource = ref<'simple' | 'burst' | 'search'>('simple');

function openUnknownIsbnModal(isbn13: string, source: 'simple' | 'burst' | 'search'): void {
  unknownIsbnValue.value = isbn13;
  unknownIsbnSource.value = source;
  unknownIsbnModalOpen.value = true;
}

function handleUnknownIsbnCreated(book: BookView): void {
  const isbn = unknownIsbnValue.value;
  const source = unknownIsbnSource.value;
  unknownIsbnModalOpen.value = false;
  uiStore.pushToast(
    t('scan.unknownIsbnCreatedToast', { title: book.title, isbn: book.primaryIsbn13 || isbn }),
    'success'
  );
  if (source === 'burst') {
    scanStore.resolveBurstEntryWithCreatedBook(isbn, book);
    return;
  }
  scanStore.recordRecentSearchHistory({
    source: source === 'simple' ? 'simple' : 'search',
    action: book.ownershipStatus === 'owned' || book.ownershipStatus === 'wish' ? book.ownershipStatus : 'consulted',
    title: book.title,
    count: 1,
    bookId: book.id,
    isbn13: book.primaryIsbn13 ?? isbn,
    coverUrl: book.coverUrl
  });
  void router.push({
    path: `/book/${encodeURIComponent(book.id)}`,
    query: source === 'simple' ? { from: 'simple-scan' } : { from: 'search' }
  });
}

// ==================== ONGLET 3 : SCAN SIMPLE ====================
const simpleLoading = ref(false);

async function resolveAndOpenSimple(raw: string): Promise<void> {
  const isbn13 = isbnUtil.normalizeToIsbn13(raw);
  if (!isbn13) return;

  if (uiStore.isOffline) {
    await libraryStore.addPendingOfflineScan(isbn13);
    scanStore.recordRecentSearchHistory({
      source: 'simple',
      action: 'consulted',
      title: isbn13,
      count: 1,
      bookId: null,
      isbn13,
      coverUrl: null
    });
    uiStore.pushToast(t('scan.simpleOfflineSaved', { isbn: isbn13 }), 'warning');
    return;
  }

  simpleLoading.value = true;
  try {
    const book = await libraryStore.resolveIsbnPreview(isbn13, 'barcode_simple');
    if (book) {
      scanStore.recordRecentSearchHistory({
        source: 'simple',
        action: 'consulted',
        title: book.title,
        count: 1,
        bookId: book.id,
        isbn13: book.primaryIsbn13 ?? isbn13,
        coverUrl: book.coverUrl ?? null
      });
      await router.push({ path: `/book/${encodeURIComponent(book.id)}`, query: { from: 'simple-scan' } });
    } else {
      scanStore.recordRecentSearchHistory({
        source: 'simple',
        action: 'not_found',
        title: isbn13,
        count: 1,
        bookId: null,
        isbn13,
        coverUrl: null
      });
      openUnknownIsbnModal(isbn13, 'simple');
    }
  } finally {
    simpleLoading.value = false;
  }
}

function openSearchBook(bookId: string): void {
  const clicked = scanStore.searchBooks.find((b) => b.id === bookId);
  if (clicked) {
    scanStore.recordRecentSearchHistory({
      source: 'search',
      action: 'consulted',
      title: clicked.title,
      count: 1,
      bookId: clicked.id,
      isbn13: clicked.primaryIsbn13 ?? null,
      coverUrl: clicked.coverUrl ?? null
    });
  }
  libraryStore.setNavigationList(scanStore.searchBooks.map((b) => b.id));
  void router.push({ path: `/book/${encodeURIComponent(bookId)}`, query: { from: 'search' } });
}

// ==================== ONGLET 4 : RECHERCHE TEXTUELLE ====================
const importingExternalIsbn = ref<string | null>(null);
const pendingSearchSeriesHistory = ref<{
  action: 'owned' | 'wish';
  title: string;
  count: number;
  coverUrl: string | null;
} | null>(null);

const searchBatchCommitting = computed(
  () => scanStore.searchCommitting || Boolean(jobsStore.activeSeriesBatchCommitJob)
);

const activeSearchSeriesOption = computed(() => {
  const disc = scanStore.searchSeriesDiscovery;
  if (!disc || disc.options.length === 0) return null;
  return disc.options.find((o) => o.id === scanStore.searchSelectedSeriesOptionId) ?? disc.options[0] ?? null;
});

const searchSeriesHint = computed(() => {
  const disc = scanStore.searchSeriesDiscovery;
  if (!disc) return null;
  return disc.preselectedVolumes.length > 0
    ? t('scan.searchSeriesPickerHintSingle')
    : t('scan.searchSeriesPickerHintAll');
});

const searchOtherSeries = computed(() => {
  const pickerIds = new Set(
    (scanStore.searchSeriesDiscovery?.options ?? [])
      .map((o) => o.seriesId)
      .filter((id): id is string => Boolean(id))
  );
  if (pickerIds.size === 0) return scanStore.searchSeries;
  return scanStore.searchSeries.filter((s) => !pickerIds.has(s.id));
});

watch(
  () => jobsStore.activeSeriesBatchCommitJob,
  (nextJob, prevJob) => {
    if (prevJob && !nextJob) {
      const finished = jobsStore.jobs.find((j) => j.id === prevJob.id);
      if (pendingSearchSeriesHistory.value) {
        const meta = pendingSearchSeriesHistory.value;
        scanStore.recordRecentSearchHistory({
          source: 'search',
          ...meta
        });
        if (!finished || finished.status === 'done') {
          const msg = t(
            meta.action === 'wish' ? 'scan.commitSuccessBannerCountWish' : 'scan.commitSuccessBannerCountOwned',
            { count: meta.count }
          );
          scanStore.setCommitBanner(msg, meta.action);
        }
        pendingSearchSeriesHistory.value = null;
      }
      scanStore.clearSearchForm();
    }
  }
);

async function handleCommitSearchSeries(targetStatus: 'owned' | 'wish'): Promise<void> {
  if (scanStore.searchSelectedVolumes.length === 0 || scanStore.searchCommitting) return;
  const seriesTitle =
    activeSearchSeriesOption.value?.canonicalName ||
    scanStore.searchSeriesDiscovery?.querySeriesName ||
    t('scan.tabSearch');
  const seriesCover = activeSearchSeriesOption.value?.coverUrl ?? null;
  const selectedCount = scanStore.searchSelectedVolumes.length;

  try {
    const outcome = await scanStore.commitSearchSeriesSelection(targetStatus);
    if (outcome.queued) {
      pendingSearchSeriesHistory.value = {
        action: targetStatus,
        title: seriesTitle,
        count: outcome.targetCount || selectedCount,
        coverUrl: seriesCover
      };
      uiStore.pushToast(t('scan.searchSeriesCommitQueuedToast', { count: outcome.targetCount }), 'info');
    } else {
      if (outcome.unresolvedLabels.length > 0) {
        uiStore.pushToast(
          t('scan.searchSeriesCommitPartialToast', {
            count: outcome.committedCount,
            missing: outcome.unresolvedLabels.length
          }),
          'warning'
        );
      } else {
        uiStore.pushToast(t('scan.searchSeriesCommitDoneToast', { count: outcome.committedCount }), 'success');
      }
      scanStore.recordRecentSearchHistory({
        source: 'search',
        action: targetStatus,
        title: seriesTitle,
        count: outcome.committedCount || selectedCount,
        coverUrl: seriesCover
      });
      const doneCount = outcome.committedCount || selectedCount;
      scanStore.setCommitBanner(
        t(targetStatus === 'wish' ? 'scan.commitSuccessBannerCountWish' : 'scan.commitSuccessBannerCountOwned', {
          count: doneCount
        }),
        targetStatus
      );
      scanStore.clearSearchForm();
    }
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  }
}

const searchResultsRef = ref<HTMLElement | null>(null);
const searchResultsStatusRef = ref<HTMLElement | null>(null);
const searchResultsScroller = createResultsScrollController();

onBeforeUnmount(() => {
  searchResultsScroller.cancelPending();
});

const hasSearchResults = computed(
  () =>
    Boolean(scanStore.searchSeriesDiscovery?.options.length) ||
    scanStore.searchSeries.length > 0 ||
    scanStore.searchBooks.length > 0 ||
    scanStore.searchExternalBooks.length > 0
);

const searchTotalResultCount = computed(
  () =>
    (scanStore.searchSeriesDiscovery?.options.length ?? 0) +
    searchOtherSeries.value.length +
    scanStore.searchBooks.length +
    scanStore.searchExternalBooks.length
);

const searchedUnknownIsbn = computed<string | null>(() => {
  if (!scanStore.hasSearched || scanStore.searchLoading || hasSearchResults.value) return null;
  const rawIsbn = scanStore.searchForm.isbn.trim();
  if (!rawIsbn) return null;
  return isbnUtil.normalizeToIsbn13(rawIsbn);
});

async function handleRunCatalogSearch(): Promise<void> {
  scanStore.clearCommitBanner();
  blurActiveTextInput();
  try {
    await scanStore.runCatalogSearch();
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
    return;
  }
  if (searchedUnknownIsbn.value) {
    openUnknownIsbnModal(searchedUnknownIsbn.value, 'search');
    return;
  }
  if (scanStore.hasSearched && !scanStore.searchLoading) {
    await nextTick();
    await searchResultsScroller.scrollToResults(searchResultsRef.value, searchResultsStatusRef.value);
  }
}

function openManualCreateFromSearch(): void {
  const f = scanStore.searchForm;
  createPrefillHints.value = {
    title: f.title.trim() || undefined,
    series: f.series.trim() || undefined,
    volumeNumber: f.volumeNumber.trim() || undefined,
    author: f.author.trim() || undefined,
    publisher: f.publisher.trim() || undefined,
    isbn: f.isbn.trim() || undefined
  };
  createInitialStep.value = 'create';
  createPrefillVersion.value += 1;
  scanStore.activeTab = 'create';
  openCameraForTab('create', false);
  void router.replace({ path: '/scan', query: { tab: 'create' } });
}

async function handleCreateTabCompleted(book: BookView): Promise<void> {
  if (book.ownershipStatus === 'owned' || book.ownershipStatus === 'wish') {
    scanStore.recordRecentSearchHistory({
      source: 'search',
      action: book.ownershipStatus,
      title: book.title,
      count: 1,
      bookId: book.id,
      isbn13: book.primaryIsbn13 ?? null,
      coverUrl: book.coverUrl
    });
  }
  createPrefillHints.value = null;
  createInitialStep.value = 'search';
  createPrefillVersion.value += 1;
  await router.push(`/book/${encodeURIComponent(book.id)}`);
}

async function importExternalAndOpen(isbn13: string): Promise<void> {
  importingExternalIsbn.value = isbn13;
  try {
    const book = await libraryStore.resolveIsbnPreview(isbn13, 'text_search');
    if (book) {
      scanStore.recordRecentSearchHistory({
        source: 'search',
        action: 'consulted',
        title: book.title,
        count: 1,
        bookId: book.id,
        isbn13: book.primaryIsbn13 ?? isbn13,
        coverUrl: book.coverUrl ?? null
      });
      await router.push({ path: `/book/${encodeURIComponent(book.id)}`, query: { from: 'search' } });
    } else {
      scanStore.recordRecentSearchHistory({
        source: 'search',
        action: 'not_found',
        title: isbn13,
        count: 1,
        bookId: null,
        isbn13,
        coverUrl: null
      });
      openUnknownIsbnModal(isbn13, 'search');
    }
  } finally {
    importingExternalIsbn.value = null;
  }
}
</script>

<template>
  <section class="ds-stack">
    <div class="ds-page-head">
      <h1>{{ t('nav.scan') }}</h1>
    </div>

    <!-- Modes d'acquisition homogènes (boutons tactiles uniformes incluant Importer & Créer manuellement) -->
    <div class="scan-modes-grid" role="tablist">
      <button
        type="button"
        role="tab"
        class="scan-mode-btn"
        :class="{ 'scan-mode-btn--active': scanStore.activeTab === 'photo' }"
        :aria-selected="scanStore.activeTab === 'photo'"
        @click="selectTab('photo')"
      >
        <Sparkles :size="17" aria-hidden="true" />
        <span>{{ t('scan.tabPhoto') }}</span>
      </button>

      <button
        type="button"
        role="tab"
        class="scan-mode-btn"
        :class="{ 'scan-mode-btn--active': scanStore.activeTab === 'voice' }"
        :aria-selected="scanStore.activeTab === 'voice'"
        @click="selectTab('voice')"
      >
        <Mic :size="17" aria-hidden="true" />
        <span>{{ t('scan.tabVoice') }}</span>
      </button>

      <button
        type="button"
        role="tab"
        class="scan-mode-btn"
        :class="{ 'scan-mode-btn--active': scanStore.activeTab === 'burst' }"
        :aria-selected="scanStore.activeTab === 'burst'"
        @click="selectTab('burst')"
      >
        <ScanBarcode :size="17" aria-hidden="true" />
        <span>{{ t('scan.tabBurst') }}</span>
      </button>

      <button
        type="button"
        role="tab"
        class="scan-mode-btn"
        :class="{ 'scan-mode-btn--active': scanStore.activeTab === 'simple' }"
        :aria-selected="scanStore.activeTab === 'simple'"
        @click="selectTab('simple')"
      >
        <QrCode :size="17" aria-hidden="true" />
        <span>{{ t('scan.tabSimple') }}</span>
      </button>

      <button
        type="button"
        role="tab"
        class="scan-mode-btn"
        :class="{ 'scan-mode-btn--active': scanStore.activeTab === 'search' }"
        :aria-selected="scanStore.activeTab === 'search'"
        @click="selectTab('search')"
      >
        <Search :size="17" aria-hidden="true" />
        <span>{{ t('scan.tabSearch') }}</span>
      </button>

      <button
        type="button"
        role="tab"
        class="scan-mode-btn"
        :class="{ 'scan-mode-btn--active': scanStore.activeTab === 'import' }"
        :aria-selected="scanStore.activeTab === 'import'"
        @click="selectTab('import')"
      >
        <Upload :size="17" aria-hidden="true" />
        <span>{{ t('scan.tabImport') }}</span>
      </button>

      <button
        type="button"
        role="tab"
        class="scan-mode-btn"
        :class="{ 'scan-mode-btn--active': scanStore.activeTab === 'create' }"
        :aria-selected="scanStore.activeTab === 'create'"
        @click="selectTab('create')"
      >
        <PlusCircle :size="17" aria-hidden="true" />
        <span>{{ t('book.manualCreateBtn') }}</span>
      </button>
    </div>

    <!-- Bandeau vert de confirmation après ajout (Photo IA, Dictée IA, Rafale, Scan simple, Recherche) -->
    <div
      v-if="scanStore.lastCommitBanner"
      class="ds-banner ds-banner--success ds-row ds-row--between scan-success-banner"
      role="status"
      aria-live="polite"
    >
      <span class="ds-row">
        <CheckCircle2 :size="18" aria-hidden="true" />
        <strong>{{ scanStore.lastCommitBanner.message }}</strong>
      </span>
      <button
        type="button"
        class="ds-btn ds-btn--ghost ds-btn--sm"
        :aria-label="t('app.close')"
        @click="scanStore.clearCommitBanner()"
      >
        <X :size="15" aria-hidden="true" />
      </button>
    </div>

    <!-- ==================== ONGLET 1 : PHOTO IA 100 % SERVEUR ==================== -->
    <div v-if="scanStore.activeTab === 'photo'" class="ds-stack">
      <!-- Zone de capture (masquée uniquement quand on consulte un lot historique pour garder la page épurée) -->
      <div v-if="!isViewingHistory" class="ds-card ds-stack">
        <div class="ds-row photo-quota-row">
          <span class="ds-badge ds-badge--accent">
            {{
              t('scan.quotaBanner', {
                remaining: authStore.profile?.aiQuota.remaining ?? 0,
                limit: authStore.profile?.aiQuota.limit ?? 5
              })
            }}
          </span>
          <HelpTooltip :title="t('scan.quotaHelpTitle')" :text="t('scan.quotaHelpText')" />
        </div>

        <input
          ref="cameraPhotoInputRef"
          type="file"
          accept="image/*"
          capture="environment"
          class="scan-hidden-input"
          @change="handlePhotoFilesAdded"
        />
        <input
          ref="galleryPhotoInputRef"
          type="file"
          accept="image/*"
          multiple
          class="scan-hidden-input"
          @change="handlePhotoFilesAdded"
        />

        <!-- Boutons côte à côte façon V1 -->
        <div class="photo-capture-grid">
          <button
            type="button"
            class="photo-capture-tile photo-capture-tile--primary"
            :disabled="photoUploading"
            @click="cameraPhotoInputRef?.click()"
          >
            <Camera :size="24" :stroke-width="1.9" aria-hidden="true" />
            <span>{{ queuedPhotos.length > 0 ? t('scan.photoAddAnotherCamera') : t('scan.takePhoto') }}</span>
          </button>

          <button
            type="button"
            class="photo-capture-tile"
            :disabled="photoUploading"
            @click="galleryPhotoInputRef?.click()"
          >
            <ImageIcon :size="24" :stroke-width="1.9" aria-hidden="true" />
            <span>{{ queuedPhotos.length > 0 ? t('scan.photoAddAnotherGallery') : t('scan.pickGallery') }}</span>
          </button>
        </div>

        <!-- File d'attente multi-photos avant lancement -->
        <div v-if="queuedPhotos.length > 0" class="photo-staging ds-panel ds-stack--sm">
          <strong>{{ t('scan.photoQueuedTitle', { count: queuedPhotos.length }) }}</strong>

          <div class="photo-staging__grid">
            <div v-for="photo in queuedPhotos" :key="photo.id" class="photo-staging__thumb">
              <img :src="photo.dataUrl" :alt="t('scan.tabPhoto')" />
              <button
                type="button"
                class="photo-staging__remove"
                :aria-label="t('scan.photoRemoveQueued')"
                @click="removeQueuedPhoto(photo.id)"
              >
                <X :size="14" aria-hidden="true" />
              </button>
            </div>
          </div>

          <label class="ds-checkbox photo-notify-toggle">
            <input
              type="checkbox"
              :checked="notifyOnComplete"
              :disabled="notifyEnabling || photoUploading"
              @change="handleToggleNotify"
            />
            <Bell :size="15" aria-hidden="true" />
            <span>{{ t('scan.photoNotifyToggle') }}</span>
          </label>

          <button
            type="button"
            class="ds-btn ds-btn--primary ds-btn--lg photo-launch-btn"
            :disabled="photoUploading"
            @click="handleLaunchPhotoBatch"
          >
            <Sparkles :size="18" aria-hidden="true" />
            {{
              photoUploading
                ? t('scan.photoLaunchingBtn')
                : t('scan.photoLaunchBatchBtn', { count: queuedPhotos.length })
            }}
          </button>
        </div>

        <!-- Aide discrète dépliable -->
        <details class="ds-accordion">
          <summary>{{ t('scan.photoHelpSummary') }}</summary>
          <p class="ds-text-muted photo-help-details">{{ t('scan.photoHelpDetails') }}</p>
        </details>
      </div>

      <!-- Bandeau de retour si on consulte un lot historique -->
      <div v-if="isViewingHistory && displayedPhotoJob" class="ds-banner ds-banner--info ds-row ds-row--between">
        <span>
          {{ t('scan.photoHistoryViewingBanner', { date: formatPhotoDate(displayedPhotoJob.createdAt) }) }}
        </span>
        <button type="button" class="ds-btn ds-btn--sm" @click="closeHistoryJob">
          {{ t('scan.photoHistoryBackBtn') }}
        </button>
      </div>

      <!-- Sélecteur de photo si plusieurs lots Photo IA actifs non archivés en parallèle -->
      <div v-if="!isViewingHistory && jobsStore.activePhotoJobs.length > 1" class="ds-row photo-batch-switcher">
        <button
          v-for="(job, idx) in jobsStore.activePhotoJobs"
          :key="job.id"
          type="button"
          class="ds-btn ds-btn--sm"
          :class="{ 'ds-btn--primary': displayedPhotoJob?.id === job.id }"
          @click="selectedActiveJobId = job.id"
        >
          {{ t('scan.tabPhoto') }} #{{ jobsStore.activePhotoJobs.length - idx }}
        </button>
      </div>

      <!-- Barre d'ajout lot Photo IA en cours (composant unique DRY + bouton Arrêter avec choix) -->
      <LibraryCommitProgressCard
        v-if="jobsStore.activePhotoCommitJob"
        :done="jobsStore.activePhotoCommitJob.progressDone"
        :total="jobsStore.activePhotoCommitJob.progressTotal"
        :hint="t('scan.photoCommitLockHint')"
        cancellable
        :busy="cancellingPhotoJob"
        @cancel="openCancelPhotoModal('photo_commit')"
      />

      <!-- Résultats du lot Photo IA actif ou historique (masqués pendant l'ajout en bibliothèque) -->
      <template v-if="displayedPhotoJob && !jobsStore.activePhotoCommitJob">
        <div class="ds-panel ds-row ds-row--between photo-status-bar">
          <strong>
            {{
              displayedPhotoJob.status === 'error'
                ? t('scan.photoBannerError')
                : displayedPhotoJob.status === 'done'
                  ? t('scan.photoBannerDone', {
                      done: displayedPhotoJob.progressDone,
                      total: Math.max(1, displayedPhotoJob.progressTotal)
                    })
                  : t('scan.photoBannerRunning', {
                      done: displayedPhotoJob.progressDone,
                      total: Math.max(1, displayedPhotoJob.progressTotal)
                    })
            }}
          </strong>

          <div class="ds-row">
            <button
              v-if="isPhotoJobLocked"
              type="button"
              class="ds-btn ds-btn--danger ds-btn--sm"
              :disabled="cancellingPhotoJob"
              @click="openCancelPhotoModal('photo_ocr')"
            >
              {{ t('scan.stopJobBtn') }}
            </button>
            <button
              v-if="displayedPhotoJob.status === 'error'"
              type="button"
              class="ds-btn ds-btn--primary ds-btn--sm"
              :disabled="photoRetryingOcr"
              @click="handleRetryOcr"
            >
              <RefreshCw :size="14" aria-hidden="true" />
              {{ photoRetryingOcr ? t('app.loading') : t('scan.photoRetryOcrBtn') }}
            </button>
            <button
              v-if="!isPhotoJobLocked && unresolvedItems.length > 0"
              type="button"
              class="ds-btn ds-btn--sm"
              @click="handleRetryFailed"
            >
              <RefreshCw :size="14" aria-hidden="true" />
              {{ t('scan.retryAllFailed', { count: unresolvedItems.length }) }}
            </button>
            <button
              v-if="!isPhotoJobLocked"
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--sm"
              @click="handleClearActivePhotoJob"
            >
              <Trash2 :size="14" aria-hidden="true" />
              {{ isViewingHistory ? t('app.delete') : t('scan.clearBatch') }}
            </button>
          </div>
        </div>

        <!-- Verrouillage UI tant que l'analyse Photo IA n'est pas terminée (évite toute modification prématurée) -->
        <div v-if="isPhotoJobLocked" class="ds-card ds-stack photo-locked-card" role="status">
          <p class="ds-text-muted photo-locked-card__hint">{{ t('scan.photoLockProgressHint') }}</p>
          <div v-if="photoResult?.previewUrl" class="photo-locked-card__preview">
            <img :src="photoResult.previewUrl" :alt="t('scan.photoAnalyzedPreviewTitle')" />
          </div>
        </div>

        <div
          v-else-if="displayedPhotoJob.status === 'done' && photoResult?.stoppedEarly"
          class="ds-banner ds-banner--info"
          role="status"
        >
          {{ t('scan.photoStoppedPartialNotice', { count: photoResult.items.length }) }}
        </div>

        <div v-if="displayedPhotoJob.errorMessage" class="ds-banner ds-banner--danger ds-row ds-row--between" role="alert">
          <span>{{ displayedPhotoJob.errorMessage }}</span>
          <button
            v-if="displayedPhotoJob.status === 'error'"
            type="button"
            class="ds-btn ds-btn--sm"
            :disabled="photoRetryingOcr"
            @click="handleRetryOcr"
          >
            {{ photoRetryingOcr ? t('app.loading') : t('scan.photoRetryOcrBtn') }}
          </button>
        </div>

        <!-- Résultats affichés UNIQUEMENT une fois l'analyse terminée (ou arrêtée avec conservation) -->
        <template v-if="!isPhotoJobLocked">
        <!-- Identifiés -->
        <div v-if="identifiedItems.length > 0" class="ds-card ds-stack">
          <h2>{{ t('scan.identifiedSection', { count: identifiedItems.length }) }}</h2>
          <div class="ds-stack--sm">
            <div v-for="item in identifiedItems" :key="item.id" class="ds-panel photo-item-row">
              <label class="photo-item-check" @click.stop>
                <input
                  type="checkbox"
                  :checked="item.selected"
                  :disabled="item.ignored || !item.selectedOptionIsbn13"
                  @change="togglePhotoItemSelected(item)"
                />
              </label>
              <button type="button" class="photo-item-btn" @click="activePhotoItemId = item.id">
                <span class="photo-item-cover">
                  <img
                    v-if="getPhotoItemCoverUrl(item)"
                    :src="getPhotoItemCoverUrl(item)!"
                    :alt="getPhotoItemDisplayTitle(item)"
                    loading="lazy"
                  />
                  <span v-else class="photo-item-cover__placeholder">
                    {{ getPhotoItemDisplayTitle(item).slice(0, 2).toUpperCase() }}
                  </span>
                </span>
                <span class="photo-item-text">
                  <strong>{{ getPhotoItemDisplayTitle(item) }}</strong>
                  <span class="ds-text-muted">{{ getPhotoItemSubtitle(item) }}</span>
                  <span
                    v-if="item.editedFields || item.committedAction || item.alreadyStatus !== 'none' || item.ignored"
                    class="ds-chips"
                  >
                    <span v-if="item.editedFields" class="ds-badge ds-badge--accent">
                      {{ t('scan.photoEditItemBadge') }}
                    </span>
                    <span v-if="item.committedAction === 'owned'" class="ds-badge ds-badge--success">
                      {{ t('scan.photoActionBadgeOwned') }}
                    </span>
                    <span v-else-if="item.committedAction === 'wish'" class="ds-badge ds-badge--accent">
                      {{ t('scan.photoActionBadgeWish') }}
                    </span>
                    <span v-else-if="item.alreadyStatus === 'owned'" class="ds-badge ds-badge--success">
                      {{ t('book.statusOwned') }}
                    </span>
                    <span v-else-if="item.alreadyStatus === 'wish'" class="ds-badge ds-badge--accent">
                      {{ t('book.statusWished') }}
                    </span>
                    <span v-if="item.ignored" class="ds-badge">
                      {{ t('scan.photoIgnoredBadge') }}
                    </span>
                  </span>
                </span>
              </button>
            </div>
          </div>
        </div>

        <!-- À vérifier -->
        <div v-if="doubtItems.length > 0" class="ds-card ds-stack">
          <h2>{{ t('scan.doubtSection', { count: doubtItems.length }) }}</h2>
          <div class="ds-stack--sm">
            <div v-for="item in doubtItems" :key="item.id" class="ds-panel photo-item-row">
              <label class="photo-item-check" @click.stop>
                <input
                  type="checkbox"
                  :checked="item.selected"
                  :disabled="item.ignored || !item.selectedOptionIsbn13"
                  @change="togglePhotoItemSelected(item)"
                />
              </label>
              <button type="button" class="photo-item-btn" @click="activePhotoItemId = item.id">
                <span class="photo-item-cover">
                  <img
                    v-if="getPhotoItemCoverUrl(item)"
                    :src="getPhotoItemCoverUrl(item)!"
                    :alt="getPhotoItemDisplayTitle(item)"
                    loading="lazy"
                  />
                  <span v-else class="photo-item-cover__placeholder">
                    {{ item.hint.title.slice(0, 2).toUpperCase() }}
                  </span>
                </span>
                <span class="photo-item-text">
                  <strong>{{ getPhotoItemDisplayTitle(item) }}</strong>
                  <span class="ds-text-muted">{{ getPhotoItemSubtitle(item) }}</span>
                  <span
                    v-if="item.editedFields || item.committedAction || item.alreadyStatus !== 'none' || item.ignored"
                    class="ds-chips"
                  >
                    <span v-if="item.editedFields" class="ds-badge ds-badge--accent">
                      {{ t('scan.photoEditItemBadge') }}
                    </span>
                    <span v-if="item.committedAction === 'owned'" class="ds-badge ds-badge--success">
                      {{ t('scan.photoActionBadgeOwned') }}
                    </span>
                    <span v-else-if="item.committedAction === 'wish'" class="ds-badge ds-badge--accent">
                      {{ t('scan.photoActionBadgeWish') }}
                    </span>
                    <span v-else-if="item.alreadyStatus === 'owned'" class="ds-badge ds-badge--success">
                      {{ t('book.statusOwned') }}
                    </span>
                    <span v-else-if="item.alreadyStatus === 'wish'" class="ds-badge ds-badge--accent">
                      {{ t('book.statusWished') }}
                    </span>
                    <span v-if="item.ignored" class="ds-badge">
                      {{ t('scan.photoIgnoredBadge') }}
                    </span>
                  </span>
                </span>
              </button>
            </div>
          </div>
        </div>

        <!-- Non identifiés -->
        <div v-if="unresolvedItems.length > 0" class="ds-card ds-stack">
          <h2>{{ t('scan.unresolvedSection', { count: unresolvedItems.length }) }}</h2>
          <div class="ds-stack--sm">
            <div v-for="item in unresolvedItems" :key="item.id" class="ds-panel photo-item-row">
              <button type="button" class="photo-item-btn" @click="activePhotoItemId = item.id">
                <span class="photo-item-cover">
                  <img
                    v-if="getPhotoItemCoverUrl(item)"
                    :src="getPhotoItemCoverUrl(item)!"
                    :alt="item.hint.title"
                    loading="lazy"
                  />
                  <span v-else class="photo-item-cover__placeholder">
                    {{ item.hint.title.slice(0, 2).toUpperCase() }}
                  </span>
                </span>
                <span class="photo-item-text">
                  <strong>{{ item.hint.title }}</strong>
                  <span class="ds-text-muted">
                    {{ getPhotoItemSubtitle(item) !== '—' ? getPhotoItemSubtitle(item) : t('scan.wrongReferenceBtn') }}
                  </span>
                  <span v-if="item.ignored" class="ds-chips">
                    <span class="ds-badge">{{ t('scan.photoIgnoredBadge') }}</span>
                  </span>
                </span>
              </button>
            </div>
          </div>
        </div>

        <!-- Barre d'action flottante pour valider la sélection Photo IA (accessible même en scrollant) -->
        <BatchActionBar
          :custom-count="selectedPhotoCount"
          @clear="
            photoResult?.items.forEach((it) => {
              if (it.selected) void togglePhotoItemSelected(it);
            })
          "
        >
          <template #actions>
            <button
              type="button"
              class="ds-btn ds-btn--primary ds-btn--sm"
              :disabled="photoCommitting || Boolean(jobsStore.activePhotoCommitJob)"
              @click="handleCommitPhoto('owned')"
            >
              {{ t('scan.photoCommitOwnedBtn', { count: selectedPhotoCount }) }}
            </button>
            <button
              type="button"
              class="ds-btn ds-btn--sm"
              :disabled="photoCommitting || Boolean(jobsStore.activePhotoCommitJob)"
              @click="handleCommitPhoto('wish')"
            >
              {{ t('scan.photoCommitWishBtn', { count: selectedPhotoCount }) }}
            </button>
          </template>
        </BatchActionBar>

        <PhotoItemModal
          :open="Boolean(activePhotoItem)"
          :job-id="displayedPhotoJob.id"
          :item="activePhotoItem"
          :preview-url="photoResult?.previewUrl ?? null"
          @close="activePhotoItemId = null"
        />
        </template>
      </template>

      <!-- Historique Photo IA replié par défaut (30 jours glissants) -->
      <details v-if="!isViewingHistory" class="ds-card ds-accordion photo-history-accordion">
        <summary class="photo-history-accordion__summary">
          <span class="ds-row">
            <Clock :size="17" aria-hidden="true" />
            <strong>{{ t('scan.photoHistoryTitle') }} ({{ jobsStore.photoHistory.length }})</strong>
          </span>
          <span class="ds-text-muted photo-history-retention">
            {{ t('scan.photoHistoryRetentionHint') }}
          </span>
        </summary>

        <div class="photo-history-accordion__body">
          <p v-if="jobsStore.photoHistory.length === 0" class="ds-text-muted">
            {{ t('scan.photoHistoryEmpty') }}
          </p>

          <div v-else class="photo-history-list">
            <button
              v-for="entry in photoHistoryEntries"
              :key="entry.job.id"
              type="button"
              class="ds-panel photo-history-card"
              @click="openHistoryJob(entry.job.id)"
            >
              <span class="photo-history-card__thumb">
                <img
                  v-if="entry.summary.previewUrl"
                  :src="entry.summary.previewUrl"
                  :alt="t('scan.tabPhoto')"
                  loading="lazy"
                />
                <Camera v-else :size="20" aria-hidden="true" />
              </span>

              <span class="photo-history-card__info">
                <span class="ds-row ds-row--between">
                  <strong>{{ formatPhotoDate(entry.job.createdAt) }}</strong>
                  <span
                    v-if="entry.job.status === 'running' || entry.job.status === 'pending'"
                    class="ds-badge ds-badge--accent"
                  >
                    {{ entry.job.progressDone }}/{{ Math.max(1, entry.job.progressTotal) }}
                  </span>
                  <span v-else-if="entry.job.status === 'error'" class="ds-badge ds-badge--danger">
                    {{ t('scan.photoBannerError') }}
                  </span>
                </span>
                <span class="ds-text-muted photo-history-card__summary">
                  {{
                    t('scan.photoHistorySummary', {
                      owned: entry.summary.owned,
                      wish: entry.summary.wish,
                      ignored: entry.summary.ignored,
                      total: entry.summary.total
                    })
                  }}
                </span>
              </span>
            </button>
          </div>
        </div>
      </details>
    </div>

    <!-- ==================== ONGLET 1B : DICTÉE VOCALE IA 100 % SERVEUR ==================== -->
    <VoiceDictationPanel v-else-if="scanStore.activeTab === 'voice'" />

    <!-- ==================== ONGLET 2 : MODE RAFALE ==================== -->
    <div v-else-if="scanStore.activeTab === 'burst'" class="ds-stack">
      <LibraryCommitProgressCard v-if="burstCommitting" />

      <template v-else>
        <div class="ds-card ds-row ds-row--between">
          <button type="button" class="ds-btn ds-btn--primary" @click="burstCameraOpen = true">
            <ScanBarcode :size="17" aria-hidden="true" />
            {{ t('scan.burstOpenCameraBtn') }}
          </button>
          <button
            v-if="scanStore.burstItems.length > 0"
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm"
            @click="scanStore.clearBurstItems()"
          >
            {{ t('scan.burstClearBtn') }}
          </button>
        </div>

        <p v-if="scanStore.burstItems.length === 0" class="ds-card ds-text-muted">
          {{ t('scan.burstEmpty') }}
        </p>

        <div v-else class="ds-media-grid">
          <template v-for="entry in scanStore.burstItems" :key="entry.isbn13">
            <BookCard
              v-if="entry.book"
              :book="entry.book"
              selectable
              :selected="burstSelectedSet.has(entry.book.id)"
              :selection-mode="burstSelectedSet.size > 0"
              @toggle-select="(id) => scanStore.toggleBurstBookSelection(id)"
              @open="openBurstBook"
            />
            <div v-else class="ds-panel ds-row ds-row--between">
              <div>
                <strong>{{ entry.isbn13 }}</strong>
                <p class="ds-text-muted">
                  {{ entry.status === 'resolving' ? t('app.loading') : t('scan.burstNotFoundLabel') }}
                </p>
              </div>
              <div class="ds-row">
                <button
                  v-if="entry.status === 'not_found'"
                  type="button"
                  class="ds-btn ds-btn--sm"
                  @click="openUnknownIsbnModal(entry.isbn13, 'burst')"
                >
                  {{ t('book.manualCreateBtn') }}
                </button>
                <button
                  type="button"
                  class="ds-btn ds-btn--ghost ds-btn--sm"
                  :aria-label="t('app.delete')"
                  @click="scanStore.removeBurstItem(entry.isbn13)"
                >
                  <X :size="15" aria-hidden="true" />
                </button>
              </div>
            </div>
          </template>
        </div>

        <RecentSearchHistoryAccordion />

        <BatchActionBar
          :selected-books="burstSelectedBooks"
          @action="handleBurstBatchAction"
          @open-genres="burstGenreOpen = true"
          @clear="scanStore.clearBurstSelection()"
        />
      </template>

      <CameraBarcodeModal
        :open="burstCameraOpen"
        mode="burst"
        :flash-state="burstFlash"
        :scanned-count="scanStore.burstItems.length"
        :last-scanned-label="lastBurstLabel"
        @close="burstCameraOpen = false"
        @detected="handleBurstCapture"
      />

      <ConfirmDeleteModal
        :open="burstDeleteOpen"
        :books="burstSelectedBooks"
        :busy="burstBusy"
        @close="burstDeleteOpen = false"
        @confirm="confirmBurstDelete"
      />

      <LendModal
        :open="burstLendOpen"
        :book-count="filterEligibleBooksForBatchAction(burstSelectedBooks, 'LEND').length"
        :contacts="libraryStore.contacts"
        :busy="burstBusy"
        @close="burstLendOpen = false"
        @confirm="confirmBurstLend"
      />

      <BatchGenreModal
        :open="burstGenreOpen"
        :book-count="burstSelectedBooks.length"
        :default-genres="authStore.profile?.defaultGenres ?? []"
        :busy="burstBusy"
        @close="burstGenreOpen = false"
        @confirm="confirmBurstGenres"
        @add-default-genre="(g) => authStore.updateDefaultGenres('add', g)"
      />
    </div>

    <!-- ==================== ONGLET 3 : SCAN SIMPLE ==================== -->
    <div v-else-if="scanStore.activeTab === 'simple'" class="ds-stack">
      <div class="ds-card ds-stack">
        <button
          type="button"
          class="ds-btn ds-btn--primary ds-btn--lg"
          :disabled="simpleLoading"
          @click="simpleCameraOpen = true"
        >
          <Camera :size="18" aria-hidden="true" />
          {{ simpleLoading ? t('app.loading') : t('scan.openSimpleCamera') }}
        </button>

        <CameraBarcodeModal
          :open="simpleCameraOpen"
          mode="simple"
          :banner-message="scanStore.lastCommitBanner?.message ?? ''"
          @close="simpleCameraOpen = false"
          @detected="resolveAndOpenSimple"
        />
      </div>

      <RecentSearchHistoryAccordion />
    </div>

    <!-- ==================== ONGLET 4 : RECHERCHE TEXTUELLE MULTI-CRITÈRES ==================== -->
    <div v-else-if="scanStore.activeTab === 'search'" class="ds-stack">
      <LibraryCommitProgressCard
        v-if="searchBatchCommitting"
        :done="jobsStore.activeSeriesBatchCommitJob?.progressDone"
        :total="jobsStore.activeSeriesBatchCommitJob?.progressTotal"
      />

      <template v-else>
      <form class="ds-card ds-stack" @submit.prevent="handleRunCatalogSearch">
        <div class="ds-grid-2">
          <div class="ds-field">
            <label class="ds-label" for="s-title">{{ t('scan.fieldTitle') }}</label>
            <input id="s-title" v-model="scanStore.searchForm.title" type="text" class="ds-input" />
          </div>
          <div class="ds-field">
            <label class="ds-label" for="s-series">{{ t('scan.fieldSeries') }}</label>
            <input id="s-series" v-model="scanStore.searchForm.series" type="text" class="ds-input" />
          </div>
        </div>

        <div class="ds-grid-3">
          <div class="ds-field">
            <label class="ds-label" for="s-vol">{{ t('scan.fieldVolume') }}</label>
            <input id="s-vol" v-model="scanStore.searchForm.volumeNumber" type="text" class="ds-input" />
          </div>
          <div class="ds-field">
            <label class="ds-label" for="s-author">{{ t('scan.fieldAuthor') }}</label>
            <input id="s-author" v-model="scanStore.searchForm.author" type="text" class="ds-input" />
          </div>
          <div class="ds-field">
            <label class="ds-label" for="s-collection">{{ t('scan.fieldCollection') }}</label>
            <input id="s-collection" v-model="scanStore.searchForm.collection" type="text" class="ds-input" />
          </div>
        </div>

        <div class="ds-grid-2">
          <div class="ds-field">
            <label class="ds-label" for="s-publisher">{{ t('scan.fieldPublisher') }}</label>
            <input id="s-publisher" v-model="scanStore.searchForm.publisher" type="text" class="ds-input" />
          </div>
          <div class="ds-field">
            <label class="ds-label" for="s-isbn">{{ t('scan.fieldIsbn') }}</label>
            <input id="s-isbn" v-model="scanStore.searchForm.isbn" type="text" class="ds-input" />
          </div>
        </div>

        <div class="ds-row ds-row--between">
          <button type="button" class="ds-btn" @click="scanStore.clearSearchForm()">
            {{ t('app.clear') }}
          </button>
          <button type="submit" class="ds-btn ds-btn--primary" :disabled="scanStore.searchLoading">
            <Search :size="16" aria-hidden="true" />
            {{ scanStore.searchLoading ? t('app.loading') : t('app.search') }}
          </button>
        </div>
      </form>

      <div
        v-if="scanStore.hasSearched && !scanStore.searchLoading"
        ref="searchResultsRef"
        class="ds-stack search-results-section"
      >
        <p
          ref="searchResultsStatusRef"
          tabindex="-1"
          role="status"
          aria-live="polite"
          class="search-results-status"
        >
          {{
            hasSearchResults
              ? t('scan.searchResultsSummaryFound', { count: searchTotalResultCount })
              : t('scan.searchResultsSummaryEmpty')
          }}
        </p>

        <div v-if="!hasSearchResults" class="ds-card ds-stack">
          <p class="ds-text-muted scan-empty-msg">
            {{
              searchedUnknownIsbn
                ? t('scan.searchUnknownIsbnPrompt', { isbn: searchedUnknownIsbn })
                : t('scan.searchEmpty')
            }}
          </p>
          <div>
            <button
              v-if="searchedUnknownIsbn"
              type="button"
              class="ds-btn ds-btn--primary ds-btn--sm"
              @click="openUnknownIsbnModal(searchedUnknownIsbn, 'search')"
            >
              {{ t('scan.searchUnknownIsbnBtn') }}
            </button>
            <button
              v-else
              type="button"
              class="ds-btn ds-btn--primary ds-btn--sm"
              @click="openManualCreateFromSearch"
            >
              {{ t('scan.lookupCreateManualBtn') }}
            </button>
          </div>
        </div>

        <!-- Sélecteur unifié de série & tomes (même ergonomie que Dictée IA & Photo IA) -->
        <div
          v-if="scanStore.searchSeriesDiscovery && scanStore.searchSeriesDiscovery.options.length > 0"
          class="ds-stack"
        >
          <h2 class="scan-section-heading">{{ t('scan.searchSeriesPickerTitle') }}</h2>

          <SeriesVolumePicker
            id-prefix="search-series"
            :title-fallback="scanStore.searchSeriesDiscovery.querySeriesName"
            :series-options="scanStore.searchSeriesDiscovery.options"
            :selected-option-id="scanStore.searchSelectedSeriesOptionId"
            :selected-volumes="scanStore.searchSelectedVolumes"
            :subtitle-hint="searchSeriesHint"
            :requested-edition-hint="
              Boolean(scanStore.searchForm.publisher.trim() || scanStore.searchForm.collection.trim())
            "
            :disabled="scanStore.searchCommitting || Boolean(jobsStore.activeSeriesBatchCommitJob)"
            @select-option="(optId) => scanStore.selectSearchSeriesOption(optId)"
            @update:selected-volumes="(vols) => scanStore.setSearchSelectedVolumes(vols)"
          >
            <template v-if="activeSearchSeriesOption?.seriesId" #header-actions>
              <router-link
                :to="`/series/${encodeURIComponent(activeSearchSeriesOption.seriesId)}`"
                class="ds-btn ds-btn--ghost ds-btn--sm"
              >
                {{ t('scan.searchSeriesOpenLocalBtn') }}
              </router-link>
            </template>

            <template #footer>
              <div class="search-series-commit-bar">
                <span class="search-series-commit-summary">
                  {{ t('scan.voice.selectedCountSummary', { count: scanStore.searchSelectedVolumes.length }) }}
                </span>
                <div class="ds-row search-series-commit-actions">
                  <button
                    type="button"
                    class="ds-btn ds-btn--primary"
                    :disabled="
                      scanStore.searchCommitting ||
                      Boolean(jobsStore.activeSeriesBatchCommitJob) ||
                      scanStore.searchSelectedVolumes.length === 0
                    "
                    @click="handleCommitSearchSeries('owned')"
                  >
                    {{ t('scan.voice.commitOwnedBtn', { count: scanStore.searchSelectedVolumes.length }) }}
                  </button>
                  <button
                    type="button"
                    class="ds-btn"
                    :disabled="
                      scanStore.searchCommitting ||
                      Boolean(jobsStore.activeSeriesBatchCommitJob) ||
                      scanStore.searchSelectedVolumes.length === 0
                    "
                    @click="handleCommitSearchSeries('wish')"
                  >
                    {{ t('scan.voice.commitWishBtn', { count: scanStore.searchSelectedVolumes.length }) }}
                  </button>
                </div>
              </div>
            </template>
          </SeriesVolumePicker>
        </div>

        <div v-if="searchOtherSeries.length > 0" class="ds-stack">
          <h2>{{ t('scan.searchSeriesHeader', { count: searchOtherSeries.length }) }}</h2>
          <div class="ds-media-grid">
            <SeriesCard
              v-for="ser in searchOtherSeries"
              :key="ser.id"
              :series="ser"
              @open="(id) => router.push(`/series/${encodeURIComponent(id)}`)"
            />
          </div>
        </div>

        <div v-if="scanStore.searchBooks.length > 0" class="ds-stack">
          <h2>{{ t('scan.searchBooksHeader', { count: scanStore.searchBooks.length }) }}</h2>
          <div class="ds-media-grid">
            <BookCard
              v-for="book in scanStore.searchBooks"
              :key="book.id"
              :book="book"
              @open="openSearchBook"
            />
          </div>
        </div>

        <component
          :is="
            scanStore.searchSeriesDiscovery && scanStore.searchSeriesDiscovery.options.length > 0
              ? 'details'
              : 'div'
          "
          v-if="scanStore.searchExternalBooks.length > 0"
          :class="
            scanStore.searchSeriesDiscovery && scanStore.searchSeriesDiscovery.options.length > 0
              ? 'ds-card ds-accordion'
              : 'ds-stack'
          "
        >
          <summary v-if="scanStore.searchSeriesDiscovery && scanStore.searchSeriesDiscovery.options.length > 0">
            {{ t('scan.searchExternalCollapsedBtn', { count: scanStore.searchExternalBooks.length }) }}
          </summary>
          <h2 v-else>{{ t('scan.searchExternalHeader', { count: scanStore.searchExternalBooks.length }) }}</h2>

          <div
            class="ds-stack--sm"
            :class="{
              'ds-accordion__body': Boolean(
                scanStore.searchSeriesDiscovery && scanStore.searchSeriesDiscovery.options.length > 0
              )
            }"
          >
            <div
              v-for="hit in scanStore.searchExternalBooks"
              :key="hit.isbn13"
              class="ds-panel ds-row ds-row--between"
            >
              <div>
                <div class="ds-row">
                  <strong>{{ hit.title }}</strong>
                  <span v-if="hit.isIntegral" class="ds-badge ds-badge--accent">
                    {{
                      hit.includedVolumes && hit.includedVolumes.length > 0
                        ? t('book.integralRangeLabel', { range: hit.includedVolumes.join(', ') })
                        : t('book.integralLabel')
                    }}
                  </span>
                  <span v-if="(hit.editionCount ?? 1) > 1" class="ds-badge">
                    {{ t('scan.searchExternalEditionsCount', { count: hit.editionCount ?? 1 }) }}
                  </span>
                </div>
                <p class="ds-text-muted">
                  <span v-if="hit.seriesName">{{ hit.seriesName }}</span>
                  <span v-if="hit.volumeNumber && !hit.isIntegral"> T.{{ hit.volumeNumber }}</span>
                  <span v-if="hit.authors.length > 0">
                    · {{ hit.authors.length > 2 ? `${hit.authors.slice(0, 2).join(', ')}, …` : hit.authors.join(', ') }}
                  </span>
                  <span v-if="hit.publisher"> · {{ hit.publisher }}</span>
                  <span> · {{ hit.isbn13 }}</span>
                </p>
              </div>
              <button
                type="button"
                class="ds-btn ds-btn--sm"
                :disabled="importingExternalIsbn === hit.isbn13"
                @click="importExternalAndOpen(hit.isbn13)"
              >
                {{ importingExternalIsbn === hit.isbn13 ? t('app.loading') : t('scan.searchImportBtn') }}
              </button>
            </div>
          </div>
        </component>

        <div v-if="hasSearchResults" class="search-manual-fallback">
          <button
            type="button"
            class="ds-btn ds-btn--soft ds-btn--sm"
            @click="openManualCreateFromSearch"
          >
            {{ t('scan.lookupStillCreateManualBtn') }}
          </button>
        </div>
      </div>

      <RecentSearchHistoryAccordion />
      </template>
    </div>

    <!-- ==================== ONGLET 5 : IMPORTER (CSV / JSON / XLSX) ==================== -->
    <div v-else-if="scanStore.activeTab === 'import'" class="ds-stack">
      <CollectionImportPanel id-prefix="scan-import" />
    </div>

    <!-- ==================== ONGLET 6 : CRÉER UN LIVRE ==================== -->
    <BookCreatePanel
      v-else
      :initial-isbn="createQueryIsbn"
      :prefill-hints="createPrefillHints"
      :initial-step="createInitialStep"
      :prefill-version="createPrefillVersion"
      @created="handleCreateTabCompleted"
    />

    <!-- Modale DRY partagée pour tout ISBN inconnu (Scan simple, Mode Rafale, Recherche texte) -->
    <UnknownIsbnModal
      :open="unknownIsbnModalOpen"
      :isbn="unknownIsbnValue"
      @close="unknownIsbnModalOpen = false"
      @created="handleUnknownIsbnCreated"
    />

    <!-- Modale DRY d'annulation avec choix pour Photo IA (analyse OCR & ajout lot) -->
    <CancelJobModal
      :open="cancelPhotoModalOpen && Boolean(cancelTargetPhotoJob)"
      :kind="cancelPhotoKind"
      :processed-count="cancelTargetPhotoJob?.progressDone ?? 0"
      :total-count="cancelTargetPhotoJob?.progressTotal ?? 0"
      :busy="cancellingPhotoJob"
      @close="cancelPhotoModalOpen = false"
      @confirm="handleConfirmCancelPhotoJob"
    />
  </section>
</template>

<style scoped>
.photo-lock-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.photo-lock-banner__hint {
  font-size: 0.85rem;
  opacity: 0.9;
}

.photo-locked-card__hint {
  margin: 0;
}

.search-manual-fallback {
  display: flex;
  justify-content: flex-end;
}

.photo-locked-card__preview {
  max-width: 240px;
  border-radius: var(--radius-md);
  overflow: hidden;
  border: 1px solid var(--border-subtle);
}

.photo-locked-card__preview img {
  width: 100%;
  height: auto;
  display: block;
}

.scan-empty-msg {
  margin: 0;
}

.scan-modes-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-2);
}

@media (min-width: 640px) {
  .scan-modes-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

.scan-mode-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  min-block-size: var(--target-size);
  padding: 0.55rem 0.75rem;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-strong);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 0.86rem;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  box-shadow: var(--shadow-sm);
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.scan-mode-btn:hover {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent);
  text-decoration: none;
}

.scan-mode-btn--active {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--text-on-accent);
}

.scan-mode-btn--active:hover {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
  color: var(--text-on-accent);
}

.scan-hidden-input {
  display: none;
}

.scan-grow-input {
  flex: 1;
  min-width: 180px;
}

.photo-capture-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-3);
}

.photo-capture-tile {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  padding: var(--space-4) var(--space-3);
  min-block-size: 96px;
  border-radius: var(--radius-lg);
  border: 1.5px solid var(--border-strong);
  background: var(--bg-subtle);
  color: var(--text-primary);
  font-weight: 600;
  font-size: 0.88rem;
  text-align: center;
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease, transform 0.12s ease;
}

.photo-capture-tile:hover:not(:disabled) {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent);
}

.photo-capture-tile--primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--text-on-accent);
}

.photo-capture-tile--primary:hover:not(:disabled) {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
  color: var(--text-on-accent);
}

.photo-staging__grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(84px, 1fr));
  gap: var(--space-2);
}

.photo-staging__thumb {
  position: relative;
  aspect-ratio: 1;
  border-radius: var(--radius-md);
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}

.photo-staging__thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.photo-staging__remove {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 26px;
  height: 26px;
  border-radius: var(--radius-pill);
  border: none;
  background: var(--bg-backdrop);
  color: var(--text-on-accent);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.photo-notify-toggle {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  font-size: 0.9rem;
  cursor: pointer;
}

.photo-launch-btn {
  width: 100%;
}

.photo-help-details {
  margin: var(--space-2) 0 0;
  font-size: 0.86rem;
}

.photo-batch-switcher {
  flex-wrap: wrap;
}

.photo-status-bar {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.photo-item-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
}

.photo-item-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-inline-size: 40px;
  min-block-size: 40px;
  cursor: pointer;
  flex-shrink: 0;
}

.photo-item-check input {
  width: 18px;
  height: 18px;
  accent-color: var(--accent);
}

.photo-item-btn {
  flex: 1;
  display: flex;
  align-items: center;
  gap: var(--space-3);
  border: none;
  background: transparent;
  padding: 0;
  text-align: left;
  cursor: pointer;
  color: var(--text-primary);
  min-width: 0;
}

.photo-item-cover {
  width: 46px;
  min-width: 46px;
  aspect-ratio: 2 / 3;
  border-radius: var(--radius-sm);
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
  display: flex;
  align-items: center;
  justify-content: center;
}

.photo-item-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.photo-item-cover__placeholder {
  font-size: 0.75rem;
  font-weight: 700;
  color: var(--text-muted);
}

.photo-item-text {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  min-width: 0;
}

.photo-quota-row {
  align-items: center;
  gap: var(--space-2);
}

.photo-history-accordion {
  padding: var(--space-3) var(--space-4);
}

.photo-history-accordion__summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  cursor: pointer;
}

.photo-history-accordion__body {
  margin-top: var(--space-3);
}

.photo-history-retention {
  font-size: 0.8rem;
}

.photo-history-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.photo-history-card {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  width: 100%;
  text-align: left;
  cursor: pointer;
  color: var(--text-primary);
  transition: border-color 0.15s ease, background-color 0.15s ease;
}

.photo-history-card:hover {
  border-color: var(--accent-border);
  background: var(--accent-soft);
}

.photo-history-card__thumb {
  width: 52px;
  height: 52px;
  border-radius: var(--radius-sm);
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  flex-shrink: 0;
}

.photo-history-card__thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.photo-history-card__info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.photo-history-card__summary {
  font-size: 0.82rem;
}

.scan-section-heading {
  margin: 0;
  font-size: var(--text-h3);
  color: var(--text-primary);
}

.search-series-commit-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.search-series-commit-summary {
  font-size: 0.88rem;
  font-weight: 700;
  color: var(--text-primary);
}

.search-series-commit-actions {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.search-results-section {
  scroll-margin-top: calc(var(--header-height) + env(safe-area-inset-top, 0px) + var(--space-3));
}

.search-results-status {
  margin: 0;
  font-size: 0.86rem;
  font-weight: 600;
  color: var(--text-secondary);
}

.search-results-status:focus:not(:focus-visible) {
  outline: none;
}
</style>

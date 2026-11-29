<!-- src/client/components/scan/VoiceDictationPanel.vue -->
<!-- Dictée vocale IA en 2 temps :
     1. Enregistrement audio natif (MediaRecorder + graphe d'amplitude temps réel Web Audio API + Pause/Reprendre + WakeLock)
     2. Transcription streaming mot à mot modifiable au clavier (+ suite vocale sur le même crédit IA)
     3. Analyse serveur (`voice_ai`) + arbitrage visuel (pastilles de tomes avec manquants simplement décochés) + validation (`voice_commit`). -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  Info,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  Type
} from '@lucide/vue';
import HelpTooltip from '../base/HelpTooltip.vue';
import { apiRequest, ApiClientError } from '../../api/client';
import { useAuthStore } from '../../stores/auth.store';
import { useJobsStore } from '../../stores/jobs.store';
import { useUiStore } from '../../stores/ui.store';
import type {
  BackgroundJobView,
  VoiceJobResultPayload,
  VoiceResolvedBookItem,
  VoiceResolvedSeriesItem,
  VoiceSeriesOption,
  VoiceSeriesVolumeOption
} from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

const MAX_RECORDING_SECONDS = 240; // 4 min par prise (~800 Ko en 28 kbps)
const WARN_SECONDS = 210; // Alerte visuelle douce à 3 min 30
const SILENCE_WARNING_AFTER_MS = 4000;
const WAVE_BAR_COUNT = 44;

type RecorderPhase = 'idle' | 'recording' | 'paused' | 'transcribing';

const authStore = useAuthStore();
const jobsStore = useJobsStore();
const uiStore = useUiStore();

const phase = ref<RecorderPhase>('idle');
const helpOpen = ref(false);
const textInputOpen = ref(false);
const transcriptText = ref('');
const sessionToken = ref<string | null>(null);
const elapsedSec = ref(0);
const silentWarning = ref(false);
const recorderError = ref('');
const analyzingSubmit = ref(false);
const committing = ref(false);
const activeVolumeHint = ref<Record<string, string>>({});
const failedCoverUrls = ref<Record<string, boolean>>({});

const waveCanvasRef = ref<HTMLCanvasElement | null>(null);
const transcriptTextareaRef = ref<HTMLTextAreaElement | null>(null);

// État matériel interne (nettoyé sur stop / unmount)
let mediaStream: MediaStream | null = null;
let mediaRecorder: MediaRecorder | null = null;
let audioChunks: Blob[] = [];
let selectedMimeType = 'audio/webm';
let audioContext: AudioContext | null = null;
let analyserNode: AnalyserNode | null = null;
let rafId: number | null = null;
let timerInterval: ReturnType<typeof setInterval> | null = null;
let wakeLockSentinel: { release?: () => Promise<void> } | null = null;
let waveformLevels: number[] = Array(WAVE_BAR_COUNT).fill(0.06);
let lastNonSilentAt = 0;
let lastWaveSampleAt = 0;
let cancelledByUser = false;

const supportsAudioRecording = computed(() => {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return (
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof window.MediaRecorder !== 'undefined'
  );
});

const latestVoiceJob = computed<BackgroundJobView | null>(() => jobsStore.latestVoiceJob);
const activeCommitJob = computed<BackgroundJobView | null>(() => jobsStore.activeVoiceCommitJob);

const voiceResult = computed<VoiceJobResultPayload | null>(() => {
  const raw = latestVoiceJob.value?.result;
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<VoiceJobResultPayload>;
  return {
    transcript: typeof obj.transcript === 'string' ? obj.transcript : '',
    items: Array.isArray(obj.items) ? obj.items : [],
    committedAt: obj.committedAt ?? null,
    committedCount: typeof obj.committedCount === 'number' ? obj.committedCount : undefined,
    unresolvedLabels: Array.isArray(obj.unresolvedLabels) ? obj.unresolvedLabels : undefined
  };
});

const seriesItems = computed<VoiceResolvedSeriesItem[]>(() =>
  (voiceResult.value?.items ?? []).filter((it): it is VoiceResolvedSeriesItem => it.kind === 'series')
);

const bookItems = computed<VoiceResolvedBookItem[]>(() =>
  (voiceResult.value?.items ?? []).filter((it): it is VoiceResolvedBookItem => it.kind === 'book')
);

const totalSelectedToCommit = computed(() => {
  let count = 0;
  for (const s of seriesItems.value) {
    if (!s.ignored && s.selectedSeriesOptionId) {
      count += s.selectedVolumes.length;
    }
  }
  for (const b of bookItems.value) {
    if (!b.ignored && b.selected && b.selectedOptionIsbn13) {
      count += 1;
    }
  }
  return count;
});

const formattedElapsed = computed(() => {
  const m = Math.floor(elapsedSec.value / 60);
  const s = elapsedSec.value % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
});

const formattedMax = computed(() => {
  const m = Math.floor(MAX_RECORDING_SECONDS / 60);
  const s = MAX_RECORDING_SECONDS % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
});

const isNearLimit = computed(() => elapsedSec.value >= WARN_SECONDS);

function updateQuotaLocally(quota?: { monthKey: string; used: number; limit: number; remaining: number }): void {
  if (!quota || !authStore.profile) return;
  authStore.profile.aiQuota = { ...quota };
}

function pickSupportedAudioMime(): string {
  if (typeof window === 'undefined' || typeof window.MediaRecorder === 'undefined') return 'audio/webm';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
    'audio/ogg'
  ];
  for (const mime of candidates) {
    if (typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

async function acquireWakeLock(): Promise<void> {
  try {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
    };
    if (nav.wakeLock && typeof nav.wakeLock.request === 'function') {
      wakeLockSentinel = await nav.wakeLock.request('screen');
    }
  } catch {
    wakeLockSentinel = null;
  }
}

async function releaseWakeLock(): Promise<void> {
  try {
    await wakeLockSentinel?.release?.();
  } catch {
    // ignore
  } finally {
    wakeLockSentinel = null;
  }
}

function drawWaveform(): void {
  const canvas = waveCanvasRef.value;
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(200, Math.floor(rect.width));
  const height = Math.max(48, Math.floor(rect.height));
  if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
    canvas.width = width * dpr;
    canvas.height = height * dpr;
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  const styles = getComputedStyle(canvas);
  const activeColor =
    phase.value === 'paused'
      ? (styles.getPropertyValue('--border-strong').trim() || '#94a3b8')
      : isNearLimit.value
        ? (styles.getPropertyValue('--danger').trim() || '#dc2626')
        : (styles.getPropertyValue('--accent').trim() || '#2563eb');
  const subtleColor = styles.getPropertyValue('--border-subtle').trim() || '#e5eaf1';

  const count = waveformLevels.length;
  const gap = 3;
  const barWidth = Math.max(2.5, (width - gap * (count - 1)) / count);
  const midY = height / 2;

  for (let i = 0; i < count; i++) {
    const level = Math.max(0.06, Math.min(1, waveformLevels[i] ?? 0.06));
    const barHeight = Math.max(4, level * (height - 8));
    const x = i * (barWidth + gap);
    const y = midY - barHeight / 2;
    const radius = Math.min(barWidth / 2, barHeight / 2);

    ctx.fillStyle = level > 0.11 ? activeColor : subtleColor;
    ctx.beginPath();
    ctx.roundRect(x, y, barWidth, barHeight, radius);
    ctx.fill();
  }

  ctx.restore();
}

function startWaveformLoop(): void {
  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const timeDomain = analyserNode ? new Uint8Array(analyserNode.fftSize) : null;

  const tick = (nowMs: number) => {
    if (phase.value !== 'recording' && phase.value !== 'paused') {
      rafId = null;
      return;
    }

    if (phase.value === 'recording' && analyserNode && timeDomain) {
      const sampleGap = prefersReducedMotion ? 180 : 65;
      if (nowMs - lastWaveSampleAt >= sampleGap) {
        lastWaveSampleAt = nowMs;
        analyserNode.getByteTimeDomainData(timeDomain);
        let sumSq = 0;
        for (let i = 0; i < timeDomain.length; i++) {
          const centered = (timeDomain[i] - 128) / 128;
          sumSq += centered * centered;
        }
        const rms = Math.sqrt(sumSq / timeDomain.length);
        // Amplification douce pour rendre la voix parlée très lisible visuellement
        const normalized = Math.min(1, Math.max(0.06, rms * 4.8));

        if (rms > 0.015) {
          lastNonSilentAt = nowMs;
          silentWarning.value = false;
        } else if (lastNonSilentAt > 0 && nowMs - lastNonSilentAt >= SILENCE_WARNING_AFTER_MS) {
          silentWarning.value = true;
        }

        waveformLevels = [...waveformLevels.slice(1), normalized];
        drawWaveform();
      }
    } else if (phase.value === 'paused') {
      drawWaveform();
    }

    rafId = requestAnimationFrame(tick);
  };

  rafId = requestAnimationFrame(tick);
}

function stopMediaHardware(): void {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  if (audioContext) {
    void audioContext.close().catch(() => undefined);
    audioContext = null;
    analyserNode = null;
  }
  if (mediaStream) {
    for (const track of mediaStream.getTracks()) {
      track.stop();
    }
    mediaStream = null;
  }
  mediaRecorder = null;
  void releaseWakeLock();
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Impossible de lire l’enregistrement audio.'));
    reader.readAsDataURL(blob);
  });
}

async function startRecording(): Promise<void> {
  recorderError.value = '';
  silentWarning.value = false;
  cancelledByUser = false;

  if (!supportsAudioRecording.value) {
    recorderError.value = t('scan.voice.micNotSupported');
    textInputOpen.value = true;
    return;
  }

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });
  } catch {
    recorderError.value = t('scan.voice.micPermissionDenied');
    textInputOpen.value = true;
    return;
  }

  audioChunks = [];
  elapsedSec.value = 0;
  waveformLevels = Array(WAVE_BAR_COUNT).fill(0.06);
  lastNonSilentAt = performance.now();
  lastWaveSampleAt = 0;

  // Web Audio API pour le graphe d'amplitude temps réel
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AudioCtx) {
      audioContext = new AudioCtx();
      const source = audioContext.createMediaStreamSource(mediaStream);
      analyserNode = audioContext.createAnalyser();
      analyserNode.fftSize = 256;
      analyserNode.smoothingTimeConstant = 0.72;
      source.connect(analyserNode);
    }
  } catch {
    audioContext = null;
    analyserNode = null;
  }

  const chosenMime = pickSupportedAudioMime();
  selectedMimeType = chosenMime || 'audio/webm';
  const options: MediaRecorderOptions = { audioBitsPerSecond: 28_000 };
  if (chosenMime) options.mimeType = chosenMime;

  try {
    mediaRecorder = new MediaRecorder(mediaStream, options);
  } catch {
    mediaRecorder = new MediaRecorder(mediaStream);
    selectedMimeType = mediaRecorder.mimeType || 'audio/webm';
  }

  mediaRecorder.ondataavailable = (ev: BlobEvent) => {
    if (ev.data && ev.data.size > 0) {
      audioChunks.push(ev.data);
    }
  };

  mediaRecorder.onstop = () => {
    const duration = elapsedSec.value;
    const chunksCopy = [...audioChunks];
    const mime = (mediaRecorder?.mimeType || selectedMimeType || 'audio/webm').split(';')[0].trim();
    stopMediaHardware();

    if (cancelledByUser) {
      phase.value = 'idle';
      return;
    }

    if (duration < 1 || chunksCopy.length === 0) {
      phase.value = 'idle';
      recorderError.value = t('scan.voice.tooShortError');
      return;
    }

    const blob = new Blob(chunksCopy, { type: mime });
    void uploadAndStreamTranscription(blob, mime, duration);
  };

  mediaRecorder.start(400);
  phase.value = 'recording';
  void acquireWakeLock();

  timerInterval = setInterval(() => {
    if (phase.value === 'recording') {
      elapsedSec.value += 1;
      if (elapsedSec.value >= MAX_RECORDING_SECONDS) {
        uiStore.pushToast(t('scan.voice.maxDurationReached'), 'info');
        finishAndTranscribe();
      }
    }
  }, 1000);

  await nextTick();
  drawWaveform();
  startWaveformLoop();
}

function togglePauseRecording(): void {
  if (!mediaRecorder) return;
  if (phase.value === 'recording' && mediaRecorder.state === 'recording') {
    mediaRecorder.pause();
    phase.value = 'paused';
    silentWarning.value = false;
    drawWaveform();
    void releaseWakeLock();
  } else if (phase.value === 'paused' && mediaRecorder.state === 'paused') {
    mediaRecorder.resume();
    phase.value = 'recording';
    lastNonSilentAt = performance.now();
    void acquireWakeLock();
  }
}

function cancelRecording(): void {
  cancelledByUser = true;
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
  } else {
    stopMediaHardware();
    phase.value = 'idle';
  }
}

function finishAndTranscribe(): void {
  cancelledByUser = false;
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
  }
}

async function uploadAndStreamTranscription(blob: Blob, mimeType: string, durationSec: number): Promise<void> {
  phase.value = 'transcribing';
  recorderError.value = '';
  textInputOpen.value = true;

  const existingPrefix = transcriptText.value.trim();
  const basePrefix = existingPrefix ? `${existingPrefix}\n` : '';
  let streamedBuffer = '';

  try {
    const audioDataUrl = await blobToDataUrl(blob);
    const res = await fetch('/api/jobs/voice/transcribe', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream'
      },
      body: JSON.stringify({
        audioDataUrl,
        mimeType,
        sessionToken: sessionToken.value ?? undefined,
        durationSec
      })
    });

    if (!res.ok) {
      const errData = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new Error(errData?.error?.message || `Erreur HTTP ${res.status}`);
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/event-stream') && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';

      const handleBlock = (block: string) => {
        const lines = block.split(/\r?\n/);
        let eventName = 'message';
        const dataParts: string[] = [];
        for (const line of lines) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataParts.push(line.slice(5).trim());
        }
        if (dataParts.length === 0) return;
        const parsed = JSON.parse(dataParts.join('\n')) as Record<string, unknown>;

        if (eventName === 'chunk' && typeof parsed.text === 'string') {
          streamedBuffer += parsed.text;
          transcriptText.value = `${basePrefix}${streamedBuffer}`;
        } else if (eventName === 'done') {
          if (typeof parsed.transcript === 'string' && parsed.transcript.trim()) {
            transcriptText.value = `${basePrefix}${parsed.transcript.trim()}`;
          }
          if (typeof parsed.sessionToken === 'string') {
            sessionToken.value = parsed.sessionToken;
          }
          if (parsed.quota && typeof parsed.quota === 'object') {
            updateQuotaLocally(parsed.quota as { monthKey: string; used: number; limit: number; remaining: number });
          }
        } else if (eventName === 'error') {
          throw new Error(
            typeof parsed.message === 'string' ? parsed.message : t('scan.voice.genericTranscribeError')
          );
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        let sepIdx = sseBuffer.search(/\r?\n\r?\n/);
        while (sepIdx >= 0) {
          const block = sseBuffer.slice(0, sepIdx);
          sseBuffer = sseBuffer.slice(sepIdx).replace(/^\r?\n\r?\n/, '');
          handleBlock(block);
          sepIdx = sseBuffer.search(/\r?\n\r?\n/);
        }
      }
      sseBuffer += decoder.decode();
      if (sseBuffer.trim()) {
        handleBlock(sseBuffer);
      }
    } else {
      const data = (await res.json()) as {
        transcript: string;
        sessionToken: string;
        quota?: { monthKey: string; used: number; limit: number; remaining: number };
      };
      transcriptText.value = `${basePrefix}${(data.transcript || '').trim()}`;
      sessionToken.value = data.sessionToken;
      updateQuotaLocally(data.quota);
    }

    await nextTick();
    transcriptTextareaRef.value?.focus();
  } catch (err) {
    recorderError.value = err instanceof Error ? err.message : t('scan.voice.genericTranscribeError');
    uiStore.pushToast(recorderError.value, 'error');
  } finally {
    phase.value = 'idle';
  }
}

async function submitAnalyzeTranscript(): Promise<void> {
  const clean = transcriptText.value.trim();
  if (clean.length < 2) return;
  analyzingSubmit.value = true;
  recorderError.value = '';
  try {
    const res = await apiRequest<{
      ok: true;
      job: BackgroundJobView;
      sessionToken: string;
      quota: { monthKey: string; used: number; limit: number; remaining: number };
    }>('/api/jobs/voice/analyze', {
      method: 'POST',
      body: {
        transcript: clean,
        sessionToken: sessionToken.value ?? undefined
      }
    });
    sessionToken.value = res.sessionToken;
    updateQuotaLocally(res.quota);
    jobsStore.upsertJob(res.job);
  } catch (err) {
    const msg = err instanceof ApiClientError ? err.message : t('scan.voice.genericAnalyzeError');
    recorderError.value = msg;
    uiStore.pushToast(msg, 'error');
  } finally {
    analyzingSubmit.value = false;
  }
}

function getActiveSeriesOption(item: VoiceResolvedSeriesItem): VoiceSeriesOption | null {
  return item.seriesOptions.find((o) => o.id === item.selectedSeriesOptionId) ?? item.seriesOptions[0] ?? null;
}

function seriesModeBadge(mode: VoiceResolvedSeriesItem['rawIntent']['selectionMode']): string {
  if (mode === 'all') return t('scan.voice.modeAllBadge');
  if (mode === 'all_except') return t('scan.voice.modeAllExceptBadge');
  return t('scan.voice.modeIncludeListBadge');
}

async function patchVoiceItem(
  itemId: string,
  patch: {
    selectedSeriesOptionId?: string | null;
    selectedVolumes?: string[];
    selectedOptionIsbn13?: string | null;
    selected?: boolean;
    ignored?: boolean;
  }
): Promise<void> {
  const job = latestVoiceJob.value;
  if (!job) return;
  try {
    const res = await apiRequest<{ ok: true; job: BackgroundJobView }>(
      `/api/jobs/voice/${encodeURIComponent(job.id)}/items/${encodeURIComponent(itemId)}`,
      { method: 'PATCH', body: patch }
    );
    jobsStore.upsertJob(res.job);
  } catch (err) {
    const msg = err instanceof ApiClientError ? err.message : t('scan.voice.genericSaveError');
    uiStore.pushToast(msg, 'error');
  }
}

function toggleSeriesVolume(item: VoiceResolvedSeriesItem, volLabel: string, volTitle: string): void {
  activeVolumeHint.value = {
    ...activeVolumeHint.value,
    [item.id]: t('scan.voice.volumeTooltip', { vol: volLabel, title: volTitle })
  };
  const set = new Set(item.selectedVolumes);
  if (set.has(volLabel)) set.delete(volLabel);
  else set.add(volLabel);
  void patchVoiceItem(item.id, { selectedVolumes: Array.from(set) });
}

function selectAllSeriesVolumes(item: VoiceResolvedSeriesItem): void {
  const opt = getActiveSeriesOption(item);
  if (!opt) return;
  const all = opt.volumes.filter((v) => !v.isHorsSerie).map((v) => v.volumeLabel);
  void patchVoiceItem(item.id, { selectedVolumes: all });
}

function unselectAllSeriesVolumes(item: VoiceResolvedSeriesItem): void {
  void patchVoiceItem(item.id, { selectedVolumes: [] });
}

function selectSeriesOption(item: VoiceResolvedSeriesItem, optionId: string): void {
  if (!optionId || optionId === item.selectedSeriesOptionId) return;
  void patchVoiceItem(item.id, { selectedSeriesOptionId: optionId });
}

function formatSeriesSourceLabel(source: VoiceSeriesOption['source']): string {
  if (source === 'local') return t('scan.voice.seriesEditionSourceLocal');
  if (source === 'wikidata') return t('scan.voice.seriesEditionSourceWikidata');
  return t('scan.voice.seriesEditionSourceBnf');
}

function formatSeriesOptionMeta(opt: VoiceSeriesOption): string {
  const parts: string[] = [];
  if (opt.publisher) parts.push(opt.publisher);
  const col = opt.collectionName || (opt.editionSignature && opt.editionSignature !== opt.publisher ? opt.editionSignature : null);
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

function resolveVolumeCoverSrc(vol: VoiceSeriesVolumeOption): string | null {
  if (vol.coverUrl?.startsWith('/api/covers/')) return vol.coverUrl;
  if (vol.isbn13) return `/api/covers/preview/${encodeURIComponent(vol.isbn13)}`;
  return vol.coverUrl ?? null;
}

function resolveSeriesOptionCoverSrc(opt: VoiceSeriesOption | null): string | null {
  if (!opt) return null;
  if (opt.coverUrl?.startsWith('/api/covers/')) return opt.coverUrl;
  const repLocal = opt.volumes.find((v) => !v.isHorsSerie && v.coverUrl?.startsWith('/api/covers/'));
  if (repLocal?.coverUrl) return repLocal.coverUrl;
  const repIsbn =
    opt.volumes.find((v) => !v.isHorsSerie && Boolean(v.isbn13))?.isbn13 ??
    opt.volumes.find((v) => Boolean(v.isbn13))?.isbn13 ??
    null;
  if (repIsbn) return `/api/covers/preview/${encodeURIComponent(repIsbn)}`;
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
    new RegExp(`^${normSeries.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(?:[-–—:,]|tome|vol\\.?|t\\.?)?\\s*\\d*$`, 'i').test(
      cleanT
    )
  ) {
    return false;
  }
  return !/^(?:tome|vol\.?|volume|t\.?|n°|#)?\s*\d+$/i.test(cleanT);
}

function changeBookCandidate(item: VoiceResolvedBookItem, ev: Event): void {
  const target = ev.target as HTMLSelectElement;
  void patchVoiceItem(item.id, { selectedOptionIsbn13: target.value, selected: true });
}

async function commitVoiceSelection(targetStatus: 'owned' | 'wish'): Promise<void> {
  const job = latestVoiceJob.value;
  if (!job || totalSelectedToCommit.value === 0) return;
  committing.value = true;
  try {
    const res = await apiRequest<{
      ok: true;
      queued: boolean;
      targetCount: number;
      commitJob?: BackgroundJobView;
      job: BackgroundJobView;
    }>(`/api/jobs/voice/${encodeURIComponent(job.id)}/commit`, {
      method: 'POST',
      body: { targetStatus, archiveAfterCommit: false }
    });
    if (res.commitJob) {
      jobsStore.upsertJob(res.commitJob);
    }
    jobsStore.upsertJob(res.job);
  } catch (err) {
    const msg = err instanceof ApiClientError ? err.message : t('scan.voice.genericCommitError');
    uiStore.pushToast(msg, 'error');
  } finally {
    committing.value = false;
  }
}

async function startFreshDictation(): Promise<void> {
  const job = latestVoiceJob.value;
  if (job) {
    try {
      const res = await apiRequest<{ ok: true; job: BackgroundJobView }>(
        `/api/jobs/voice/${encodeURIComponent(job.id)}/archive`,
        { method: 'POST' }
      );
      jobsStore.upsertJob(res.job);
    } catch {
      // ignore
    }
  }
  transcriptText.value = '';
  sessionToken.value = null;
  textInputOpen.value = false;
  recorderError.value = '';
  activeVolumeHint.value = {};
  failedCoverUrls.value = {};
}

// Notifie l'utilisateur dès que `voice_commit` se termine
watch(
  () => voiceResult.value?.committedAt,
  (newVal, oldVal) => {
    if (newVal && newVal !== oldVal) {
      const count = voiceResult.value?.committedCount ?? 0;
      uiStore.pushToast(t('scan.voice.commitDoneToast', { count }), 'success');
    }
  }
);

onBeforeUnmount(() => {
  cancelledByUser = true;
  stopMediaHardware();
});
</script>

<template>
  <div class="ds-stack">
    <!-- ==================== ÉTAPE 1 & 2 : CAPTURE VOCALE + RELECTURE TEXTE ==================== -->
    <div v-if="!latestVoiceJob || latestVoiceJob.status === 'error'" class="ds-card ds-stack">
      <!-- Barre haute sobre : quota à gauche, onglet « Explications » dépliable à droite -->
      <div class="ds-row ds-row--between voice-quota-row">
        <div class="ds-row voice-quota-left">
          <span class="ds-badge ds-badge--accent">
            {{
              t('scan.quotaBanner', {
                remaining: authStore.profile?.aiQuota.remaining ?? 0,
                limit: authStore.profile?.aiQuota.limit ?? 30
              })
            }}
          </span>
          <HelpTooltip :title="t('scan.quotaHelpTitle')" :text="t('scan.quotaHelpText')" />
        </div>

        <button
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm voice-help-toggle"
          :aria-expanded="helpOpen"
          aria-controls="voice-help-drawer"
          @click="helpOpen = !helpOpen"
        >
          <Info :size="15" aria-hidden="true" />
          <span>{{ t('scan.voice.helpToggleBtn') }}</span>
          <ChevronDown
            :size="15"
            aria-hidden="true"
            class="voice-help-chevron"
            :class="{ 'voice-help-chevron--open': helpOpen }"
          />
        </button>
      </div>

      <!-- Panneau d'explications regroupées, replié par défaut -->
      <div v-if="helpOpen" id="voice-help-drawer" class="voice-help-drawer ds-stack">
        <div class="voice-help-item">
          <strong>{{ t('scan.voice.tipTitle') }}</strong>
          <p>{{ t('scan.voice.tipBody') }}</p>
        </div>
        <div class="voice-help-item">
          <strong>{{ t('scan.voice.exampleLabel') }}</strong>
          <p>{{ t('scan.voice.exampleText') }}</p>
        </div>
        <p class="voice-privacy-note">{{ t('scan.voice.privacyNote') }}</p>
      </div>

      <!-- Erreur job précédent (si relance souhaitée) -->
      <div v-if="latestVoiceJob?.status === 'error'" class="voice-error-box" role="alert">
        <strong>{{ t('scan.voice.jobErrorTitle') }}</strong>
        <p>{{ latestVoiceJob.errorMessage || t('app.unknownError') }}</p>
        <div class="ds-row">
          <button
            v-if="transcriptText.trim()"
            type="button"
            class="ds-btn ds-btn--primary ds-btn--sm"
            :disabled="analyzingSubmit"
            @click="submitAnalyzeTranscript"
          >
            {{ t('scan.voice.retryAnalyzeBtn') }}
          </button>
          <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" @click="startFreshDictation">
            {{ t('scan.voice.resetBtn') }}
          </button>
        </div>
      </div>

      <!-- Zone d'enregistrement actif (Graphe d'amplitude + Pause/Reprendre + Chrono) -->
      <div v-if="phase === 'recording' || phase === 'paused'" class="voice-recorder-box">
        <div class="voice-recorder-head">
          <span class="voice-rec-pill" :class="{ 'voice-rec-pill--paused': phase === 'paused' }" aria-live="polite">
            <span class="voice-rec-dot" aria-hidden="true"></span>
            {{ phase === 'paused' ? t('scan.voice.pausedStatus') : t('scan.voice.recordingStatus') }}
          </span>
          <span class="voice-timer" :class="{ 'voice-timer--warn': isNearLimit }">
            {{ formattedElapsed }} / {{ formattedMax }}
          </span>
        </div>

        <canvas ref="waveCanvasRef" class="voice-waveform" height="64" aria-hidden="true"></canvas>

        <p v-if="silentWarning" class="voice-silent-alert" role="status" aria-live="polite">
          <AlertTriangle :size="15" aria-hidden="true" />
          <span>{{ t('scan.voice.silentMicWarning') }}</span>
        </p>

        <div class="voice-controls-row">
          <button type="button" class="ds-btn ds-btn--ghost" @click="cancelRecording">
            <Trash2 :size="16" aria-hidden="true" />
            <span>{{ t('scan.voice.cancelBtn') }}</span>
          </button>

          <button type="button" class="ds-btn" @click="togglePauseRecording">
            <Play v-if="phase === 'paused'" :size="16" aria-hidden="true" />
            <Pause v-else :size="16" aria-hidden="true" />
            <span>{{ phase === 'paused' ? t('scan.voice.resumeBtn') : t('scan.voice.pauseBtn') }}</span>
          </button>

          <button type="button" class="ds-btn ds-btn--primary" @click="finishAndTranscribe">
            <Square :size="15" aria-hidden="true" />
            <span>{{ t('scan.voice.finishTranscribeBtn') }}</span>
          </button>
        </div>
      </div>

      <!-- État streaming transcription -->
      <div v-else-if="phase === 'transcribing'" class="voice-transcribing-box">
        <div class="ds-row">
          <Sparkles :size="18" aria-hidden="true" />
          <strong>{{ t('scan.voice.transcribingTitle') }}</strong>
        </div>
        <progress class="voice-progress" :aria-label="t('scan.voice.transcribingTitle')"></progress>
        <p class="ds-text-muted">{{ t('scan.voice.transcribingHint') }}</p>
      </div>

      <!-- Bouton principal de lancement micro (sobre et épuré) -->
      <div v-else class="voice-hero-actions">
        <button
          type="button"
          class="voice-start-tile"
          :disabled="analyzingSubmit"
          @click="startRecording"
        >
          <span class="voice-mic-circle" aria-hidden="true">
            <Mic :size="28" :stroke-width="1.9" />
          </span>
          <span class="voice-start-label">
            {{ transcriptText.trim() ? t('scan.voice.appendVoiceBtn') : t('scan.voice.startBtn') }}
          </span>
        </button>

        <button
          v-if="!textInputOpen && !transcriptText.trim()"
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm voice-type-toggle"
          @click="textInputOpen = true"
        >
          <Type :size="15" aria-hidden="true" />
          <span>{{ t('scan.voice.typeDirectlyBtn') }}</span>
        </button>
      </div>

      <!-- Erreur locale micro / transcription -->
      <p v-if="recorderError" class="voice-inline-error" role="alert">
        {{ recorderError }}
      </p>

      <!-- Étape 2 : Zone de texte éditable (alimentée en streaming + retouche clavier) -->
      <div v-if="textInputOpen || transcriptText.trim() || phase === 'transcribing'" class="voice-transcript-block">
        <label for="voice-transcript-input" class="voice-transcript-label">
          {{ t('scan.voice.transcriptLabel') }}
        </label>
        <p id="voice-transcript-hint" class="ds-text-muted voice-transcript-hint">
          {{ t('scan.voice.transcriptHint') }}
        </p>
        <textarea
          id="voice-transcript-input"
          ref="transcriptTextareaRef"
          v-model="transcriptText"
          class="ds-input voice-transcript-textarea"
          :placeholder="t('scan.voice.transcriptPlaceholder')"
          :readonly="phase === 'transcribing'"
          aria-describedby="voice-transcript-hint"
          rows="5"
        ></textarea>

        <div class="ds-row ds-row--between voice-analyze-bar">
          <button
            v-if="transcriptText.trim() && phase === 'idle'"
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm"
            @click="startFreshDictation"
          >
            <RotateCcw :size="15" aria-hidden="true" />
            <span>{{ t('scan.voice.resetBtn') }}</span>
          </button>
          <span v-else></span>

          <button
            type="button"
            class="ds-btn ds-btn--primary"
            :disabled="phase !== 'idle' || analyzingSubmit || transcriptText.trim().length < 2"
            @click="submitAnalyzeTranscript"
          >
            <Sparkles :size="16" aria-hidden="true" />
            <span>{{ analyzingSubmit ? t('scan.voice.analyzingBtn') : t('scan.voice.analyzeBtn') }}</span>
          </button>
        </div>
      </div>
    </div>

    <!-- ==================== JOB ANALYSE EN COURS (SSE) ==================== -->
    <div
      v-if="latestVoiceJob && (latestVoiceJob.status === 'pending' || latestVoiceJob.status === 'running')"
      class="ds-card ds-stack"
    >
      <div class="ds-row">
        <Sparkles :size="18" aria-hidden="true" />
        <strong>
          {{
            t('scan.voice.jobRunningTitle', {
              done: latestVoiceJob.progressDone,
              total: Math.max(1, latestVoiceJob.progressTotal)
            })
          }}
        </strong>
      </div>
      <progress
        class="voice-progress"
        :value="latestVoiceJob.progressDone"
        :max="Math.max(1, latestVoiceJob.progressTotal)"
      ></progress>
      <p class="ds-text-muted">{{ t('scan.voice.jobRunningHint') }}</p>
    </div>

    <!-- ==================== JOB VALIDATION / COMMIT EN COURS (SSE) ==================== -->
    <div v-if="activeCommitJob" class="ds-card ds-stack">
      <div class="ds-row">
        <BookOpen :size="18" aria-hidden="true" />
        <strong>
          {{
            t('scan.voice.commitRunningTitle', {
              done: activeCommitJob.progressDone,
              total: Math.max(1, activeCommitJob.progressTotal)
            })
          }}
        </strong>
      </div>
      <progress
        class="voice-progress"
        :value="activeCommitJob.progressDone"
        :max="Math.max(1, activeCommitJob.progressTotal)"
      ></progress>
    </div>

    <!-- ==================== ÉTAPE 3 : ARBITRAGE VISUEL AVANT AJOUT ==================== -->
    <div v-if="latestVoiceJob?.status === 'done' && voiceResult" class="ds-stack">
      <div class="ds-card ds-stack">
        <div class="ds-row ds-row--between">
          <div>
            <h2>{{ t('scan.voice.reviewTitle') }}</h2>
            <p class="ds-text-muted">{{ t('scan.voice.reviewSubtitle') }}</p>
          </div>
          <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" @click="startFreshDictation">
            <RotateCcw :size="15" aria-hidden="true" />
            <span>{{ t('scan.voice.resetBtn') }}</span>
          </button>
        </div>

        <details v-if="voiceResult.transcript" class="voice-transcript-details">
          <summary>{{ t('scan.voice.transcriptDetailsSummary') }}</summary>
          <p class="voice-transcript-readonly">{{ voiceResult.transcript }}</p>
        </details>

        <!-- Bandeau succès après validation -->
        <div v-if="voiceResult.committedAt" class="voice-committed-banner" role="status">
          <CheckCircle2 :size="18" aria-hidden="true" />
          <div class="ds-stack">
            <strong>{{ t('scan.voice.committedBanner', { count: voiceResult.committedCount ?? 0 }) }}</strong>
            <p v-if="voiceResult.unresolvedLabels && voiceResult.unresolvedLabels.length > 0" class="voice-partial-warn">
              {{
                t('scan.voice.commitPartialWarning', {
                  count: voiceResult.unresolvedLabels.length,
                  labels: voiceResult.unresolvedLabels.join(', ')
                })
              }}
            </p>
          </div>
        </div>

        <p v-if="voiceResult.items.length === 0" class="ds-text-muted">
          {{ t('scan.voice.emptyResultHint') }}
        </p>
      </div>

      <!-- SECTION SÉRIES DÉTECTÉES -->
      <div v-if="seriesItems.length > 0" class="ds-stack">
        <h3 class="voice-section-heading">
          {{ t('scan.voice.seriesSectionTitle', { count: seriesItems.length }) }}
        </h3>

        <article
          v-for="item in seriesItems"
          :key="item.id"
          class="ds-card ds-stack voice-item-card"
          :class="{ 'voice-item-card--ignored': item.ignored }"
        >
          <div class="ds-row ds-row--between voice-item-head">
            <div class="voice-item-head-left">
              <div v-if="item.seriesOptions.length === 1" class="voice-series-head-cover">
                <img
                  v-if="isCoverVisible(resolveSeriesOptionCoverSrc(getActiveSeriesOption(item)))"
                  :src="resolveSeriesOptionCoverSrc(getActiveSeriesOption(item))!"
                  :alt="t('scan.voice.seriesCoverAlt', { title: getActiveSeriesOption(item)?.canonicalName || item.rawIntent.series })"
                  width="48"
                  height="68"
                  loading="lazy"
                  class="voice-series-head-cover-img"
                  @error="markCoverFailed(resolveSeriesOptionCoverSrc(getActiveSeriesOption(item)))"
                />
                <span v-else class="voice-series-head-cover-fallback" aria-hidden="true">
                  <BookOpen :size="18" />
                </span>
              </div>

              <div class="voice-item-title-block">
                <div class="ds-row voice-item-badges-row">
                  <strong>{{ getActiveSeriesOption(item)?.canonicalName || item.rawIntent.series }}</strong>
                  <span class="ds-badge">{{ seriesModeBadge(item.rawIntent.selectionMode) }}</span>
                  <span v-if="item.rawIntent.mediaHint" class="ds-badge ds-badge--accent">
                    {{ item.rawIntent.mediaHint }}
                  </span>
                  <span
                    v-if="item.rawIntent.publisher || item.rawIntent.collection"
                    class="ds-badge"
                  >
                    {{ item.rawIntent.publisher || item.rawIntent.collection }}
                  </span>
                  <span v-if="item.ignored" class="ds-badge">{{ t('scan.voice.ignoredBadge') }}</span>
                </div>
                <p v-if="getActiveSeriesOption(item)?.authors.length" class="ds-text-muted voice-item-meta">
                  {{ getActiveSeriesOption(item)?.authors.join(', ') }}
                </p>
                <p
                  v-if="item.seriesOptions.length === 1 && getActiveSeriesOption(item)"
                  class="ds-text-muted voice-item-meta"
                >
                  {{ formatSeriesOptionMeta(getActiveSeriesOption(item)!) }}
                </p>
              </div>
            </div>

            <button
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--sm"
              @click="patchVoiceItem(item.id, { ignored: !item.ignored })"
            >
              {{ item.ignored ? t('scan.voice.restoreBtn') : t('scan.voice.ignoreBtn') }}
            </button>
          </div>

          <template v-if="!item.ignored">
            <p v-if="item.seriesOptions.length === 0" class="ds-text-muted">
              {{ t('scan.voice.seriesUnresolvedHint') }}
            </p>

            <template v-else>
              <!-- Avertissement transparent si une édition/collection demandée n'a pas pu être confirmée -->
              <p v-if="item.warningMessage" class="voice-edition-warning" role="status" aria-live="polite">
                <AlertTriangle :size="15" aria-hidden="true" />
                <span>{{ item.warningMessage }}</span>
              </p>

              <!-- Sélecteur comparatif multi-éditions / multi-découpages (radios natifs + couverture + liste complète dépliable) -->
              <fieldset v-if="item.seriesOptions.length > 1" class="voice-edition-fieldset">
                <legend class="voice-edition-legend">
                  {{ t('scan.voice.seriesMultiEditionLegend') }}
                </legend>
                <div class="voice-edition-grid">
                  <div
                    v-for="opt in item.seriesOptions"
                    :key="opt.id"
                    class="voice-edition-card"
                    :class="{ 'is-selected': item.selectedSeriesOptionId === opt.id }"
                  >
                    <div class="voice-edition-main">
                      <input
                        :id="`series-opt-${item.id}-${opt.id}`"
                        type="radio"
                        class="voice-edition-radio"
                        :name="`series-opt-${item.id}`"
                        :value="opt.id"
                        :checked="item.selectedSeriesOptionId === opt.id"
                        @change="selectSeriesOption(item, opt.id)"
                      />
                      <label :for="`series-opt-${item.id}-${opt.id}`" class="voice-edition-label">
                        <span class="voice-edition-thumb-wrap">
                          <img
                            v-if="isCoverVisible(resolveSeriesOptionCoverSrc(opt))"
                            :src="resolveSeriesOptionCoverSrc(opt)!"
                            :alt="t('scan.voice.seriesCoverAlt', { title: opt.canonicalName })"
                            width="52"
                            height="74"
                            loading="lazy"
                            class="voice-edition-thumb"
                            @error="markCoverFailed(resolveSeriesOptionCoverSrc(opt))"
                          />
                          <span v-else class="voice-edition-thumb-fallback" aria-hidden="true">
                            <BookOpen :size="18" />
                          </span>
                        </span>

                        <span class="voice-edition-body">
                          <span class="voice-edition-head">
                            <strong class="voice-edition-name">{{ opt.canonicalName }}</strong>
                            <span v-if="opt.mediaLabel" class="ds-badge">{{ opt.mediaLabel }}</span>
                            <span v-if="opt.isIntegralGroup" class="ds-badge ds-badge--accent">
                              {{ t('scan.voice.seriesEditionIntegralBadge') }}
                            </span>
                            <span
                              v-if="opt.matchesRequestedEdition && (item.rawIntent.publisher || item.rawIntent.collection)"
                              class="ds-badge ds-badge--owned"
                            >
                              {{ t('scan.voice.seriesEditionMatchBadge') }}
                            </span>
                          </span>
                          <span class="voice-edition-meta">{{ formatSeriesOptionMeta(opt) }}</span>
                          <span v-if="opt.sampleTitles && opt.sampleTitles.length > 0" class="voice-edition-samples">
                            {{ opt.sampleTitles.join(' · ') }}
                          </span>
                        </span>
                      </label>
                    </div>

                    <details v-if="opt.volumes.length > 0" class="voice-edition-volumes">
                      <summary class="voice-edition-volumes-summary">
                        {{ t('scan.voice.seriesExpandVolumesBtn', { count: opt.volumes.length }) }}
                      </summary>
                      <ol class="voice-edition-volumes-list">
                        <li v-for="v in opt.volumes" :key="`${opt.id}-list-${v.volumeLabel}`">
                          <span class="voice-edition-volumes-num">{{ v.volumeLabel }}</span>
                          <span class="voice-edition-volumes-title">{{ v.title }}</span>
                        </li>
                      </ol>
                    </details>
                  </div>
                </div>
              </fieldset>

              <!-- Liste complète dépliable même lorsqu'une seule édition est détectée -->
              <details
                v-else-if="getActiveSeriesOption(item) && getActiveSeriesOption(item)!.volumes.length > 0"
                class="voice-edition-volumes voice-edition-volumes--standalone"
              >
                <summary class="voice-edition-volumes-summary">
                  {{ t('scan.voice.seriesExpandVolumesBtn', { count: getActiveSeriesOption(item)!.volumes.length }) }}
                </summary>
                <ol class="voice-edition-volumes-list">
                  <li
                    v-for="v in getActiveSeriesOption(item)!.volumes"
                    :key="`${item.id}-single-list-${v.volumeLabel}`"
                  >
                    <span class="voice-edition-volumes-num">{{ v.volumeLabel }}</span>
                    <span class="voice-edition-volumes-title">{{ v.title }}</span>
                  </li>
                </ol>
              </details>

              <!-- Barre rapide Tout cocher / Tout décocher + compteur -->
              <div class="ds-row ds-row--between voice-pills-toolbar">
                <span class="voice-volume-count">
                  {{
                    t('scan.voice.volumeLegendTitle', {
                      selected: item.selectedVolumes.length,
                      total: getActiveSeriesOption(item)?.volumes.length ?? 0
                    })
                  }}
                </span>
                <div class="ds-row">
                  <button
                    type="button"
                    class="ds-btn ds-btn--ghost ds-btn--sm"
                    @click="selectAllSeriesVolumes(item)"
                  >
                    {{ t('scan.voice.seriesSelectAllBtn') }}
                  </button>
                  <button
                    type="button"
                    class="ds-btn ds-btn--ghost ds-btn--sm"
                    @click="unselectAllSeriesVolumes(item)"
                  >
                    {{ t('scan.voice.seriesUnselectAllBtn') }}
                  </button>
                </div>
              </div>

              <!-- Grille de miniatures couvertures par tome : couleur nette si sélectionné, grisé si désélectionné -->
              <div
                class="voice-volume-cover-grid"
                role="group"
                :aria-label="getActiveSeriesOption(item)?.canonicalName"
              >
                <button
                  v-for="vol in getActiveSeriesOption(item)?.volumes ?? []"
                  :key="`${item.id}-${vol.volumeLabel}`"
                  type="button"
                  class="voice-vol-card"
                  :class="{
                    'voice-vol-card--selected': item.selectedVolumes.includes(vol.volumeLabel),
                    'voice-vol-card--owned': vol.alreadyStatus === 'owned'
                  }"
                  :aria-pressed="item.selectedVolumes.includes(vol.volumeLabel)"
                  :title="t('scan.voice.volumeTooltip', { vol: vol.volumeLabel, title: vol.title })"
                  @click="toggleSeriesVolume(item, vol.volumeLabel, vol.title)"
                >
                  <span class="voice-vol-cover-frame">
                    <img
                      v-if="isCoverVisible(resolveVolumeCoverSrc(vol))"
                      :src="resolveVolumeCoverSrc(vol)!"
                      :alt="t('scan.voice.volumeCoverAlt', { vol: vol.volumeLabel, title: vol.title })"
                      width="80"
                      height="120"
                      loading="lazy"
                      class="voice-vol-cover-img"
                      @error="markCoverFailed(resolveVolumeCoverSrc(vol))"
                    />
                    <span v-else class="voice-vol-cover-fallback" aria-hidden="true">
                      <BookOpen :size="18" />
                      <span class="voice-vol-cover-fallback-title">
                        {{
                          isDistinctiveVolTitle(vol, getActiveSeriesOption(item)?.canonicalName || '')
                            ? vol.title
                            : getActiveSeriesOption(item)?.canonicalName || ''
                        }}
                      </span>
                    </span>

                    <span class="voice-vol-num-badge">{{ vol.volumeLabel }}</span>
                    <span
                      v-if="item.selectedVolumes.includes(vol.volumeLabel)"
                      class="voice-vol-check-badge"
                      aria-hidden="true"
                    >
                      <Check :size="12" :stroke-width="2.6" />
                    </span>
                  </span>

                  <span
                    v-if="isDistinctiveVolTitle(vol, getActiveSeriesOption(item)?.canonicalName || '')"
                    class="voice-vol-card-caption"
                  >
                    {{ vol.title }}
                  </span>
                </button>
              </div>

              <p v-if="activeVolumeHint[item.id]" class="ds-text-muted voice-vol-caption">
                {{ activeVolumeHint[item.id] }}
              </p>
            </template>
          </template>
        </article>
      </div>

      <!-- SECTION LIVRES ISOLÉS DÉTECTÉS -->
      <div v-if="bookItems.length > 0" class="ds-stack">
        <h3 class="voice-section-heading">
          {{ t('scan.voice.booksSectionTitle', { count: bookItems.length }) }}
        </h3>

        <article
          v-for="item in bookItems"
          :key="item.id"
          class="ds-card ds-stack voice-item-card"
          :class="{ 'voice-item-card--ignored': item.ignored }"
        >
          <div class="ds-row ds-row--between voice-item-head">
            <div class="ds-row voice-book-summary">
              <img
                v-if="item.options.find((o) => o.isbn13 === item.selectedOptionIsbn13)?.coverUrl"
                :src="item.options.find((o) => o.isbn13 === item.selectedOptionIsbn13)?.coverUrl ?? ''"
                :alt="item.options.find((o) => o.isbn13 === item.selectedOptionIsbn13)?.title || item.rawIntent.title"
                class="voice-book-thumb"
              />
              <div>
                <strong>
                  {{
                    item.options.find((o) => o.isbn13 === item.selectedOptionIsbn13)?.title ||
                    item.rawIntent.title
                  }}
                </strong>
                <p class="ds-text-muted voice-item-meta">
                  {{
                    item.options.find((o) => o.isbn13 === item.selectedOptionIsbn13)?.authors.join(', ') ||
                    item.rawIntent.author ||
                    ''
                  }}
                </p>
                <div class="ds-row">
                  <span v-if="item.alreadyStatus === 'owned'" class="ds-badge ds-badge--owned">
                    {{ t('scan.voice.alreadyOwnedBadge') }}
                  </span>
                  <span v-else-if="item.alreadyStatus === 'wish'" class="ds-badge ds-badge--wish">
                    {{ t('scan.voice.alreadyWishBadge') }}
                  </span>
                  <span v-if="item.ignored" class="ds-badge">{{ t('scan.voice.ignoredBadge') }}</span>
                </div>
              </div>
            </div>

            <div class="ds-row">
              <button
                v-if="!item.ignored && item.options.length > 0"
                type="button"
                class="ds-btn ds-btn--sm"
                :class="item.selected ? 'ds-btn--primary' : 'ds-btn--ghost'"
                :aria-pressed="item.selected"
                @click="patchVoiceItem(item.id, { selected: !item.selected })"
              >
                <Check v-if="item.selected" :size="14" aria-hidden="true" />
                <span>{{ item.selected ? t('scan.voice.bookIncludedBtn') : t('scan.voice.bookExcludedBtn') }}</span>
              </button>
              <button
                type="button"
                class="ds-btn ds-btn--ghost ds-btn--sm"
                @click="patchVoiceItem(item.id, { ignored: !item.ignored })"
              >
                {{ item.ignored ? t('scan.voice.restoreBtn') : t('scan.voice.ignoreBtn') }}
              </button>
            </div>
          </div>

          <p v-if="!item.ignored && item.options.length === 0" class="ds-text-muted">
            {{ t('scan.voice.bookUnresolvedHint') }}
          </p>

          <div v-else-if="!item.ignored && item.options.length > 1" class="voice-select-group">
            <select
              class="ds-input"
              :aria-label="item.rawIntent.title"
              :value="item.selectedOptionIsbn13 ?? ''"
              @change="(ev) => changeBookCandidate(item, ev)"
            >
              <option v-for="opt in item.options" :key="opt.isbn13" :value="opt.isbn13">
                {{ opt.title }}
                {{ opt.authors.length ? `— ${opt.authors[0]}` : '' }}
                {{ opt.publisher ? `(${opt.publisher})` : '' }}
              </option>
            </select>
          </div>
        </article>
      </div>

      <!-- BARRE DE VALIDATION FINALE -->
      <div v-if="voiceResult.items.length > 0" class="ds-card voice-commit-bar">
        <span class="voice-commit-summary">
          {{ t('scan.voice.selectedCountSummary', { count: totalSelectedToCommit }) }}
        </span>
        <div class="ds-row voice-commit-actions">
          <button
            type="button"
            class="ds-btn ds-btn--primary"
            :disabled="committing || Boolean(activeCommitJob) || totalSelectedToCommit === 0"
            @click="commitVoiceSelection('owned')"
          >
            {{ t('scan.voice.commitOwnedBtn', { count: totalSelectedToCommit }) }}
          </button>
          <button
            type="button"
            class="ds-btn"
            :disabled="committing || Boolean(activeCommitJob) || totalSelectedToCommit === 0"
            @click="commitVoiceSelection('wish')"
          >
            {{ t('scan.voice.commitWishBtn', { count: totalSelectedToCommit }) }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.voice-quota-row {
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}

.voice-quota-left {
  align-items: center;
  gap: var(--space-2);
}

.voice-help-toggle {
  color: var(--text-secondary);
}

.voice-help-chevron {
  transition: transform 0.16s ease;
}

.voice-help-chevron--open {
  transform: rotate(180deg);
}

.voice-help-drawer {
  padding: var(--space-3) var(--space-4);
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
  font-size: 0.85rem;
}

.voice-help-item strong {
  display: block;
  color: var(--text-primary);
  margin-bottom: 2px;
}

.voice-help-item p {
  margin: 0;
  color: var(--text-secondary);
  line-height: 1.45;
}

.voice-hero-actions {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-3);
  text-align: center;
  padding: var(--space-4) var(--space-2) var(--space-2);
}

.voice-start-tile {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-3);
  width: 100%;
  max-width: 300px;
  min-block-size: 132px;
  padding: var(--space-5) var(--space-4);
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-subtle);
  background: var(--bg-subtle);
  color: var(--text-primary);
  font-weight: 600;
  font-size: 0.94rem;
  cursor: pointer;
  box-shadow: var(--shadow-sm);
  transition: transform 0.15s ease, background-color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
}

.voice-start-tile:hover:not(:disabled) {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent);
  box-shadow: var(--shadow-md);
  transform: translateY(-1px);
}

.voice-mic-circle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 60px;
  height: 60px;
  border-radius: var(--radius-pill);
  background: var(--accent);
  color: var(--accent-contrast);
  box-shadow: var(--shadow-sm);
  transition: transform 0.15s ease, background-color 0.15s ease;
}

.voice-start-tile:hover:not(:disabled) .voice-mic-circle {
  background: var(--accent-hover);
  transform: scale(1.05);
}

.voice-privacy-note {
  margin: 0;
  padding-top: var(--space-1);
  border-top: 1px solid var(--border-subtle);
  font-size: 0.78rem;
  color: var(--text-muted);
}

.voice-type-toggle {
  color: var(--text-secondary);
}

.voice-recorder-box {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  border-radius: var(--radius-md);
  border: 1px solid var(--accent-border);
  background: var(--bg-subtle);
}

.voice-recorder-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.voice-rec-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 700;
  font-size: 0.88rem;
  color: var(--danger);
}

.voice-rec-pill--paused {
  color: var(--text-secondary);
}

.voice-rec-dot {
  width: 10px;
  height: 10px;
  border-radius: var(--radius-pill);
  background: var(--danger);
  animation: voice-pulse 1.1s ease-in-out infinite;
}

.voice-rec-pill--paused .voice-rec-dot {
  background: var(--text-muted);
  animation: none;
}

@keyframes voice-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.35;
    transform: scale(0.85);
  }
}

@media (prefers-reduced-motion: reduce) {
  .voice-rec-dot {
    animation: none;
  }
}

.voice-timer {
  font-family: var(--font-mono);
  font-size: 0.92rem;
  font-weight: 700;
  color: var(--text-primary);
}

.voice-timer--warn {
  color: var(--danger);
}

.voice-waveform {
  width: 100%;
  height: 64px;
  display: block;
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
}

.voice-silent-alert {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  background: var(--warning-bg);
  color: var(--warning-text);
  font-size: 0.84rem;
  font-weight: 600;
}

.voice-controls-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--space-2);
}

.voice-transcribing-box {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
}

.voice-progress {
  width: 100%;
  height: 8px;
  accent-color: var(--accent);
}

.voice-transcript-block {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.voice-transcript-label {
  font-weight: 700;
  font-size: 0.92rem;
  color: var(--text-primary);
}

.voice-transcript-hint {
  margin: 0;
  font-size: 0.84rem;
}

.voice-transcript-textarea {
  field-sizing: content;
  width: 100%;
  height: auto;
  min-block-size: 6lh;
  max-block-size: 20lh;
  line-height: 1.5;
  resize: vertical;
}

.voice-analyze-bar {
  flex-wrap: wrap;
  gap: var(--space-2);
  padding-top: var(--space-1);
}

.voice-inline-error,
.voice-error-box {
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background: var(--danger-soft);
  border: 1px solid var(--danger-border);
  color: var(--danger);
  font-size: 0.88rem;
}

.voice-error-box p {
  margin: var(--space-1) 0 var(--space-2);
}

.voice-transcript-details {
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
  font-size: 0.86rem;
}

.voice-transcript-details summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--text-secondary);
}

.voice-transcript-readonly {
  margin: var(--space-2) 0 0;
  white-space: pre-wrap;
  color: var(--text-primary);
}

.voice-committed-banner {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background: var(--success-bg);
  color: var(--success-text);
}

.voice-partial-warn {
  margin: 0;
  font-size: 0.84rem;
  color: var(--warning-text);
}

.voice-section-heading {
  margin: 0;
  font-size: var(--text-h3);
  color: var(--text-primary);
}

.voice-item-card--ignored {
  opacity: 0.58;
}

.voice-item-head {
  align-items: flex-start;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.voice-item-head-left {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  min-width: 0;
  flex: 1;
}

.voice-item-badges-row {
  flex-wrap: wrap;
  gap: 6px;
}

.voice-series-head-cover {
  flex-shrink: 0;
}

.voice-series-head-cover-img,
.voice-series-head-cover-fallback {
  width: 48px;
  height: 68px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  display: flex;
  align-items: center;
  justify-content: center;
}

.voice-series-head-cover-img {
  object-fit: cover;
}

.voice-series-head-cover-fallback {
  background: var(--bg-elevated);
  color: var(--text-muted);
}

.voice-item-title-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.voice-item-meta {
  margin: 0;
  font-size: 0.84rem;
}

.voice-select-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.voice-edition-warning {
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

.voice-edition-fieldset {
  margin: 0;
  padding: 0;
  border: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.voice-edition-legend {
  padding: 0;
  margin-bottom: var(--space-1);
  font-size: 0.84rem;
  font-weight: 600;
  color: var(--text-secondary);
}

.voice-edition-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: var(--space-2);
}

.voice-edition-card {
  --ed-bg: var(--bg-subtle);
  --ed-border: var(--border-strong);
  position: relative;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  border: 1px solid var(--ed-border);
  background: var(--ed-bg);
  transition: background-color 0.14s ease, border-color 0.14s ease;
}

.voice-edition-card:has(.voice-edition-radio:checked) {
  --ed-bg: var(--accent-soft);
  --ed-border: var(--accent);
}

@supports not selector(:has(*)) {
  .voice-edition-card.is-selected {
    --ed-bg: var(--accent-soft);
    --ed-border: var(--accent);
  }
}

.voice-edition-card:has(.voice-edition-radio:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.voice-edition-main {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
}

.voice-edition-radio {
  margin-top: 3px;
  accent-color: var(--accent);
  flex-shrink: 0;
  min-inline-size: 18px;
  min-block-size: 18px;
  cursor: pointer;
}

.voice-edition-label {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  flex: 1;
  min-width: 0;
  cursor: pointer;
}

.voice-edition-thumb-wrap {
  flex-shrink: 0;
}

.voice-edition-thumb,
.voice-edition-thumb-fallback {
  width: 52px;
  height: 74px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  display: flex;
  align-items: center;
  justify-content: center;
}

.voice-edition-thumb {
  object-fit: cover;
  display: block;
}

.voice-edition-thumb-fallback {
  background: var(--bg-elevated);
  color: var(--text-muted);
}

.voice-edition-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex: 1;
  min-width: 0;
}

.voice-edition-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.voice-edition-name {
  font-size: 0.9rem;
  color: var(--text-primary);
}

.voice-edition-meta {
  font-size: 0.8rem;
  color: var(--text-secondary);
}

.voice-edition-samples {
  font-size: 0.78rem;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Liste complète des tomes d'une édition (<details> natif accessible avec animation progressive) */
.voice-edition-volumes {
  border-top: 1px solid var(--border-subtle);
  padding-top: 6px;
}

.voice-edition-volumes--standalone {
  border-top: 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
}

.voice-edition-volumes-summary {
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

.voice-edition-volumes-summary::-webkit-details-marker {
  display: none;
}

.voice-edition-volumes-summary::before {
  content: '▸';
  display: inline-block;
  font-size: 0.76rem;
}

.voice-edition-volumes[open] > .voice-edition-volumes-summary::before {
  rotate: 90deg;
}

@media (prefers-reduced-motion: no-preference) {
  .voice-edition-volumes-summary::before {
    transition: rotate 0.16s ease;
  }

  .voice-edition-volumes::details-content {
    interpolate-size: allow-keywords;
    overflow: clip;
    contain: layout;
    transition: block-size 0.22s ease, content-visibility 0.22s ease;
    transition-behavior: allow-discrete;
  }

  .voice-edition-volumes:not([open])::details-content {
    block-size: 0;
  }
}

.voice-edition-volumes-list {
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

.voice-edition-volumes-list li {
  display: flex;
  align-items: baseline;
  gap: 6px;
}

.voice-edition-volumes-num {
  font-weight: 700;
  color: var(--text-primary);
  min-width: 24px;
  flex-shrink: 0;
}

.voice-edition-volumes-title {
  min-width: 0;
  word-break: break-word;
}

.voice-small-label {
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--text-secondary);
}

.voice-pills-toolbar {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.voice-volume-count {
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--text-secondary);
}

/* Grille de miniatures couvertures par tome : couleur nette si sélectionné, grisé si désélectionné */
.voice-volume-cover-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(76px, 1fr));
  gap: var(--space-2);
}

@media (min-width: 640px) {
  .voice-volume-cover-grid {
    grid-template-columns: repeat(auto-fill, minmax(88px, 1fr));
  }
}

.voice-vol-card {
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
  transition: opacity 0.14s ease, filter 0.14s ease, transform 0.12s ease;
}

.voice-vol-card:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}

/* Non sélectionné : miniature grisée et atténuée */
.voice-vol-card:not(.voice-vol-card--selected) {
  filter: grayscale(100%);
  opacity: 0.42;
}

.voice-vol-card:not(.voice-vol-card--selected):hover {
  opacity: 0.78;
}

/* Sélectionné : couverture normale en couleur + bordure active */
.voice-vol-card--selected {
  filter: none;
  opacity: 1;
}

.voice-vol-cover-frame {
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

.voice-vol-card--selected .voice-vol-cover-frame {
  border-color: var(--accent);
  box-shadow: var(--shadow-sm);
}

.voice-vol-card--owned:not(.voice-vol-card--selected) .voice-vol-cover-frame {
  border-color: var(--status-owned-text);
}

.voice-vol-cover-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.voice-vol-cover-fallback {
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

.voice-vol-cover-fallback-title {
  font-size: 0.68rem;
  line-height: 1.2;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.voice-vol-num-badge {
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

.voice-vol-card--selected .voice-vol-num-badge {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-contrast);
}

.voice-vol-check-badge {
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

.voice-vol-card-caption {
  font-size: 0.72rem;
  line-height: 1.25;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.voice-vol-card--selected .voice-vol-card-caption {
  color: var(--text-primary);
  font-weight: 600;
}

.voice-vol-caption {
  margin: 0;
  font-size: 0.82rem;
}

.voice-book-summary {
  align-items: center;
  gap: var(--space-3);
}

.voice-book-thumb {
  width: 44px;
  height: 62px;
  object-fit: cover;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  flex-shrink: 0;
}

.voice-commit-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}

.voice-commit-summary {
  font-weight: 700;
  color: var(--text-primary);
}

.voice-commit-actions {
  flex-wrap: wrap;
  gap: var(--space-2);
}
</style>

<!-- src/client/components/modals/CameraBarcodeModal.vue -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';
import { CheckCircle2, AlertTriangle } from '@lucide/vue';
import BaseModal from '../base/BaseModal.vue';
import { useUiStore } from '../../stores/ui.store';
import { isbnUtil } from '../../../shared/bibliographic/isbn.util';
import { t } from '../../../shared/locales';

const props = withDefaults(
  defineProps<{
    open: boolean;
    mode?: 'simple' | 'burst' | 'picker';
    title?: string;
    flashState?: 'none' | 'added' | 'duplicate';
    scannedCount?: number;
    lastScannedLabel?: string;
    bannerMessage?: string;
  }>(),
  {
    mode: 'simple',
    title: '',
    flashState: 'none',
    scannedCount: 0,
    lastScannedLabel: '',
    bannerMessage: ''
  }
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'detected', isbn13: string): void;
}>();

const router = useRouter();
const uiStore = useUiStore();

const readerElementId = `barcode-reader-${Math.random().toString(36).slice(2, 9)}`;
const cameraError = ref('');
const stabilizing = ref(false);
const lastDetectedAt = new Map<string, number>();

// Consensus double-passe pour éliminer les faux positifs 1D (ex. EAN lu partiellement ou flou)
let pendingCandidate: { isbn13: string; count: number; lastAt: number } | null = null;
let stabilizingTimer: ReturnType<typeof setTimeout> | null = null;

let scanner: Html5Qrcode | null = null;
let isRunning = false;
let isStarting = false;
let stoppingPromise: Promise<void> | null = null;

function clearStabilizing(): void {
  pendingCandidate = null;
  stabilizing.value = false;
  if (stabilizingTimer) {
    clearTimeout(stabilizingTimer);
    stabilizingTimer = null;
  }
}

function extractInviteFromQr(rawText: string): { kind: 'friend' | 'family'; code: string } | null {
  const clean = rawText.trim();
  if (!clean) return null;

  const sharedPath = clean.match(/\/shared\/(PUB-[A-Za-z0-9_-]+)/i);
  if (sharedPath?.[1]) return { kind: 'friend', code: sharedPath[1] };

  const friendQuery = clean.match(/[?&]friend=(PUB-[A-Za-z0-9_-]+)/i);
  if (friendQuery?.[1]) return { kind: 'friend', code: friendQuery[1] };

  const rawFriend = clean.match(/^(PUB-[A-Za-z0-9_-]+)$/i);
  if (rawFriend?.[1]) return { kind: 'friend', code: rawFriend[1] };

  const familyQuery = clean.match(/[?&]invite=(FAM-[A-Za-z0-9_-]+)/i);
  if (familyQuery?.[1]) return { kind: 'family', code: familyQuery[1] };

  const rawFamily = clean.match(/^(FAM-[A-Za-z0-9_-]+)$/i);
  if (rawFamily?.[1]) return { kind: 'family', code: rawFamily[1] };

  return null;
}

function extractBookIsbn13(rawText: string): string | null {
  const direct = isbnUtil.normalizeToIsbn13(rawText);
  if (direct && (direct.startsWith('978') || direct.startsWith('979'))) {
    return direct;
  }
  const embedded = rawText.match(/(97[89][\d -]{10,16})/);
  if (embedded?.[1]) {
    const norm = isbnUtil.normalizeToIsbn13(embedded[1]);
    if (norm && (norm.startsWith('978') || norm.startsWith('979'))) {
      return norm;
    }
  }
  return null;
}

function triggerHaptic(pattern: number | number[]): void {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(pattern);
    }
  } catch {
    // non bloquant (ex. Safari iOS ou mode silencieux strict)
  }
}

async function waitForReaderElement(maxAttempts = 12): Promise<HTMLElement | null> {
  for (let i = 0; i < maxAttempts; i++) {
    await nextTick();
    const el = document.getElementById(readerElementId);
    if (el) return el;
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
  }
  return null;
}

const modalTitle = computed(() => {
  if (props.title) return props.title;
  if (props.mode === 'burst') return t('scan.cameraTitleBurst');
  if (props.mode === 'picker') return t('scan.cameraTitlePicker');
  return t('scan.cameraTitleSimple');
});

async function stopScanner(): Promise<void> {
  isStarting = false;
  clearStabilizing();
  if (stoppingPromise) {
    await stoppingPromise;
    return;
  }
  if (!scanner) return;
  const instance = scanner;
  scanner = null;
  const wasRunning = isRunning;
  isRunning = false;

  const task = (async () => {
    if (wasRunning) {
      try {
        await instance.stop();
      } catch {
        // ignore stop race
      }
    }
    try {
      instance.clear();
    } catch {
      // ignore clear
    }
  })();
  stoppingPromise = task;
  try {
    await task;
  } finally {
    if (stoppingPromise === task) {
      stoppingPromise = null;
    }
  }
}

async function startScanner(): Promise<void> {
  if (isRunning || isStarting) return;
  isStarting = true;
  cameraError.value = '';

  // Attend la libération effective du flux caméra matériel précédent avant de rouvrir
  if (stoppingPromise) {
    await stoppingPromise;
  }
  if (!props.open) {
    isStarting = false;
    return;
  }

  const container = await waitForReaderElement();
  if (!container || !props.open) {
    isStarting = false;
    return;
  }

  try {
    const instance = new Html5Qrcode(readerElementId, {
      verbose: false,
      formatsToSupport: [
        Html5QrcodeSupportedFormats.EAN_13,
        Html5QrcodeSupportedFormats.EAN_8,
        Html5QrcodeSupportedFormats.UPC_A,
        Html5QrcodeSupportedFormats.QR_CODE
      ]
    });
    scanner = instance;

    await instance.start(
      { facingMode: 'environment' },
      {
        fps: 12,
        qrbox: (viewfinderWidth: number, viewfinderHeight: number) => ({
          width: Math.min(280, Math.max(180, Math.floor(viewfinderWidth * 0.82))),
          height: Math.min(220, Math.max(140, Math.floor(viewfinderHeight * 0.65)))
        })
      },
      (decodedText, decodedResult) => {
        const formatVal = decodedResult?.result?.format?.format;
        const isQrCode = formatVal === Html5QrcodeSupportedFormats.QR_CODE;
        const now = Date.now();

        // 1. QR code d'invitation Ami ou Foyer (hors mode picker ISBN dédié)
        if (isQrCode && props.mode !== 'picker') {
          const invite = extractInviteFromQr(decodedText);
          if (invite) {
            const key = `qr:${invite.kind}:${invite.code}`;
            const prev = lastDetectedAt.get(key) ?? 0;
            if (now - prev < 2000) return;
            lastDetectedAt.set(key, now);
            clearStabilizing();
            triggerHaptic([80, 40, 80]);
            uiStore.pushToast(t('scan.cameraQrInviteDetectedToast'), 'success');
            void stopScanner();
            emit('close');
            if (invite.kind === 'friend') {
              void router.push(`/shared/${encodeURIComponent(invite.code)}`);
            } else {
              void router.push({ path: '/social', query: { join: invite.code } });
            }
            return;
          }
        }

        // 2. ISBN-13 livre (préfixe 978 / 979 obligatoire pour éviter les EAN non-livres)
        const isbn13 = extractBookIsbn13(decodedText);
        if (!isbn13) return;

        const prev = lastDetectedAt.get(isbn13) ?? 0;
        if (now - prev < 1500) return;

        // Pour les codes-barres 1D, exige 2 lectures identiques consécutives (< 900 ms)
        if (!isQrCode) {
          if (
            pendingCandidate &&
            pendingCandidate.isbn13 === isbn13 &&
            now - pendingCandidate.lastAt <= 900
          ) {
            pendingCandidate.count += 1;
            pendingCandidate.lastAt = now;
          } else {
            pendingCandidate = { isbn13, count: 1, lastAt: now };
          }

          if (pendingCandidate.count < 2) {
            stabilizing.value = true;
            if (stabilizingTimer) clearTimeout(stabilizingTimer);
            stabilizingTimer = setTimeout(() => {
              clearStabilizing();
            }, 950);
            return;
          }
          clearStabilizing();
        }

        lastDetectedAt.set(isbn13, now);

        // Retour haptique franc sur Android (100 ms), zéro bip sonore
        triggerHaptic([100]);

        emit('detected', isbn13);

        if (props.mode !== 'burst') {
          void stopScanner();
          emit('close');
        }
      },
      () => {
        // frame sans code-barres
      }
    );
    isRunning = true;
    isStarting = false;
    // Si la modale s'est refermée pendant l'initialisation asynchrone de la caméra, libérer aussitôt le flux
    if (!props.open) {
      void stopScanner();
    }
  } catch {
    isStarting = false;
    cameraError.value = t('scan.cameraInitError');
  }
}

// Double impulsion distincte si le parent signale un doublon en mode Rafale
watch(
  () => props.flashState,
  (state) => {
    if (state === 'duplicate') {
      triggerHaptic([50, 60, 50]);
    }
  }
);

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      lastDetectedAt.clear();
      // Micro-amorce silencieuse (1 ms) à l'ouverture si activée par geste utilisateur (fiabilise Chrome Android)
      triggerHaptic(1);
      void startScanner();
    } else {
      void stopScanner();
    }
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  void stopScanner();
});
</script>

<template>
  <BaseModal :open="open" :title="modalTitle" max-width="540px" @close="emit('close')">
    <div class="ds-stack--sm" @pointerdown.once="triggerHaptic(1)">
      <div v-if="bannerMessage" class="ds-banner ds-banner--success camera-success-banner" role="status" aria-live="polite">
        <CheckCircle2 :size="16" aria-hidden="true" />
        <span>{{ bannerMessage }}</span>
      </div>

      <p class="ds-text-muted camera-help">
        {{ mode === 'burst' ? t('scan.burstHelpText') : t('scan.cameraHint') }}
      </p>

      <div v-if="cameraError" class="ds-banner ds-banner--danger" role="alert">
        {{ cameraError }}
      </div>

      <div
        class="camera-viewport"
        :class="{
          'camera-viewport--added': flashState === 'added',
          'camera-viewport--duplicate': flashState === 'duplicate'
        }"
      >
        <div :id="readerElementId" class="camera-reader" />
      </div>

      <p v-if="stabilizing && flashState === 'none'" class="ds-text-muted camera-stabilizing" role="status" aria-live="polite">
        {{ t('scan.cameraStabilizingHint') }}
      </p>

      <!-- Feedback de scan intégré DANS la modale -->
      <div
        v-if="mode === 'burst' && (lastScannedLabel || scannedCount > 0)"
        class="camera-burst-status"
        :class="{
          'camera-burst-status--added': flashState === 'added',
          'camera-burst-status--duplicate': flashState === 'duplicate'
        }"
        role="status"
      >
        <div class="ds-row ds-row--between">
          <span class="ds-badge ds-badge--accent">
            {{ t('scan.burstModalCounter', { count: scannedCount }) }}
          </span>
          <span v-if="lastScannedLabel" class="camera-burst-status__last">
            <AlertTriangle v-if="flashState === 'duplicate'" :size="14" aria-hidden="true" />
            <CheckCircle2 v-else :size="14" aria-hidden="true" />
            <span>{{ lastScannedLabel }}</span>
          </span>
        </div>
      </div>
    </div>

    <template #footer>
      <button
        v-if="mode === 'burst' && scannedCount > 0"
        type="button"
        class="ds-btn ds-btn--primary"
        @click="emit('close')"
      >
        {{ t('scan.burstAccessListBtn', { count: scannedCount }) }}
      </button>
      <button v-else type="button" class="ds-btn" @click="emit('close')">
        {{ t('app.close') }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.camera-success-banner {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: 0.86rem;
  font-weight: 600;
}

.camera-help {
  margin: 0;
  font-size: 0.85rem;
}

.camera-stabilizing {
  margin: 0;
  font-size: 0.82rem;
  text-align: center;
  color: var(--accent);
}

.camera-viewport {
  border-radius: var(--radius-md);
  overflow: hidden;
  border: 3px solid var(--border-subtle);
  background: var(--bg-elevated);
  min-height: 230px;
  transition: border-color 0.2s ease, box-shadow 0.2s ease;
}

.camera-viewport--added {
  border-color: var(--success-text);
  box-shadow: 0 0 0 4px var(--success-bg);
}

.camera-viewport--duplicate {
  border-color: var(--warning-text);
  box-shadow: 0 0 0 4px var(--warning-bg);
}

.camera-reader {
  width: 100%;
}

.camera-burst-status {
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  transition: background-color 0.2s ease, border-color 0.2s ease;
}

.camera-burst-status--added {
  background: var(--success-bg);
  border-color: var(--success-text);
  color: var(--success-text);
}

.camera-burst-status--duplicate {
  background: var(--warning-bg);
  border-color: var(--warning-text);
  color: var(--warning-text);
}

.camera-burst-status__last {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 0.84rem;
  font-weight: 600;
  min-inline-size: 0;
}
</style>

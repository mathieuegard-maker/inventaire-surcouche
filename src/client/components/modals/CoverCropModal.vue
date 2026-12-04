<!-- src/client/components/modals/CoverCropModal.vue -->
<!-- Modale de recadrage de photo de couverture : tactile (Pointer Events + capture), ratios Libre / 2:3 / 3:4, rotation ±90° et accessibilité clavier. -->
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { Check, Crop, Maximize2, RotateCcw, RotateCw } from '@lucide/vue';
import BaseModal from '../base/BaseModal.vue';
import { t, type TranslationKey } from '../../../shared/locales';
import {
  applyAspectModeToRect,
  computePixelCropBox,
  createInitialCropRect,
  getAspectRatioValue,
  moveCropRect,
  resizeCropRect,
  rotateQuarterTurn,
  type CropAspectMode,
  type CropHandle,
  type NormalizedCropRect,
  type QuarterTurn
} from '../../../shared/utils/image-crop.util';

const props = withDefaults(
  defineProps<{
    open: boolean;
    imageSrc: string | null;
    allowSkip?: boolean;
    uploading?: boolean;
  }>(),
  {
    allowSkip: true,
    uploading: false
  }
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'confirm', dataUrl: string): void;
  (e: 'skip'): void;
}>();

const MAX_WORKING_DIM = 1600;
const KEYBOARD_STEP = 0.02;

const loading = ref(false);
const loadError = ref('');
const exporting = ref(false);
const aspectMode = ref<CropAspectMode>('free');
const rotation = ref<QuarterTurn>(0);
const cropRect = ref<NormalizedCropRect>({ x: 0.04, y: 0.04, width: 0.92, height: 0.92 });
const liveAnnouncement = ref('');

// Canvas de travail pré-pivoté (évite toute distorsion CSS et normalise les grandes photos mobiles)
const workingCanvas = ref<HTMLCanvasElement | null>(null);
const previewUrl = ref<string | null>(null);
const workingWidth = ref(0);
const workingHeight = ref(0);
let loadedSourceImg: HTMLImageElement | null = null;
let liveTimer: number | null = null;

// État du geste Pointer Capture
const stageRef = ref<HTMLElement | null>(null);
const activeHandle = ref<CropHandle | null>(null);
let activePointerId: number | null = null;
let dragStartClientX = 0;
let dragStartClientY = 0;
let dragStartRect: NormalizedCropRect | null = null;
let stageBoxWidth = 1;
let stageBoxHeight = 1;

const RATIO_OPTIONS: ReadonlyArray<{ mode: CropAspectMode; labelKey: TranslationKey }> = [
  { mode: 'free', labelKey: 'book.coverCropRatioFree' },
  { mode: '2:3', labelKey: 'book.coverCropRatioBook' },
  { mode: '3:4', labelKey: 'book.coverCropRatioBd' }
];

const RESIZE_HANDLES: ReadonlyArray<{ id: Exclude<CropHandle, 'move'>; label: string }> = [
  { id: 'nw', label: 'haut gauche' },
  { id: 'ne', label: 'haut droite' },
  { id: 'se', label: 'bas droite' },
  { id: 'sw', label: 'bas gauche' },
  { id: 'n', label: 'haut' },
  { id: 'e', label: 'droite' },
  { id: 's', label: 'bas' },
  { id: 'w', label: 'gauche' }
];

const isBusy = computed(() => loading.value || exporting.value || props.uploading);

const cropBoxStyle = computed(() => ({
  left: `${(cropRect.value.x * 100).toFixed(4)}%`,
  top: `${(cropRect.value.y * 100).toFixed(4)}%`,
  width: `${(cropRect.value.width * 100).toFixed(4)}%`,
  height: `${(cropRect.value.height * 100).toFixed(4)}%`
}));

const pixelPreviewInfo = computed(() => {
  if (!workingWidth.value || !workingHeight.value) return null;
  return computePixelCropBox(cropRect.value, workingWidth.value, workingHeight.value);
});

function announce(message: string): void {
  liveAnnouncement.value = message;
  if (liveTimer !== null) window.clearTimeout(liveTimer);
  liveTimer = window.setTimeout(() => {
    liveAnnouncement.value = '';
    liveTimer = null;
  }, 1200);
}

function revokePreviewUrl(): void {
  if (previewUrl.value && previewUrl.value.startsWith('blob:')) {
    URL.revokeObjectURL(previewUrl.value);
  }
  previewUrl.value = null;
}

function renderWorkingCanvas(img: HTMLImageElement, turn: QuarterTurn): void {
  const natW = Math.max(1, img.naturalWidth || img.width);
  const natH = Math.max(1, img.naturalHeight || img.height);
  const scale = Math.min(1, MAX_WORKING_DIM / Math.max(natW, natH));
  const scaledW = Math.max(1, Math.round(natW * scale));
  const scaledH = Math.max(1, Math.round(natH * scale));

  const swapped = turn === 90 || turn === 270;
  const outW = swapped ? scaledH : scaledW;
  const outH = swapped ? scaledW : scaledH;

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.save();
  ctx.translate(outW / 2, outH / 2);
  ctx.rotate((turn * Math.PI) / 180);
  ctx.drawImage(img, -scaledW / 2, -scaledH / 2, scaledW, scaledH);
  ctx.restore();

  workingCanvas.value = canvas;
  workingWidth.value = outW;
  workingHeight.value = outH;

  revokePreviewUrl();
  previewUrl.value = canvas.toDataURL('image/jpeg', 0.9);
}

async function loadImage(src: string): Promise<void> {
  loading.value = true;
  loadError.value = '';
  rotation.value = 0;
  aspectMode.value = 'free';
  loadedSourceImg = null;
  workingCanvas.value = null;
  revokePreviewUrl();

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image load failed'));
      el.src = src;
    });

    loadedSourceImg = img;
    renderWorkingCanvas(img, 0);
    cropRect.value = createInitialCropRect(workingWidth.value, workingHeight.value, aspectMode.value, 0.04);
  } catch {
    loadError.value = t('book.coverCropLoadError');
  } finally {
    loading.value = false;
  }
}

function handleSelectRatio(mode: CropAspectMode): void {
  aspectMode.value = mode;
  if (workingWidth.value && workingHeight.value) {
    cropRect.value = applyAspectModeToRect(
      cropRect.value,
      workingWidth.value,
      workingHeight.value,
      mode
    );
  }
  const opt = RATIO_OPTIONS.find((r) => r.mode === mode);
  if (opt) {
    announce(t('book.coverCropLiveRatio', { label: t(opt.labelKey) }));
  }
}

function handleRotate(delta: 90 | -90): void {
  if (!loadedSourceImg) return;
  rotation.value = rotateQuarterTurn(rotation.value, delta);
  renderWorkingCanvas(loadedSourceImg, rotation.value);
  cropRect.value = createInitialCropRect(
    workingWidth.value,
    workingHeight.value,
    aspectMode.value,
    0.04
  );
  announce(t('book.coverCropLiveRotated', { deg: rotation.value }));
}

function handleReset(): void {
  if (!workingWidth.value || !workingHeight.value) return;
  cropRect.value = createInitialCropRect(
    workingWidth.value,
    workingHeight.value,
    aspectMode.value,
    0.04
  );
  announce(t('book.coverCropLiveReset'));
}

function startPointerDrag(handle: CropHandle, event: PointerEvent): void {
  if (event.button !== 0 || isBusy.value || !stageRef.value) return;
  const stageBounds = stageRef.value.getBoundingClientRect();
  if (stageBounds.width < 10 || stageBounds.height < 10) return;

  event.preventDefault();
  event.stopPropagation();

  activeHandle.value = handle;
  activePointerId = event.pointerId;
  dragStartClientX = event.clientX;
  dragStartClientY = event.clientY;
  dragStartRect = { ...cropRect.value };
  stageBoxWidth = stageBounds.width;
  stageBoxHeight = stageBounds.height;

  const targetEl = event.currentTarget as HTMLElement | null;
  targetEl?.setPointerCapture?.(event.pointerId);
}

function handlePointerMove(event: PointerEvent): void {
  if (!activeHandle.value || activePointerId !== event.pointerId || !dragStartRect) return;
  const dxNorm = (event.clientX - dragStartClientX) / stageBoxWidth;
  const dyNorm = (event.clientY - dragStartClientY) / stageBoxHeight;

  if (activeHandle.value === 'move') {
    cropRect.value = moveCropRect(dragStartRect, dxNorm, dyNorm);
  } else {
    cropRect.value = resizeCropRect({
      start: dragStartRect,
      handle: activeHandle.value,
      dxNorm,
      dyNorm,
      imageWidth: workingWidth.value,
      imageHeight: workingHeight.value,
      aspectRatio: getAspectRatioValue(aspectMode.value)
    });
  }
}

function endPointerDrag(event: PointerEvent): void {
  if (activePointerId !== event.pointerId) return;
  const targetEl = event.currentTarget as HTMLElement | null;
  if (targetEl?.hasPointerCapture?.(event.pointerId)) {
    targetEl.releasePointerCapture(event.pointerId);
  }
  activeHandle.value = null;
  activePointerId = null;
  dragStartRect = null;
}

function handleKeyboardAdjust(handle: CropHandle, event: KeyboardEvent): void {
  if (
    event.key !== 'ArrowLeft' &&
    event.key !== 'ArrowRight' &&
    event.key !== 'ArrowUp' &&
    event.key !== 'ArrowDown'
  ) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  const step = event.shiftKey ? KEYBOARD_STEP * 3 : KEYBOARD_STEP;
  const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
  const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;

  if (handle === 'move') {
    cropRect.value = moveCropRect(cropRect.value, dx, dy);
    announce(t('book.coverCropLiveMoved'));
  } else {
    cropRect.value = resizeCropRect({
      start: cropRect.value,
      handle,
      dxNorm: dx,
      dyNorm: dy,
      imageWidth: workingWidth.value,
      imageHeight: workingHeight.value,
      aspectRatio: getAspectRatioValue(aspectMode.value)
    });
    announce(t('book.coverCropLiveResized'));
  }
}

async function handleConfirmCrop(): Promise<void> {
  if (!workingCanvas.value || !workingWidth.value || !workingHeight.value || isBusy.value) return;
  exporting.value = true;
  try {
    const box = computePixelCropBox(cropRect.value, workingWidth.value, workingHeight.value);
    const outCanvas = document.createElement('canvas');
    outCanvas.width = box.outWidth;
    outCanvas.height = box.outHeight;
    const ctx = outCanvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D unavailable');

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      workingCanvas.value,
      box.sx,
      box.sy,
      box.sw,
      box.sh,
      0,
      0,
      box.outWidth,
      box.outHeight
    );

    const dataUrl = outCanvas.toDataURL('image/jpeg', 0.92);
    emit('confirm', dataUrl);
  } finally {
    exporting.value = false;
  }
}

function handleClose(): void {
  if (props.uploading || exporting.value) return;
  emit('close');
}

watch(
  () => [props.open, props.imageSrc] as const,
  ([isOpen, src]) => {
    if (isOpen && src) {
      void loadImage(src);
    } else if (!isOpen) {
      loadedSourceImg = null;
      workingCanvas.value = null;
      revokePreviewUrl();
      loadError.value = '';
    }
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  revokePreviewUrl();
  if (liveTimer !== null) {
    window.clearTimeout(liveTimer);
  }
});
</script>

<template>
  <BaseModal
    :open="open"
    :title="t('book.coverCropModalTitle')"
    :closable="!uploading && !exporting"
    max-width="640px"
    @close="handleClose"
  >
    <div class="ds-stack crop-modal">
      <p class="ds-text-muted crop-hint">{{ t('book.coverCropHint') }}</p>

      <!-- Barre d'outils : ratios rapides + rotation ±90° + réinitialisation -->
      <div class="crop-toolbar">
        <div class="crop-toolbar__group" role="group" :aria-label="t('book.coverCropModalTitle')">
          <button
            v-for="opt in RATIO_OPTIONS"
            :key="opt.mode"
            type="button"
            class="ds-btn ds-btn--sm"
            :class="{ 'ds-btn--primary': aspectMode === opt.mode }"
            :disabled="isBusy || Boolean(loadError)"
            @click="handleSelectRatio(opt.mode)"
          >
            {{ t(opt.labelKey) }}
          </button>
        </div>

        <div class="crop-toolbar__group">
          <button
            type="button"
            class="ds-btn ds-btn--sm crop-icon-btn"
            :disabled="isBusy || Boolean(loadError)"
            :aria-label="t('book.coverCropRotateLeftAria')"
            :title="t('book.coverCropRotateLeftAria')"
            @click="handleRotate(-90)"
          >
            <RotateCcw :size="15" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="ds-btn ds-btn--sm crop-icon-btn"
            :disabled="isBusy || Boolean(loadError)"
            :aria-label="t('book.coverCropRotateRightAria')"
            :title="t('book.coverCropRotateRightAria')"
            @click="handleRotate(90)"
          >
            <RotateCw :size="15" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="ds-btn ds-btn--sm"
            :disabled="isBusy || Boolean(loadError)"
            @click="handleReset"
          >
            <Maximize2 :size="14" aria-hidden="true" />
            <span>{{ t('book.coverCropResetBtn') }}</span>
          </button>
        </div>
      </div>

      <!-- Zone de recadrage interactive -->
      <div class="crop-viewport">
        <p v-if="loading" class="ds-text-muted">{{ t('app.loading') }}</p>
        <div v-else-if="loadError" class="ds-banner ds-banner--danger" role="alert">
          {{ loadError }}
        </div>
        <div v-else-if="previewUrl" ref="stageRef" class="crop-stage">
          <img
            :src="previewUrl"
            :alt="t('book.coverSectionTitle')"
            class="crop-stage__img"
            draggable="false"
          />

          <!-- Voile assombri strictement clippé aux bords de la photo (sans jamais rogner les poignées) -->
          <div class="crop-scrim-clip" aria-hidden="true">
            <div class="crop-scrim-hole" :style="cropBoxStyle" />
          </div>

          <!-- Cadre de recadrage + poignée de déplacement -->
          <div
            class="crop-box"
            :class="{ 'crop-box--dragging': activeHandle === 'move' }"
            :style="cropBoxStyle"
            role="button"
            tabindex="0"
            :aria-label="t('book.coverCropFrameAria')"
            @pointerdown="startPointerDrag('move', $event)"
            @pointermove="handlePointerMove"
            @pointerup="endPointerDrag"
            @pointercancel="endPointerDrag"
            @lostpointercapture="endPointerDrag"
            @keydown="handleKeyboardAdjust('move', $event)"
          >
            <!-- Grille des tiers 3x3 -->
            <span class="crop-grid" aria-hidden="true">
              <span class="crop-grid__v crop-grid__v--1" />
              <span class="crop-grid__v crop-grid__v--2" />
              <span class="crop-grid__h crop-grid__h--1" />
              <span class="crop-grid__h crop-grid__h--2" />
            </span>

            <!-- 8 poignées de redimensionnement (coins + bords) avec zone tactile élargie -->
            <button
              v-for="h in RESIZE_HANDLES"
              :key="h.id"
              type="button"
              class="crop-handle"
              :class="[`crop-handle--${h.id}`, { 'crop-handle--active': activeHandle === h.id }]"
              :aria-label="t('book.coverCropHandleAria', { corner: h.label })"
              @pointerdown="startPointerDrag(h.id, $event)"
              @pointermove="handlePointerMove"
              @pointerup="endPointerDrag"
              @pointercancel="endPointerDrag"
              @lostpointercapture="endPointerDrag"
              @keydown="handleKeyboardAdjust(h.id, $event)"
            />
          </div>
        </div>
      </div>

      <div v-if="pixelPreviewInfo" class="ds-row ds-row--between crop-meta-bar">
        <span class="ds-text-muted crop-dims">
          <Crop :size="13" aria-hidden="true" />
          {{ pixelPreviewInfo.outWidth }} × {{ pixelPreviewInfo.outHeight }} px
        </span>
        <span v-if="rotation !== 0" class="ds-badge">{{ rotation }}°</span>
      </div>

      <div class="crop-sr-only" aria-live="polite">{{ liveAnnouncement }}</div>
    </div>

    <template #footer>
      <button type="button" class="ds-btn" :disabled="uploading || exporting" @click="handleClose">
        {{ t('app.cancel') }}
      </button>
      <button
        v-if="allowSkip"
        type="button"
        class="ds-btn"
        :disabled="uploading || exporting"
        @click="emit('skip')"
      >
        {{ t('book.coverCropSkipBtn') }}
      </button>
      <button
        type="button"
        class="ds-btn ds-btn--primary"
        :disabled="isBusy || Boolean(loadError) || !previewUrl"
        @click="handleConfirmCrop"
      >
        <Check :size="15" aria-hidden="true" />
        {{ uploading || exporting ? t('book.coverCropApplyingBtn') : t('book.coverCropApplyBtn') }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.crop-modal {
  gap: var(--space-3);
}

.crop-hint {
  margin: 0;
  font-size: 0.85rem;
  text-wrap: pretty;
}

.crop-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.crop-toolbar__group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1);
}

.crop-icon-btn {
  min-inline-size: var(--target-size);
  min-block-size: var(--target-size);
  padding-inline: var(--space-2);
}

.crop-viewport {
  display: flex;
  align-items: center;
  justify-content: center;
  min-block-size: 220px;
  padding: var(--space-5);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
  overflow: hidden;
}

.crop-stage {
  position: relative;
  display: inline-block;
  line-height: 0;
  max-inline-size: 100%;
  overflow: visible;
  -webkit-user-select: none;
  user-select: none;
}

.crop-stage__img {
  display: block;
  max-inline-size: 100%;
  max-block-size: min(50dvh, 420px);
  width: auto;
  height: auto;
  border-radius: var(--radius-sm);
  pointer-events: none;
  -webkit-user-select: none;
  user-select: none;
}

.crop-scrim-clip {
  position: absolute;
  inset: 0;
  overflow: hidden;
  border-radius: var(--radius-sm);
  pointer-events: none;
}

.crop-scrim-hole {
  position: absolute;
  box-shadow: 0 0 0 9999px var(--bg-backdrop);
}

.crop-box {
  position: absolute;
  box-sizing: border-box;
  border: 2px solid var(--accent-contrast);
  outline: 1px solid var(--accent);
  cursor: grab;
  touch-action: none;
  -webkit-user-select: none;
  user-select: none;
}

.crop-box--dragging {
  cursor: grabbing;
}

.crop-box:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.crop-grid {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.crop-grid__v,
.crop-grid__h {
  position: absolute;
  background: var(--accent-contrast);
  opacity: 0.45;
}

.crop-grid__v {
  top: 0;
  bottom: 0;
  width: 1px;
}

.crop-grid__v--1 {
  left: 33.3333%;
}

.crop-grid__v--2 {
  left: 66.6667%;
}

.crop-grid__h {
  left: 0;
  right: 0;
  height: 1px;
}

.crop-grid__h--1 {
  top: 33.3333%;
}

.crop-grid__h--2 {
  top: 66.6667%;
}

/* Poignées visuelles compactes avec zone tactile élargie >= 44px sur mobile */
.crop-handle {
  position: absolute;
  padding: 0;
  border: 2px solid var(--accent);
  background: var(--accent-contrast);
  border-radius: 3px;
  box-shadow: var(--shadow-sm);
  touch-action: none;
  -webkit-user-select: none;
  user-select: none;
  z-index: 2;
}

.crop-handle::after {
  content: '';
  position: absolute;
  inset: -14px;
}

@media (pointer: coarse) {
  .crop-handle::after {
    inset: -18px;
  }
}

.crop-handle--active,
.crop-handle:focus-visible {
  background: var(--accent);
  border-color: var(--accent-contrast);
  transform: translate(-50%, -50%) scale(1.15);
}

.crop-handle--nw,
.crop-handle--ne,
.crop-handle--se,
.crop-handle--sw {
  width: 16px;
  height: 16px;
  transform: translate(-50%, -50%);
}

.crop-handle--nw {
  top: 0;
  left: 0;
  cursor: nwse-resize;
}

.crop-handle--ne {
  top: 0;
  left: 100%;
  cursor: nesw-resize;
}

.crop-handle--se {
  top: 100%;
  left: 100%;
  cursor: nwse-resize;
}

.crop-handle--sw {
  top: 100%;
  left: 0;
  cursor: nesw-resize;
}

.crop-handle--n,
.crop-handle--s {
  width: 28px;
  height: 8px;
  left: 50%;
  transform: translate(-50%, -50%);
  border-radius: var(--radius-pill);
  cursor: ns-resize;
}

.crop-handle--n {
  top: 0;
}

.crop-handle--s {
  top: 100%;
}

.crop-handle--e,
.crop-handle--w {
  width: 8px;
  height: 28px;
  top: 50%;
  transform: translate(-50%, -50%);
  border-radius: var(--radius-pill);
  cursor: ew-resize;
}

.crop-handle--w {
  left: 0;
}

.crop-handle--e {
  left: 100%;
}

.crop-meta-bar {
  font-size: 0.8rem;
}

.crop-dims {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.crop-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}
</style>

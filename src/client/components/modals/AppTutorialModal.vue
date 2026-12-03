<!-- src/client/components/modals/AppTutorialModal.vue -->
<!-- Tutoriel interactif de prise en main en 6 écrans courts (zéro scroll mobile, points de progression,
     navigation Précédent/Suivant, swipe tactile, clavier, 100 % Design Tokens et i18n). -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch, type Component } from 'vue';
import {
  Bell,
  BookOpen,
  Camera,
  ChevronLeft,
  ChevronRight,
  EyeOff,
  FileSpreadsheet,
  Filter,
  Gift,
  HandHeart,
  Home,
  Layers,
  Lock,
  QrCode,
  ScanBarcode,
  Share2,
  ShieldCheck,
  Sparkles,
  Users,
  WifiOff
} from '@lucide/vue';
import BaseModal from '../base/BaseModal.vue';
import { t } from '../../../shared/locales';

interface TutorialPoint {
  icon: Component;
  titleKey: string;
  descKey: string;
}

interface TutorialSlide {
  id: string;
  heroIcon: Component;
  accentIcon: Component;
  titleKey: string;
  subtitleKey: string;
  points: TutorialPoint[];
}

const SLIDES: TutorialSlide[] = [
  {
    id: 'welcome',
    heroIcon: BookOpen,
    accentIcon: Sparkles,
    titleKey: 'tutorial.s1Title',
    subtitleKey: 'tutorial.s1Subtitle',
    points: [
      { icon: Layers, titleKey: 'tutorial.s1Point1Title', descKey: 'tutorial.s1Point1Desc' },
      { icon: WifiOff, titleKey: 'tutorial.s1Point2Title', descKey: 'tutorial.s1Point2Desc' },
      { icon: ShieldCheck, titleKey: 'tutorial.s1Point3Title', descKey: 'tutorial.s1Point3Desc' }
    ]
  },
  {
    id: 'add',
    heroIcon: ScanBarcode,
    accentIcon: Camera,
    titleKey: 'tutorial.s2Title',
    subtitleKey: 'tutorial.s2Subtitle',
    points: [
      { icon: ScanBarcode, titleKey: 'tutorial.s2Point1Title', descKey: 'tutorial.s2Point1Desc' },
      { icon: Camera, titleKey: 'tutorial.s2Point2Title', descKey: 'tutorial.s2Point2Desc' },
      { icon: FileSpreadsheet, titleKey: 'tutorial.s2Point3Title', descKey: 'tutorial.s2Point3Desc' }
    ]
  },
  {
    id: 'browse',
    heroIcon: Filter,
    accentIcon: Layers,
    titleKey: 'tutorial.s3Title',
    subtitleKey: 'tutorial.s3Subtitle',
    points: [
      { icon: Layers, titleKey: 'tutorial.s3Point1Title', descKey: 'tutorial.s3Point1Desc' },
      { icon: Filter, titleKey: 'tutorial.s3Point2Title', descKey: 'tutorial.s3Point2Desc' },
      { icon: BookOpen, titleKey: 'tutorial.s3Point3Title', descKey: 'tutorial.s3Point3Desc' }
    ]
  },
  {
    id: 'household',
    heroIcon: Home,
    accentIcon: Users,
    titleKey: 'tutorial.s4Title',
    subtitleKey: 'tutorial.s4Subtitle',
    points: [
      { icon: QrCode, titleKey: 'tutorial.s4Point1Title', descKey: 'tutorial.s4Point1Desc' },
      { icon: Lock, titleKey: 'tutorial.s4Point2Title', descKey: 'tutorial.s4Point2Desc' },
      { icon: Users, titleKey: 'tutorial.s4Point3Title', descKey: 'tutorial.s4Point3Desc' }
    ]
  },
  {
    id: 'friends',
    heroIcon: Gift,
    accentIcon: Share2,
    titleKey: 'tutorial.s5Title',
    subtitleKey: 'tutorial.s5Subtitle',
    points: [
      { icon: Share2, titleKey: 'tutorial.s5Point1Title', descKey: 'tutorial.s5Point1Desc' },
      { icon: Gift, titleKey: 'tutorial.s5Point2Title', descKey: 'tutorial.s5Point2Desc' },
      { icon: EyeOff, titleKey: 'tutorial.s5Point3Title', descKey: 'tutorial.s5Point3Desc' }
    ]
  },
  {
    id: 'daily',
    heroIcon: Bell,
    accentIcon: HandHeart,
    titleKey: 'tutorial.s6Title',
    subtitleKey: 'tutorial.s6Subtitle',
    points: [
      { icon: HandHeart, titleKey: 'tutorial.s6Point1Title', descKey: 'tutorial.s6Point1Desc' },
      { icon: Bell, titleKey: 'tutorial.s6Point2Title', descKey: 'tutorial.s6Point2Desc' },
      { icon: ScanBarcode, titleKey: 'tutorial.s6Point3Title', descKey: 'tutorial.s6Point3Desc' }
    ]
  }
];

const props = defineProps<{
  open: boolean;
  isReplay?: boolean;
  busy?: boolean;
}>();

const emit = defineEmits<{
  (e: 'skip'): void;
  (e: 'finish'): void;
}>();

const stepIndex = ref(0);
const touchStartX = ref<number | null>(null);
const touchStartY = ref<number | null>(null);

const totalSteps = SLIDES.length;
const currentSlide = computed(() => SLIDES[stepIndex.value] ?? SLIDES[0]);
const isFirstStep = computed(() => stepIndex.value === 0);
const isLastStep = computed(() => stepIndex.value === totalSteps - 1);

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      stepIndex.value = 0;
    }
  }
);

function goPrev(): void {
  if (stepIndex.value > 0) stepIndex.value -= 1;
}

function goNext(): void {
  if (stepIndex.value < totalSteps - 1) {
    stepIndex.value += 1;
  } else {
    emit('finish');
  }
}

function goToStep(index: number): void {
  if (index >= 0 && index < totalSteps) {
    stepIndex.value = index;
  }
}

function handleTouchStart(event: TouchEvent): void {
  if (event.touches.length !== 1) return;
  touchStartX.value = event.touches[0].clientX;
  touchStartY.value = event.touches[0].clientY;
}

function handleTouchEnd(event: TouchEvent): void {
  if (touchStartX.value === null || touchStartY.value === null || event.changedTouches.length === 0) return;
  const dx = event.changedTouches[0].clientX - touchStartX.value;
  const dy = event.changedTouches[0].clientY - touchStartY.value;
  touchStartX.value = null;
  touchStartY.value = null;

  // Déclenche uniquement sur un geste horizontal franc (évite tout conflit avec un léger mouvement vertical)
  if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
    if (dx < 0 && !isLastStep.value) {
      stepIndex.value += 1;
    } else if (dx > 0 && !isFirstStep.value) {
      stepIndex.value -= 1;
    }
  }
}

function handleKeydown(event: KeyboardEvent): void {
  if (!props.open) return;
  if (event.key === 'ArrowRight') {
    event.preventDefault();
    if (!isLastStep.value) stepIndex.value += 1;
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault();
    if (!isFirstStep.value) stepIndex.value -= 1;
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleKeydown);
});
</script>

<template>
  <BaseModal
    :open="open"
    :title="t('tutorial.modalTitle')"
    max-width="520px"
    @close="emit('skip')"
  >
    <div
      class="tutorial-stage"
      @touchstart.passive="handleTouchStart"
      @touchend.passive="handleTouchEnd"
    >
      <!-- Barre supérieure discrète : compteur + raccourci Passer -->
      <div class="tutorial-top">
        <span class="ds-badge ds-badge--accent" aria-live="polite">
          {{ t('tutorial.stepCounter', { current: stepIndex + 1, total: totalSteps }) }}
        </span>
        <button
          v-if="!isReplay"
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm tutorial-skip-btn"
          :disabled="busy"
          @click="emit('skip')"
        >
          {{ t('tutorial.skipBtn') }}
        </button>
      </div>

      <!-- Visuel compact adapté à tous les thèmes -->
      <div class="tutorial-hero" aria-hidden="true">
        <div class="tutorial-hero__circle">
          <component :is="currentSlide.heroIcon" :size="30" />
        </div>
        <div class="tutorial-hero__badge">
          <component :is="currentSlide.accentIcon" :size="15" />
        </div>
      </div>

      <!-- Titre & sous-titre courts -->
      <div class="tutorial-heading">
        <h3 class="tutorial-heading__title">{{ t(currentSlide.titleKey) }}</h3>
        <p class="ds-text-muted tutorial-heading__subtitle">{{ t(currentSlide.subtitleKey) }}</p>
      </div>

      <!-- 3 points synthétiques calibrés pour tenir sur 1 écran mobile -->
      <ul class="tutorial-points">
        <li v-for="pt in currentSlide.points" :key="pt.titleKey" class="tutorial-point">
          <span class="tutorial-point__icon" aria-hidden="true">
            <component :is="pt.icon" :size="17" />
          </span>
          <div class="tutorial-point__text">
            <strong class="tutorial-point__title">{{ t(pt.titleKey) }}</strong>
            <span class="ds-text-muted tutorial-point__desc">{{ t(pt.descKey) }}</span>
          </div>
        </li>
      </ul>
    </div>

    <template #footer>
      <div class="tutorial-footer">
        <!-- Indicateur de progression en points cliquables -->
        <div class="tutorial-dots" role="tablist" :aria-label="t('tutorial.modalTitle')">
          <button
            v-for="(slide, idx) in SLIDES"
            :key="slide.id"
            type="button"
            role="tab"
            class="tutorial-dot-btn"
            :aria-selected="idx === stepIndex"
            :aria-label="t('tutorial.dotAria', { step: idx + 1, total: totalSteps })"
            @click="goToStep(idx)"
          >
            <span class="tutorial-dot" :class="{ 'tutorial-dot--active': idx === stepIndex }" />
          </button>
        </div>

        <!-- Boutons Précédent / Suivant ou Terminer -->
        <div class="tutorial-nav">
          <button
            v-if="!isFirstStep"
            type="button"
            class="ds-btn ds-btn--sm"
            :disabled="busy"
            @click="goPrev"
          >
            <ChevronLeft :size="16" aria-hidden="true" />
            <span>{{ t('tutorial.prevBtn') }}</span>
          </button>
          <button
            v-else-if="!isReplay"
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm"
            :disabled="busy"
            @click="emit('skip')"
          >
            {{ t('tutorial.skipBtn') }}
          </button>
          <span v-else />

          <button
            type="button"
            class="ds-btn ds-btn--primary ds-btn--sm"
            :disabled="busy"
            @click="goNext"
          >
            <span>
              {{
                isLastStep
                  ? isReplay
                    ? t('tutorial.closeReplayBtn')
                    : t('tutorial.finishBtn')
                  : t('tutorial.nextBtn')
              }}
            </span>
            <ChevronRight v-if="!isLastStep" :size="16" aria-hidden="true" />
          </button>
        </div>
      </div>
    </template>
  </BaseModal>
</template>

<style scoped>
.tutorial-stage {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  touch-action: pan-y;
}

.tutorial-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.tutorial-skip-btn {
  font-size: 0.8rem;
  padding-inline: var(--space-2);
}

.tutorial-hero {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-inline: auto;
  width: 66px;
  height: 66px;
}

.tutorial-hero__circle {
  width: 62px;
  height: 62px;
  border-radius: var(--radius-pill);
  background: var(--accent-soft);
  border: 1.5px solid var(--accent-border);
  color: var(--accent);
  display: flex;
  align-items: center;
  justify-content: center;
}

.tutorial-hero__badge {
  position: absolute;
  right: -2px;
  bottom: -2px;
  width: 26px;
  height: 26px;
  border-radius: var(--radius-pill);
  background: var(--accent);
  color: var(--text-on-accent);
  border: 2px solid var(--bg-surface);
  display: flex;
  align-items: center;
  justify-content: center;
}

.tutorial-heading {
  text-align: center;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.tutorial-heading__title {
  margin: 0;
  font-size: 1.08rem;
  font-weight: 700;
  color: var(--text-primary);
  line-height: 1.25;
}

.tutorial-heading__subtitle {
  margin: 0;
  font-size: 0.85rem;
  line-height: 1.35;
}

.tutorial-points {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.tutorial-point {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
}

.tutorial-point__icon {
  width: 30px;
  height: 30px;
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  color: var(--accent);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 1px;
}

.tutorial-point__text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.tutorial-point__title {
  font-size: 0.88rem;
  color: var(--text-primary);
  line-height: 1.25;
}

.tutorial-point__desc {
  font-size: 0.8rem;
  line-height: 1.35;
}

.tutorial-footer {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.tutorial-dots {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
}

.tutorial-dot-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 24px;
  padding: 0;
  border: none;
  background: transparent;
  cursor: pointer;
}

.tutorial-dot {
  width: 8px;
  height: 8px;
  border-radius: var(--radius-pill);
  background: var(--border-strong);
  transition: width 0.18s ease, background-color 0.18s ease;
}

.tutorial-dot--active {
  width: 22px;
  background: var(--accent);
}

.tutorial-nav {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}
</style>

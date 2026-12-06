<!-- src/client/App.vue -->
<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from 'vue';
import AppHeader from './components/base/AppHeader.vue';
import ActivityBanner from './components/base/ActivityBanner.vue';
import PwaReloadPrompt from './components/base/PwaReloadPrompt.vue';
import { useAuthStore } from './stores/auth.store';
import { useUiStore } from './stores/ui.store';
import { useJobsStore } from './stores/jobs.store';
import { useLibraryStore } from './stores/library.store';
import { useScanStore } from './stores/scan.store';
import { useSocialStore } from './stores/social.store';
import { isDevEnvironment } from './utils/env.util';
import { t } from '../shared/locales';

const AppTutorialModal = defineAsyncComponent(() => import('./components/modals/AppTutorialModal.vue'));
const NotificationOnboardingModal = defineAsyncComponent(
  () => import('./components/modals/NotificationOnboardingModal.vue')
);
const ManualBookMatchModal = defineAsyncComponent(() => import('./components/modals/ManualBookMatchModal.vue'));

const authStore = useAuthStore();
const uiStore = useUiStore();
const jobsStore = useJobsStore();
const libraryStore = useLibraryStore();
const scanStore = useScanStore();
const socialStore = useSocialStore();
const isDevEnv = isDevEnvironment();

const tutorialDismissedLocally = ref(false);
const tutorialSaving = ref(false);

const isAutoTutorialOpen = computed(() =>
  Boolean(
    authStore.isAuthenticated &&
      authStore.profile &&
      !authStore.profile.user.tutorialSeen &&
      !tutorialDismissedLocally.value
  )
);

const isTutorialOpen = computed(() => uiStore.tutorialManualOpen || isAutoTutorialOpen.value);

const isTutorialReplay = computed(() =>
  Boolean(uiStore.tutorialManualOpen && authStore.profile?.user.tutorialSeen)
);

const isNotifOnboardingOpen = computed(() =>
  Boolean(
    authStore.isAuthenticated &&
      authStore.profile &&
      !authStore.profile.user.onboardingNotifSeen &&
      !isTutorialOpen.value
  )
);

async function handleCloseTutorial(skipped: boolean): Promise<void> {
  const wasReplay = isTutorialReplay.value;
  uiStore.closeTutorial();
  if (wasReplay) return;

  tutorialDismissedLocally.value = true;
  if (skipped) {
    uiStore.pushToast(t('tutorial.skippedToast'), 'info', 4500);
  }
  if (authStore.profile && !authStore.profile.user.tutorialSeen) {
    tutorialSaving.value = true;
    try {
      await authStore.updateProfile({ tutorialSeen: true });
    } catch {
      // Fermé pour cette session même en cas d'erreur réseau/hors-ligne
    } finally {
      tutorialSaving.value = false;
    }
  }
}

// Observe le couple strict (userId:libraryId) :
// - Zéro reset sur un simple updateProfile (thème, pseudo, tutoriel),
// - Reset mémoire complet de tous les stores + bascule historique & SSE à toute déconnexion ou changement de compte/foyer.
watch(
  () => (authStore.profile ? `${authStore.profile.user.id}:${authStore.profile.library.id}` : null),
  async (nextScope, prevScope) => {
    if (!nextScope) {
      tutorialDismissedLocally.value = false;
      uiStore.closeTutorial();
      jobsStore.resetState();
      scanStore.resetState();
      libraryStore.resetState();
      socialStore.resetState();
      return;
    }

    const switchedIdentityOrLibrary = Boolean(prevScope && prevScope !== nextScope);
    if (switchedIdentityOrLibrary) {
      tutorialDismissedLocally.value = false;
      uiStore.closeTutorial();
      jobsStore.resetState();
      scanStore.resetState();
      libraryStore.resetState();
      socialStore.resetState();
    }

    scanStore.reloadRecentSearchHistoryForCurrentUser();
    await libraryStore.hydrateFromLocalCache();
    void libraryStore.syncNow(switchedIdentityOrLibrary ? { forceFullPull: true } : undefined);
    const onboardingOpen = Boolean(
      authStore.profile &&
        (!authStore.profile.user.tutorialSeen || !authStore.profile.user.onboardingNotifSeen)
    );
    void libraryStore.fetchManualMatches({ autoOpenIfPending: !onboardingOpen });
    jobsStore.connectStream();
  },
  { immediate: true }
);

// Reprise automatique PUSH -> PULL dès le retour du réseau
watch(
  () => uiStore.isOffline,
  async (offline, wasOffline) => {
    if (wasOffline && !offline && authStore.isAuthenticated) {
      uiStore.pushToast(t('app.onlineRestored'), 'info', 2500);
      await libraryStore.syncNow();
    }
  }
);

onBeforeUnmount(() => {
  jobsStore.disconnectStream();
});
</script>

<template>
  <div class="app-shell">
    <div v-if="isDevEnv && !authStore.isAuthenticated" class="dev-env-strip" role="status">
      {{ t('app.devEnvBanner') }}
    </div>
    <AppHeader v-if="authStore.isAuthenticated" />
    <ActivityBanner />

    <main class="app-main">
      <router-view />
    </main>

    <PwaReloadPrompt />
    <AppTutorialModal
      v-if="isTutorialOpen"
      :open="isTutorialOpen"
      :is-replay="isTutorialReplay"
      :busy="tutorialSaving"
      @skip="handleCloseTutorial(true)"
      @finish="handleCloseTutorial(false)"
    />
    <NotificationOnboardingModal v-if="isNotifOnboardingOpen" :open="isNotifOnboardingOpen" />
    <ManualBookMatchModal v-if="authStore.isAuthenticated && libraryStore.manualMatchModalOpen" />
  </div>
</template>

<style scoped>
.dev-env-strip {
  padding: var(--space-1) var(--space-3);
  text-align: center;
  font-size: 0.78rem;
  font-weight: 700;
  background: var(--status-wish-bg);
  color: var(--status-wish-text);
  border-bottom: 1px solid var(--border-subtle);
}
</style>

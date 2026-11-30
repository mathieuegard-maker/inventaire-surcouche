<!-- src/client/App.vue -->
<script setup lang="ts">
import { onBeforeUnmount, watch } from 'vue';
import AppHeader from './components/base/AppHeader.vue';
import ActivityBanner from './components/base/ActivityBanner.vue';
import PwaReloadPrompt from './components/base/PwaReloadPrompt.vue';
import NotificationOnboardingModal from './components/modals/NotificationOnboardingModal.vue';
import ManualBookMatchModal from './components/modals/ManualBookMatchModal.vue';
import { useAuthStore } from './stores/auth.store';
import { useUiStore } from './stores/ui.store';
import { useJobsStore } from './stores/jobs.store';
import { useLibraryStore } from './stores/library.store';
import { isDevEnvironment } from './utils/env.util';
import { t } from '../shared/locales';

const authStore = useAuthStore();
const uiStore = useUiStore();
const jobsStore = useJobsStore();
const libraryStore = useLibraryStore();
const isDevEnv = isDevEnvironment();

watch(
  () => authStore.isAuthenticated,
  async (loggedIn) => {
    if (loggedIn) {
      await libraryStore.hydrateFromLocalCache();
      void libraryStore.syncNow();
      const onboardingOpen = Boolean(authStore.profile && !authStore.profile.user.onboardingNotifSeen);
      void libraryStore.fetchManualMatches({ autoOpenIfPending: !onboardingOpen });
      jobsStore.connectStream();
    } else {
      jobsStore.disconnectStream();
    }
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
    <NotificationOnboardingModal
      :open="Boolean(authStore.isAuthenticated && authStore.profile && !authStore.profile.user.onboardingNotifSeen)"
    />
    <ManualBookMatchModal v-if="authStore.isAuthenticated" />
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

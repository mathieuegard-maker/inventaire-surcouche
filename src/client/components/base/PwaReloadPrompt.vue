<!-- src/client/components/base/PwaReloadPrompt.vue -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRegisterSW } from 'virtual:pwa-register/vue';
import BaseModal from './BaseModal.vue';
import { activateServiceWorkerUpdateAndReload } from '../../composables/useAppUpdate';
import { useJobsStore } from '../../stores/jobs.store';
import { t } from '../../../shared/locales';

let swRegistration: ServiceWorkerRegistration | undefined;
const isUpdating = ref(false);
const jobsStore = useJobsStore();

const { offlineReady, needRefresh, updateServiceWorker } = useRegisterSW({
  immediate: true,
  onRegisteredSW(_swUrl, registration) {
    swRegistration = registration;
  }
});

const isOpen = computed(() => needRefresh.value);

const modalTitle = computed(() => t('pwa.updateAvailableTitle'));

function checkForUpdate(): void {
  if (swRegistration) {
    void swRegistration.update();
  }
}

function handleVisibilityChange(): void {
  if (document.visibilityState === 'visible') {
    checkForUpdate();
  }
}

function dismissPrompt(): void {
  offlineReady.value = false;
  needRefresh.value = false;
}

async function applyUpdate(): Promise<void> {
  if (isUpdating.value) return;
  isUpdating.value = true;

  await activateServiceWorkerUpdateAndReload({
    registration: swRegistration,
    updateServiceWorker,
    onBeforeActivate: () => jobsStore.disconnectStream(),
    forceResetIfStuck: true
  });
}

onMounted(() => {
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('focus', checkForUpdate);
});

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  window.removeEventListener('focus', checkForUpdate);
});
</script>

<template>
  <BaseModal :open="isOpen" :title="modalTitle" @close="dismissPrompt">
    <p v-if="needRefresh">{{ t('pwa.updateAvailableMessage') }}</p>
    <p v-else>{{ t('pwa.offlineReadyMessage') }}</p>

    <template #footer>
      <template v-if="needRefresh">
        <button type="button" class="ds-btn" :disabled="isUpdating" @click="dismissPrompt">
          {{ t('pwa.laterBtn') }}
        </button>
        <button type="button" class="ds-btn ds-btn--primary" :disabled="isUpdating" @click="applyUpdate">
          {{ t('pwa.updateNowBtn') }}
        </button>
      </template>
      <button v-else type="button" class="ds-btn ds-btn--primary" @click="dismissPrompt">
        {{ t('pwa.understoodBtn') }}
      </button>
    </template>
  </BaseModal>
</template>

// src/client/composables/useAppUpdate.ts
// Composable DRY partagé (Mon Profil & Administration) pour vérifier l'état de version
// côté serveur / Service Worker et déclencher manuellement la mise à jour de la PWA.

import { computed, ref } from 'vue';
import { APP_VERSION, APP_VERSION_LABEL } from '../../shared/version';
import { t } from '../../shared/locales';
import { useUiStore } from '../stores/ui.store';

export interface MinimalServiceWorkerLike {
  state: string;
  postMessage: (message: unknown) => void;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface MinimalRegistrationLike {
  waiting?: MinimalServiceWorkerLike | null;
  installing?: MinimalServiceWorkerLike | null;
  update: () => Promise<unknown>;
}

/**
 * Attend brièvement qu'un Service Worker fraîchement téléchargé (`installing`) atteigne
 * l'état `installed` afin que l'utilisateur n'ait pas à cliquer deux fois pour appliquer la mise à jour.
 */
export function waitForServiceWorkerInstalled(
  worker: MinimalServiceWorkerLike,
  timeoutMs = 4000
): Promise<boolean> {
  if (worker.state === 'installed') return Promise.resolve(true);
  if (worker.state === 'redundant' || worker.state === 'activated') return Promise.resolve(false);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (installed: boolean) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      worker.removeEventListener('statechange', onStateChange);
      resolve(installed);
    };

    const onStateChange = () => {
      if (worker.state === 'installed') {
        finish(true);
      } else if (worker.state === 'redundant' || worker.state === 'activated') {
        finish(false);
      }
    };

    const timer = globalThis.setTimeout(() => finish(worker.state === 'installed'), timeoutMs);
    worker.addEventListener('statechange', onStateChange);
  });
}

export function useAppUpdate() {
  const uiStore = useUiStore();

  const serverVersion = ref<string | null>(null);
  const hasWaitingServiceWorker = ref(false);
  const checkingUpdate = ref(false);

  const hasVersionMismatch = computed(() =>
    Boolean(serverVersion.value && serverVersion.value !== APP_VERSION)
  );

  const hasUpdateAvailable = computed(
    () => hasVersionMismatch.value || hasWaitingServiceWorker.value
  );

  async function inspectWaitingServiceWorker(): Promise<ServiceWorkerRegistration | null> {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      hasWaitingServiceWorker.value = false;
      return null;
    }
    try {
      const reg = (await navigator.serviceWorker.getRegistration()) ?? null;
      hasWaitingServiceWorker.value = Boolean(reg?.waiting);
      return reg;
    } catch {
      return null;
    }
  }

  async function loadServerHealth(): Promise<void> {
    await inspectWaitingServiceWorker();
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as { version?: string };
      if (typeof data.version === 'string' && data.version.trim()) {
        serverVersion.value = data.version.trim();
      }
    } catch {
      // ignore si hors-ligne
    }
  }

  function triggerReloadOnce(): () => void {
    let reloaded = false;
    return () => {
      if (reloaded) return;
      reloaded = true;
      window.location.reload();
    };
  }

  async function checkOrForceUpdate(): Promise<void> {
    if (checkingUpdate.value) return;
    checkingUpdate.value = true;
    try {
      await loadServerHealth();

      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        const reg = await inspectWaitingServiceWorker();
        if (reg) {
          await reg.update().catch(() => {});
          if (!reg.waiting && reg.installing) {
            await waitForServiceWorkerInstalled(reg.installing, 4000);
          }
          const waiting = reg.waiting;
          if (waiting) {
            hasWaitingServiceWorker.value = true;
            uiStore.pushToast(t('pwa.updatingAppToast'), 'info');
            const doReload = triggerReloadOnce();
            navigator.serviceWorker.addEventListener('controllerchange', doReload, { once: true });
            waiting.postMessage({ type: 'SKIP_WAITING' });
            window.setTimeout(doReload, 1500);
            return;
          }
        }
      }

      if (hasVersionMismatch.value) {
        uiStore.pushToast(t('pwa.updatingAppToast'), 'info');
        window.location.reload();
        return;
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        uiStore.pushToast(t('pwa.checkUpdateOfflineToast'), 'warning');
        return;
      }

      uiStore.pushToast(t('pwa.alreadyUpToDateToast', { version: APP_VERSION_LABEL }), 'success');
    } finally {
      checkingUpdate.value = false;
    }
  }

  return {
    APP_VERSION,
    APP_VERSION_LABEL,
    serverVersion,
    hasWaitingServiceWorker,
    hasVersionMismatch,
    hasUpdateAvailable,
    checkingUpdate,
    loadServerHealth,
    checkOrForceUpdate
  };
}

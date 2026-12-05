// src/client/composables/useAppUpdate.ts
// Composable DRY partagé (PwaReloadPrompt, Mon Profil & Administration) pour vérifier l'état de version
// côté serveur / Service Worker, activer proprement un SW en attente et auto-réparer tout SW bloqué.

import { computed, ref } from 'vue';
import { APP_VERSION, APP_VERSION_LABEL } from '../../shared/version';
import { t } from '../../shared/locales';
import { useJobsStore } from '../stores/jobs.store';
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
  unregister?: () => Promise<boolean>;
}

export interface MinimalServiceWorkerContainerLike {
  getRegistration: () => Promise<MinimalRegistrationLike | undefined>;
  addEventListener: (type: string, listener: () => void, options?: { once?: boolean }) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface MinimalCacheStorageLike {
  keys: () => Promise<string[]>;
  delete: (cacheName: string) => Promise<boolean>;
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

/**
 * Purge uniquement les caches de précaching Workbox (jamais le cache des couvertures `biblio-covers-v2`
 * ni IndexedDB) et désenregistre le Service Worker bloqué afin de garantir un rechargement propre depuis le réseau.
 */
export async function purgeWorkboxPrecachesAndUnregister(
  registration: MinimalRegistrationLike | null | undefined,
  cacheStorage?: MinimalCacheStorageLike | null
): Promise<void> {
  const storage =
    cacheStorage !== undefined
      ? cacheStorage
      : typeof caches !== 'undefined'
        ? caches
        : null;

  if (storage) {
    try {
      const names = await storage.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith('workbox-precache'))
          .map((name) => storage.delete(name).catch(() => false))
      );
    } catch {
      // ignore si Cache API indisponible
    }
  }

  if (registration?.unregister) {
    await registration.unregister().catch(() => false);
  }
}

export interface ActivateUpdateOptions {
  registration?: MinimalRegistrationLike | null;
  updateServiceWorker?: (reloadPage?: boolean) => Promise<void>;
  onBeforeActivate?: () => void;
  forceResetIfStuck?: boolean;
  controllerChangeTimeoutMs?: number;
  swContainer?: MinimalServiceWorkerContainerLike | null;
  cacheStorage?: MinimalCacheStorageLike | null;
  reload?: () => void;
}

export type ActivateUpdateOutcome = 'activated' | 'recovered' | 'reloaded';

/**
 * Active proprement le Service Worker en attente (`SKIP_WAITING` + `controllerchange`) puis recharge.
 * Si le SW en attente refuse de s'activer dans le délai imparti (ou si aucun SW en attente n'existe
 * malgré un écart de version), purge les précaches Workbox et désenregistre le SW bloqué avant reload
 * pour casser toute boucle infinie de mise à jour.
 */
export async function activateServiceWorkerUpdateAndReload(
  options: ActivateUpdateOptions = {}
): Promise<ActivateUpdateOutcome> {
  const forceResetIfStuck = options.forceResetIfStuck !== false;
  const controllerChangeTimeoutMs = options.controllerChangeTimeoutMs ?? 2500;
  const swContainer =
    options.swContainer !== undefined
      ? options.swContainer
      : typeof navigator !== 'undefined' && 'serviceWorker' in navigator
        ? navigator.serviceWorker
        : null;

  let reloaded = false;
  const doReload = () => {
    if (reloaded) return;
    reloaded = true;
    if (options.reload) {
      options.reload();
    } else if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  try {
    options.onBeforeActivate?.();
  } catch {
    // ne jamais bloquer la mise à jour
  }

  let reg: MinimalRegistrationLike | null = options.registration ?? null;
  if (!reg && swContainer) {
    reg = (await swContainer.getRegistration().catch(() => undefined)) ?? null;
  }

  if (reg) {
    await reg.update().catch(() => {});
    if (reg.installing) {
      await waitForServiceWorkerInstalled(reg.installing, 4000);
    }
  }

  const waiting = reg?.waiting ?? null;
  if (waiting && swContainer) {
    const activated = await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        swContainer.removeEventListener('controllerchange', onControllerChange);
        resolve(ok);
      };
      const onControllerChange = () => finish(true);
      const timer = globalThis.setTimeout(() => finish(false), controllerChangeTimeoutMs);

      swContainer.addEventListener('controllerchange', onControllerChange, { once: true });
      try {
        waiting.postMessage({ type: 'SKIP_WAITING' });
      } catch {
        // fallback via updateServiceWorker ou auto-réparation
      }
      if (options.updateServiceWorker) {
        void options.updateServiceWorker(true).catch(() => {});
      }
    });

    if (activated) {
      doReload();
      return 'activated';
    }

    if (forceResetIfStuck) {
      await purgeWorkboxPrecachesAndUnregister(reg, options.cacheStorage);
      doReload();
      return 'recovered';
    }

    doReload();
    return 'reloaded';
  }

  if (forceResetIfStuck && reg) {
    await purgeWorkboxPrecachesAndUnregister(reg, options.cacheStorage);
    doReload();
    return 'recovered';
  }

  doReload();
  return 'reloaded';
}

export function useAppUpdate() {
  const uiStore = useUiStore();
  const jobsStore = useJobsStore();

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

  async function checkOrForceUpdate(): Promise<void> {
    if (checkingUpdate.value) return;
    checkingUpdate.value = true;
    try {
      await loadServerHealth();

      let reg: ServiceWorkerRegistration | null = null;
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        reg = await inspectWaitingServiceWorker();
        if (reg) {
          await reg.update().catch(() => {});
          if (!reg.waiting && reg.installing) {
            await waitForServiceWorkerInstalled(reg.installing, 4000);
          }
          if (reg.waiting) {
            hasWaitingServiceWorker.value = true;
            uiStore.pushToast(t('pwa.updatingAppToast'), 'info');
            await activateServiceWorkerUpdateAndReload({
              registration: reg,
              onBeforeActivate: () => jobsStore.disconnectStream(),
              forceResetIfStuck: true
            });
            return;
          }
        }
      }

      if (hasVersionMismatch.value) {
        uiStore.pushToast(t('pwa.updatingAppToast'), 'info');
        await activateServiceWorkerUpdateAndReload({
          registration: reg,
          onBeforeActivate: () => jobsStore.disconnectStream(),
          forceResetIfStuck: true
        });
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

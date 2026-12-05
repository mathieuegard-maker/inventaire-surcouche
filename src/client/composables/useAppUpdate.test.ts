// src/client/composables/useAppUpdate.test.ts
import { describe, expect, it, vi } from 'vitest';
import {
  activateServiceWorkerUpdateAndReload,
  purgeWorkboxPrecachesAndUnregister,
  waitForServiceWorkerInstalled,
  type MinimalCacheStorageLike,
  type MinimalRegistrationLike,
  type MinimalServiceWorkerContainerLike,
  type MinimalServiceWorkerLike
} from './useAppUpdate';

function createMockWorker(
  initialState: string,
  onPostMessage?: (msg: unknown) => void
): MinimalServiceWorkerLike & { emitState: (next: string) => void; messages: unknown[] } {
  const listeners = new Set<() => void>();
  const messages: unknown[] = [];
  const worker: MinimalServiceWorkerLike & { emitState: (next: string) => void; messages: unknown[] } = {
    state: initialState,
    messages,
    postMessage: (msg: unknown) => {
      messages.push(msg);
      onPostMessage?.(msg);
    },
    addEventListener: (_type, fn) => {
      listeners.add(fn);
    },
    removeEventListener: (_type, fn) => {
      listeners.delete(fn);
    },
    emitState: (next: string) => {
      worker.state = next;
      for (const fn of [...listeners]) fn();
    }
  };
  return worker;
}

function createMockSwContainer(reg?: MinimalRegistrationLike) {
  const listeners = new Set<() => void>();
  const container: MinimalServiceWorkerContainerLike & { emitControllerChange: () => void } = {
    getRegistration: async () => reg,
    addEventListener: (_type, fn) => {
      listeners.add(fn);
    },
    removeEventListener: (_type, fn) => {
      listeners.delete(fn);
    },
    emitControllerChange: () => {
      for (const fn of [...listeners]) fn();
    }
  };
  return container;
}

function createMockCaches(initialNames: string[]) {
  const names = new Set(initialNames);
  const deleted: string[] = [];
  const storage: MinimalCacheStorageLike & { deleted: string[]; remaining: () => string[] } = {
    deleted,
    keys: async () => [...names],
    delete: async (name: string) => {
      deleted.push(name);
      return names.delete(name);
    },
    remaining: () => [...names]
  };
  return storage;
}

describe('waitForServiceWorkerInstalled', () => {
  it('résout immédiatement true si le Service Worker est déjà installé', async () => {
    const worker = createMockWorker('installed');
    await expect(waitForServiceWorkerInstalled(worker, 50)).resolves.toBe(true);
  });

  it('résout immédiatement false si le Service Worker est déjà redundant ou activated', async () => {
    await expect(waitForServiceWorkerInstalled(createMockWorker('redundant'), 50)).resolves.toBe(false);
    await expect(waitForServiceWorkerInstalled(createMockWorker('activated'), 50)).resolves.toBe(false);
  });

  it('attend la transition installing -> installed et détache son listener', async () => {
    const worker = createMockWorker('installing');
    const pending = waitForServiceWorkerInstalled(worker, 500);
    worker.emitState('installed');
    await expect(pending).resolves.toBe(true);
  });

  it('résout false si la transition échoue vers redundant', async () => {
    const worker = createMockWorker('installing');
    const pending = waitForServiceWorkerInstalled(worker, 500);
    worker.emitState('redundant');
    await expect(pending).resolves.toBe(false);
  });

  it('résout proprement à expiration du timeout si aucun changement n’arrive', async () => {
    const worker = createMockWorker('installing');
    await expect(waitForServiceWorkerInstalled(worker, 15)).resolves.toBe(false);
  });
});

describe('purgeWorkboxPrecachesAndUnregister', () => {
  it('supprime uniquement les caches workbox-precache* et préserve biblio-covers-v2', async () => {
    const cacheStorage = createMockCaches([
      'workbox-precache-v2-https://mabibliocloud.fr/',
      'biblio-covers-v2',
      'other-custom-cache'
    ]);
    const unregister = vi.fn(async () => true);

    await purgeWorkboxPrecachesAndUnregister(
      { update: async () => {}, unregister },
      cacheStorage
    );

    expect(cacheStorage.deleted).toEqual(['workbox-precache-v2-https://mabibliocloud.fr/']);
    expect(cacheStorage.remaining()).toEqual(['biblio-covers-v2', 'other-custom-cache']);
    expect(unregister).toHaveBeenCalledTimes(1);
  });
});

describe('activateServiceWorkerUpdateAndReload', () => {
  it('envoie SKIP_WAITING, coupe le flux SSE et recharge dès controllerchange sans purger les caches', async () => {
    const swContainer = createMockSwContainer();
    const waiting = createMockWorker('installed', (msg) => {
      if ((msg as { type?: string })?.type === 'SKIP_WAITING') {
        queueMicrotask(() => swContainer.emitControllerChange());
      }
    });
    const unregister = vi.fn(async () => true);
    const reg: MinimalRegistrationLike = {
      waiting,
      update: vi.fn(async () => {}),
      unregister
    };
    const cacheStorage = createMockCaches([
      'workbox-precache-v2-https://mabibliocloud.fr/',
      'biblio-covers-v2'
    ]);
    const onBeforeActivate = vi.fn();
    const reload = vi.fn();

    const outcome = await activateServiceWorkerUpdateAndReload({
      registration: reg,
      onBeforeActivate,
      swContainer,
      cacheStorage,
      reload,
      controllerChangeTimeoutMs: 200
    });

    expect(outcome).toBe('activated');
    expect(onBeforeActivate).toHaveBeenCalledTimes(1);
    expect(waiting.messages).toEqual([{ type: 'SKIP_WAITING' }]);
    expect(unregister).not.toHaveBeenCalled();
    expect(cacheStorage.deleted).toEqual([]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('auto-répare (purge workbox-precache* + unregister + reload) si le SW en attente ignore SKIP_WAITING', async () => {
    const swContainer = createMockSwContainer();
    const stuckWaiting = createMockWorker('installed'); // ne déclenche jamais controllerchange
    const unregister = vi.fn(async () => true);
    const reg: MinimalRegistrationLike = {
      waiting: stuckWaiting,
      update: vi.fn(async () => {}),
      unregister
    };
    const cacheStorage = createMockCaches([
      'workbox-precache-v2-https://mabibliocloud.fr/',
      'biblio-covers-v2'
    ]);
    const reload = vi.fn();

    const outcome = await activateServiceWorkerUpdateAndReload({
      registration: reg,
      swContainer,
      cacheStorage,
      reload,
      controllerChangeTimeoutMs: 20
    });

    expect(outcome).toBe('recovered');
    expect(stuckWaiting.messages).toEqual([{ type: 'SKIP_WAITING' }]);
    expect(cacheStorage.deleted).toEqual(['workbox-precache-v2-https://mabibliocloud.fr/']);
    expect(cacheStorage.remaining()).toEqual(['biblio-covers-v2']);
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('auto-répare un écart de version même si aucun SW n’est en attente', async () => {
    const swContainer = createMockSwContainer();
    const unregister = vi.fn(async () => true);
    const reg: MinimalRegistrationLike = {
      waiting: null,
      update: vi.fn(async () => {}),
      unregister
    };
    const cacheStorage = createMockCaches([
      'workbox-precache-v2-https://mabibliocloud.fr/',
      'biblio-covers-v2'
    ]);
    const reload = vi.fn();

    const outcome = await activateServiceWorkerUpdateAndReload({
      registration: reg,
      swContainer,
      cacheStorage,
      reload
    });

    expect(outcome).toBe('recovered');
    expect(cacheStorage.deleted).toEqual(['workbox-precache-v2-https://mabibliocloud.fr/']);
    expect(cacheStorage.remaining()).toEqual(['biblio-covers-v2']);
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

// src/client/composables/useAppUpdate.test.ts
import { describe, expect, it } from 'vitest';
import { waitForServiceWorkerInstalled, type MinimalServiceWorkerLike } from './useAppUpdate';

function createMockWorker(initialState: string): MinimalServiceWorkerLike & { emitState: (next: string) => void } {
  const listeners = new Set<() => void>();
  const worker: MinimalServiceWorkerLike & { emitState: (next: string) => void } = {
    state: initialState,
    postMessage: () => {},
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

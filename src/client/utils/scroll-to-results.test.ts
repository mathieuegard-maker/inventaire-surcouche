// src/client/utils/scroll-to-results.test.ts
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createResultsScrollController, type ScrollableElementLike } from './scroll-to-results';

describe('createResultsScrollController', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  function mockReducedMotion(matches: boolean): void {
    (globalThis as { window?: unknown }).window = {
      matchMedia: vi.fn().mockReturnValue({ matches })
    };
  }

  it('utilise behavior smooth par défaut et déplace le focus avec preventScroll: true après résolution', async () => {
    mockReducedMotion(false);
    const controller = createResultsScrollController();
    const scrollIntoView = vi.fn().mockResolvedValue(undefined);
    const focus = vi.fn();
    const container: ScrollableElementLike = { scrollIntoView };

    const ok = await controller.scrollToResults(container, { focus });

    expect(ok).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('respecte prefers-reduced-motion en passant behavior auto', async () => {
    mockReducedMotion(true);
    const controller = createResultsScrollController();
    const scrollIntoView = vi.fn().mockReturnValue(undefined);
    const focus = vi.fn();

    const ok = await controller.scrollToResults({ scrollIntoView }, { focus });

    expect(ok).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'auto', block: 'start' });
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('supprime le focus d’un défilement dépassé si une recherche plus récente démarre', async () => {
    mockReducedMotion(false);
    const controller = createResultsScrollController();

    let resolveFirst!: () => void;
    const firstPromise = new Promise<void>((res) => {
      resolveFirst = res;
    });

    const firstFocus = vi.fn();
    const secondFocus = vi.fn();

    const firstRun = controller.scrollToResults(
      { scrollIntoView: () => firstPromise },
      { focus: firstFocus }
    );
    const secondRun = controller.scrollToResults(
      { scrollIntoView: () => Promise.resolve() },
      { focus: secondFocus }
    );

    resolveFirst();
    const [firstOk, secondOk] = await Promise.all([firstRun, secondRun]);

    expect(firstOk).toBe(false);
    expect(secondOk).toBe(true);
    expect(firstFocus).not.toHaveBeenCalled();
    expect(secondFocus).toHaveBeenCalledTimes(1);
    expect(secondFocus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it('retourne false sans erreur si la cible est absente', async () => {
    const controller = createResultsScrollController();
    await expect(controller.scrollToResults(null)).resolves.toBe(false);
  });
});

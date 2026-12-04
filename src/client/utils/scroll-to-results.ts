// src/client/utils/scroll-to-results.ts
// Utilitaire DRY de défilement automatique vers les résultats d'une recherche textuelle :
// - Respecte `prefers-reduced-motion` (`auto` vs `smooth`)
// - Attend directement la promesse renvoyée par `scrollIntoView()` (dégradation gracieuse si `undefined`)
// - Garde anti-course par jeton incrémental en cas de recherches rapides successives
// - Déplace le focus clavier avec `{ preventScroll: true }` pour continuer la navigation sans second saut

export interface ScrollableElementLike {
  scrollIntoView: (options?: ScrollIntoViewOptions) => unknown;
  focus?: (options?: FocusOptions) => void;
}

export interface FocusableElementLike {
  focus?: (options?: FocusOptions) => void;
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function blurActiveTextInput(): void {
  if (typeof document === 'undefined') return;
  const el = document.activeElement;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    el.blur();
  }
}

export function createResultsScrollController() {
  let latestScrollId = 0;

  async function scrollToResults(
    containerEl: ScrollableElementLike | null | undefined,
    focusEl?: FocusableElementLike | null
  ): Promise<boolean> {
    if (!containerEl) return false;

    const scrollId = ++latestScrollId;
    const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth';

    await containerEl.scrollIntoView({ behavior, block: 'start' });

    if (scrollId !== latestScrollId) return false;

    const targetFocus = focusEl ?? containerEl;
    if (typeof targetFocus.focus === 'function') {
      targetFocus.focus({ preventScroll: true });
    }
    return true;
  }

  function cancelPending(): void {
    latestScrollId++;
  }

  return {
    scrollToResults,
    cancelPending
  };
}

// src/client/utils/env.util.ts
// Détection synchrone de l'environnement DEV (meta injectée par le serveur ou sous-domaine dev.*).

export function isDevEnvironment(): boolean {
  if (typeof document !== 'undefined') {
    const meta = document.querySelector('meta[name="biblio-env"]');
    if (meta?.getAttribute('content') === 'dev') return true;
  }
  if (typeof window !== 'undefined') {
    if (window.location.hostname.toLowerCase().startsWith('dev.')) return true;
  }
  return false;
}

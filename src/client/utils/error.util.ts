// src/client/utils/error.util.ts
// Extraction uniforme des messages d'erreur API destinés aux bandeaux/toasts utilisateur.

import { ApiClientError } from '../api/client';
import { t } from '../../shared/locales';

export function getErrorMessage(err: unknown, fallback?: string): string {
  if (err instanceof ApiClientError && err.message) {
    return err.message;
  }
  if (err && typeof console !== 'undefined' && typeof console.error === 'function') {
    console.error('[biblio] Erreur inattendue côté client :', err);
  }
  return fallback ?? t('app.retry');
}

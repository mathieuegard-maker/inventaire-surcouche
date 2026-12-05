// src/client/utils/error.util.ts
// Extraction uniforme des messages d'erreur API destinés aux bandeaux/toasts utilisateur.

import { ApiClientError } from '../api/client';
import { t } from '../../shared/locales';

export function getErrorMessage(err: unknown, fallback?: string): string {
  if (err instanceof ApiClientError && err.message) {
    return err.message;
  }
  return fallback ?? t('app.retry');
}

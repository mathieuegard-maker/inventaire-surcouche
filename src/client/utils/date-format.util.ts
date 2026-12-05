// src/client/utils/date-format.util.ts
// Formatage centralisé des dates et horodatages en français (`fr-FR`).

const DEFAULT_LOCALE = 'fr-FR';

export function formatDateFr(iso?: string | null): string {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleDateString(DEFAULT_LOCALE);
  } catch {
    return iso;
  }
}

export function formatDateTimeFr(iso?: string | null): string {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(DEFAULT_LOCALE);
  } catch {
    return iso;
  }
}

export function formatShortDateTimeFr(
  iso?: string | null,
  options: Intl.DateTimeFormatOptions = {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit'
  }
): string {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(DEFAULT_LOCALE, options);
  } catch {
    return iso;
  }
}

// src/shared/utils/sanitize.util.ts
// Utilitaires purs d'échappement HTML et CSV (anti-injection de formules tableur) — zéro dépendance Node/Vue.

const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

export function escapeHtml(raw: string | null | undefined): string {
  const str = raw ?? '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Échappe une cellule CSV (séparateur `;`) et neutralise les préfixes de formules tableur
 * (=, +, -, @, TAB, CR) selon les recommandations OWASP CSV Injection.
 */
export function escapeCsvCell(value: unknown): string {
  let str = value === null || value === undefined ? '' : String(value);
  if (CSV_FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`;
  }
  if (/[;"\r\n,]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

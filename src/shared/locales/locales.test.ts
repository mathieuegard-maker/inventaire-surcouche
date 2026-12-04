// src/shared/locales/locales.test.ts
import { describe, expect, it } from 'vitest';
import { fr } from './fr';
import { t } from './index';

function collectLeaves(obj: Record<string, unknown>, prefix = '', out: Array<[string, string]> = []) {
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      out.push([path, value]);
    } else if (value && typeof value === 'object') {
      collectLeaves(value as Record<string, unknown>, path, out);
    }
  }
  return out;
}

describe('i18n centralisé', () => {
  it('résout les clés typées et interpole les paramètres dynamiques', () => {
    expect(t('app.title')).toBe('Ma Bibliothèque Cloud');
    expect(t('scan.photoBannerRunning', { done: 4, total: 12 })).toBe('Photo IA — En cours : 4/12');
    expect(t('social.giftLoginRequired')).toContain('inscrit et connecté');
  });

  it('ne contient aucune chaîne traduite vide dans fr.ts', () => {
    const leaves = collectLeaves(fr as unknown as Record<string, unknown>);
    const emptyKeys = leaves.filter(([, value]) => value.trim().length === 0).map(([key]) => key);
    expect(emptyKeys).toEqual([]);
  });
});

// src/shared/bibliographic/import-report.util.test.ts
import { describe, expect, it } from 'vitest';
import { buildImportReportCsv, classifyImportReportItem } from './import-report.util';
import type { CollectionImportComparisonItem } from '../types/domain.types';

function makeItem(overrides: Partial<CollectionImportComparisonItem> = {}): CollectionImportComparisonItem {
  return {
    rowNumber: 2,
    input: {
      isbn: null,
      title: 'La Marque du diable',
      series: 'Le Scorpion',
      volumeNumber: '1',
      author: 'Enrico Marini',
      publisher: 'Dargaud',
      isIntegral: null,
      includedVolumes: [],
      testCategory: null,
      notes: null,
      inputProfile: 'series_vol_title'
    },
    status: 'matched',
    resolutionChannel: 'search_to_isbn',
    unmatchedReason: null,
    durationMs: 250,
    resolvedBookId: 'bk_1',
    resolvedIsbn13: '9782871293019',
    snapshot: {
      title: 'La Marque du diable',
      seriesId: 'ser_1',
      seriesName: 'Le Scorpion',
      volumeNumber: 1,
      isIntegral: false,
      includedVolumes: [],
      authors: ['Stephen Desberg', 'Enrico Marini'],
      publisher: 'Dargaud',
      mainCategory: 'BD',
      coverUrl: null
    },
    ...overrides
  };
}

describe('import-report.util (Succès certains / Doutes / Échecs & export CSV)', () => {
  it('classe en Succès certain même sans ISBN ni couverture quand les métadonnées concordent', () => {
    const item = makeItem();
    const classified = classifyImportReportItem(item, item.snapshot);
    expect(classified.bucket).toBe('certain');
    expect(classified.doubtReasons).toEqual([]);
    expect(classified.missingCover).toBe(true);
  });

  it('classe en Doute dès qu’un tome, auteur, série ou titre diverge et passe en Certain une fois vérifié', () => {
    const base = makeItem();
    const wrongVolItem = makeItem({
      rowNumber: 5,
      input: { ...base.input, volumeNumber: '9', author: 'Auteur Complètement Différent' }
    });
    const doubt = classifyImportReportItem(wrongVolItem, wrongVolItem.snapshot);
    expect(doubt.bucket).toBe('doubt');
    expect(doubt.doubtReasons).toEqual(expect.arrayContaining(['volume_mismatch', 'author_mismatch']));

    const verified = classifyImportReportItem(wrongVolItem, wrongVolItem.snapshot, { verified: true });
    expect(verified.bucket).toBe('certain');
    expect(verified.verified).toBe(true);
    expect(verified.doubtReasons).toEqual([]);
  });

  it('classe les non trouvés en Échec et génère un CSV BOM UTF-8 filtré sur doutes & échecs', () => {
    const ok = classifyImportReportItem(makeItem({ rowNumber: 2 }), makeItem().snapshot);
    const doubtRaw = makeItem({ rowNumber: 3, input: { ...makeItem().input, volumeNumber: '4' } });
    const doubt = classifyImportReportItem(doubtRaw, doubtRaw.snapshot);
    const failedRaw = makeItem({
      rowNumber: 4,
      status: 'unmatched',
      resolutionChannel: 'unmatched',
      unmatchedReason: 'isbn_not_found',
      resolvedBookId: null,
      resolvedIsbn13: null,
      snapshot: null
    });
    const failed = classifyImportReportItem(failedRaw, null);
    expect(failed.bucket).toBe('failed');

    const issuesCsv = buildImportReportCsv([ok, doubt, failed], 'issues');
    expect(issuesCsv.startsWith('\uFEFF')).toBe(true);
    expect(issuesCsv).not.toContain('\n2;');
    expect(issuesCsv).toContain('3;Doute à vérifier;Tome différent');
    expect(issuesCsv).toContain('4;Échec;ISBN introuvable');

    const allCsv = buildImportReportCsv([ok, doubt, failed], 'all');
    expect(allCsv).toContain('2;Succès certain;');
  });

  it('supprime les faux doutes series_mismatch quand titre et tome concordent et qu’un nom de série est contenu dans l’autre', () => {
    const base = makeItem();
    const adeleItem = makeItem({
      rowNumber: 4,
      input: {
        ...base.input,
        series: 'Adèle Blanc-sec',
        volumeNumber: '1',
        title: 'Adèle et la bête',
        author: 'Tardi'
      },
      snapshot: {
        ...base.snapshot!,
        seriesName: "Les Aventures Extraordinaires d'Adèle Blanc-Sec",
        volumeNumber: 1,
        title: 'Adèle et la Bête',
        authors: ['Jacques Tardi']
      }
    });
    const res = classifyImportReportItem(adeleItem, adeleItem.snapshot);
    expect(res.bucket).toBe('certain');
    expect(res.doubtReasons).toEqual([]);

    // En revanche, si le numéro de tome est inversé (ex. T.5 vs T.6), le doute volume_mismatch reste bien levé !
    const invertedVol = makeItem({
      rowNumber: 18,
      input: {
        ...base.input,
        series: 'Aigles décapitées (les)',
        volumeNumber: '5',
        title: 'Alix',
        author: 'Kraehn, Pierret'
      },
      snapshot: {
        ...base.snapshot!,
        seriesName: 'Les Aigles décapitées',
        volumeNumber: 6,
        title: 'Alix',
        authors: ['Jean-Charles Kraehn', 'Michel Pierret']
      }
    });
    const resInv = classifyImportReportItem(invertedVol, invertedVol.snapshot);
    expect(resInv.bucket).toBe('doubt');
    expect(resInv.doubtReasons).toContain('volume_mismatch');
  });

  it('classe systématiquement tout ouvrage retrouvé par IA dans Doutes à vérifier (badge ai_rescued) jusqu’à validation utilisateur', () => {
    const aiItem = makeItem({ resolutionChannel: 'ai_web_search' });
    const doubt = classifyImportReportItem(aiItem, aiItem.snapshot);
    expect(doubt.bucket).toBe('doubt');
    expect(doubt.doubtReasons).toEqual(['ai_rescued']);

    const csv = buildImportReportCsv([doubt], 'issues');
    expect(csv).toContain('Retrouvé par IA');

    const validated = classifyImportReportItem(aiItem, aiItem.snapshot, { verified: true });
    expect(validated.bucket).toBe('certain');
    expect(validated.doubtReasons).toEqual([]);
  });
});

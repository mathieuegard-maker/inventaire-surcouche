// src/shared/bibliographic/import-report.util.ts
// Classification pure (Succès certains / Doutes / Échecs) et export CSV d'un rapport d'import CSV/Excel/JSON.
// Source de vérité unique partagée (DRY) entre le rapport utilisateur et le benchmark Admin.

import {
  isCompatibleSeriesName,
  isGenericVolumeTitle,
  matchesAuthorName,
  normalizeSeriesNumber,
  normalizeTextKey,
  tokenOverlapRatio
} from './text-normalize.util';
import type {
  BenchmarkWarningCode,
  CollectionImportComparisonItem,
  CollectionImportComparisonSnapshot,
  ImportDoubtReason,
  ImportReportBucket,
  ImportReportItemView
} from '../types/domain.types';

const DOUBT_REASON_LABELS_FR: Record<ImportDoubtReason, string> = {
  volume_mismatch: 'Tome différent',
  series_mismatch: 'Série différente',
  title_mismatch: 'Titre différent',
  author_mismatch: 'Auteur différent',
  integral_mismatch: 'Intégrale non détectée'
};

/**
 * Calcule les écarts objectifs entre une ligne du fichier d'import et l'ouvrage résolu.
 * Réutilisé par le benchmark Admin (`includeMissingCover: true`) et le rapport utilisateur (`includeMissingCover: false`).
 */
export function computeImportComparisonWarnings(
  item: CollectionImportComparisonItem,
  effective: CollectionImportComparisonSnapshot | null,
  options?: { includeMissingCover?: boolean }
): BenchmarkWarningCode[] {
  if (item.status === 'unmatched' || !effective) return [];

  const warnings: BenchmarkWarningCode[] = [];
  const { input } = item;

  if (options?.includeMissingCover && !effective.coverUrl) {
    warnings.push('missing_cover');
  }

  if (input.volumeNumber) {
    const normalizedExpected = normalizeSeriesNumber(input.volumeNumber);
    const parsedExpected = /^\d+$/.test(normalizedExpected) ? parseInt(normalizedExpected, 10) : null;
    if (parsedExpected !== null) {
      const coveredByIntegral =
        effective.isIntegral && effective.includedVolumes.includes(String(parsedExpected));
      if (!coveredByIntegral && (effective.volumeNumber === null || effective.volumeNumber !== parsedExpected)) {
        warnings.push('volume_mismatch');
      }
    }
  }

  if (input.series) {
    if (!effective.seriesName || !isCompatibleSeriesName(effective.seriesName, input.series)) {
      warnings.push('series_mismatch');
    }
  }

  if (input.title) {
    const refSeries = input.series || effective.seriesName || '';
    const inputIsGenericOrSeriesOnly =
      isGenericVolumeTitle(input.title, refSeries) ||
      (Boolean(effective.seriesName) && isCompatibleSeriesName(input.title, effective.seriesName!));

    if (!inputIsGenericOrSeriesOnly) {
      const fullOut = [effective.seriesName, effective.title].filter(Boolean).join(' ');
      const normIn = normalizeTextKey(input.title);
      const normOut = normalizeTextKey(effective.title);
      const directSubstr =
        normIn.length >= 4 &&
        normOut.length >= 4 &&
        (normOut.includes(normIn) || normIn.includes(normOut));
      const overlap = Math.max(
        tokenOverlapRatio(input.title, effective.title),
        tokenOverlapRatio(effective.title, input.title),
        tokenOverlapRatio(input.title, fullOut)
      );
      if (!directSubstr && overlap < 0.45) {
        warnings.push('title_mismatch');
      }
    }
  }

  if (input.author) {
    // Gère les cellules multi-auteurs ("Desberg, Marini" ou "Goscinny / Uderzo") sans faux positif
    const inputAuthorCandidates = input.author
      .split(/[;/|&]|,\s+(?=[A-ZÀ-Ÿ])/)
      .map((part) => part.trim())
      .filter((part) => part.length >= 2);
    const pool = inputAuthorCandidates.length > 0 ? inputAuthorCandidates : [input.author];
    const hasMatch = pool.some((candidate) =>
      effective.authors.some((a) => matchesAuthorName(a, candidate))
    );
    if (!hasMatch) {
      warnings.push('author_mismatch');
    }
  }

  if (input.isIntegral !== null && input.isIntegral !== effective.isIntegral) {
    warnings.push('integral_mismatch');
  }

  return warnings;
}

/**
 * Classe une ligne d'import dans l'une des 3 catégories utilisateur :
 * - `certain` : succès certain (ou ligne validée / remplacée manuellement par l'utilisateur)
 * - `doubt` : ouvrage importé avec au moins un écart d'identification à vérifier
 * - `failed` : ligne non importée (ISBN introuvable ou absent des catalogues)
 * Note : l'absence de couverture est signalée via `missingCover` sans basculer en doute.
 */
export function classifyImportReportItem(
  item: CollectionImportComparisonItem,
  effective: CollectionImportComparisonSnapshot | null,
  options?: { verified?: boolean }
): ImportReportItemView {
  const verified = Boolean(options?.verified);
  const missingCover = item.status === 'matched' && Boolean(effective) && !effective!.coverUrl;

  if (item.status === 'unmatched' || !effective) {
    return {
      rowNumber: item.rowNumber,
      bucket: 'failed',
      doubtReasons: [],
      missingCover: false,
      verified: false,
      resolutionChannel: item.resolutionChannel,
      unmatchedReason: item.unmatchedReason,
      input: item.input,
      resolvedBookId: item.resolvedBookId,
      resolvedIsbn13: item.resolvedIsbn13,
      matched: null
    };
  }

  const rawWarnings = computeImportComparisonWarnings(item, effective, { includeMissingCover: false });
  const doubtReasons = rawWarnings.filter((w): w is ImportDoubtReason => w !== 'missing_cover');

  const bucket: ImportReportBucket = verified || doubtReasons.length === 0 ? 'certain' : 'doubt';

  return {
    rowNumber: item.rowNumber,
    bucket,
    doubtReasons: verified ? [] : doubtReasons,
    missingCover,
    verified,
    resolutionChannel: item.resolutionChannel,
    unmatchedReason: null,
    input: item.input,
    resolvedBookId: item.resolvedBookId,
    resolvedIsbn13: item.resolvedIsbn13,
    matched: effective
  };
}

function escapeCsvCell(value: string | number | null | undefined): string {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[;"\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Génère un fichier CSV (UTF-8 BOM, séparateur `;` compatible Excel FR) pour les doutes & échecs (ou tout le rapport).
 */
export function buildImportReportCsv(items: ImportReportItemView[], scope: 'issues' | 'all' = 'issues'): string {
  const filtered = scope === 'issues' ? items.filter((it) => it.bucket !== 'certain') : items;
  const header = [
    'Ligne',
    'Statut',
    'Motifs',
    'ISBN fichier',
    'Titre fichier',
    'Série fichier',
    'Tome fichier',
    'Auteur fichier',
    'Éditeur fichier',
    'ISBN importé',
    'Titre importé',
    'Série importée',
    'Tome importé',
    'Auteurs importés',
    'Catégorie'
  ].join(';');

  const lines = filtered.map((it) => {
    const statusLabel =
      it.bucket === 'certain'
        ? it.verified
          ? 'Succès (vérifié)'
          : 'Succès certain'
        : it.bucket === 'doubt'
          ? 'Doute à vérifier'
          : 'Échec';

    const reasons =
      it.bucket === 'failed'
        ? it.unmatchedReason === 'catalog_not_found'
          ? 'Absent des catalogues externes'
          : 'ISBN introuvable'
        : it.doubtReasons.map((r) => DOUBT_REASON_LABELS_FR[r] ?? r).join(' | ');

    return [
      it.rowNumber,
      statusLabel,
      reasons,
      it.input.isbn ?? '',
      it.input.title ?? '',
      it.input.series ?? '',
      it.input.volumeNumber ?? '',
      it.input.author ?? '',
      it.input.publisher ?? '',
      it.resolvedIsbn13 ?? '',
      it.matched?.title ?? '',
      it.matched?.seriesName ?? '',
      it.matched?.volumeNumber ?? '',
      it.matched ? it.matched.authors.join(', ') : '',
      it.matched?.mainCategory ?? ''
    ]
      .map(escapeCsvCell)
      .join(';');
  });

  return `\uFEFF${[header, ...lines].join('\r\n')}\r\n`;
}

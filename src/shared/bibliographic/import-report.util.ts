// src/shared/bibliographic/import-report.util.ts
// Classification pure (Succès certains / Doutes / Échecs) et export CSV d'un rapport d'import CSV/Excel/JSON.
// Source de vérité unique partagée (DRY) entre le rapport utilisateur et le benchmark Admin.

import { escapeCsvCell } from '../utils/sanitize.util';
import {
  cleanSeriesName,
  extractFranchiseBaseName,
  isCompatibleSeriesName,
  isGenericVolumeTitle,
  matchesAuthorName,
  normalizeSeriesNumber,
  normalizeTextKey,
  stripLeadingArticles,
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
  ai_rescued: 'Retrouvé par IA',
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

  let hasVolumeMismatch = false;
  if (input.volumeNumber) {
    const normalizedExpected = normalizeSeriesNumber(input.volumeNumber);
    const parsedExpected = /^\d+$/.test(normalizedExpected) ? parseInt(normalizedExpected, 10) : null;
    if (parsedExpected !== null) {
      const coveredByIntegral =
        effective.isIntegral && effective.includedVolumes.includes(String(parsedExpected));
      if (!coveredByIntegral && (effective.volumeNumber === null || effective.volumeNumber !== parsedExpected)) {
        hasVolumeMismatch = true;
        warnings.push('volume_mismatch');
      }
    }
  }

  let hasTitleMismatch = false;
  let titleMatchedDistinctively = false;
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
        hasTitleMismatch = true;
        warnings.push('title_mismatch');
      } else {
        titleMatchedDistinctively = true;
      }
    }
  }

  if (input.series) {
    let seriesOk = Boolean(effective.seriesName && isCompatibleSeriesName(effective.seriesName, input.series));
    // Évite les faux doutes purement cosmétiques quand le tome ET le titre concordent et qu'un nom de série est contenu dans l'autre
    // (ex. "Adèle Blanc-sec" ⊂ "Les Aventures Extraordinaires d'Adèle Blanc-Sec", "Boule et bill" ⊂ "Gags de Boule et Bill")
    if (!seriesOk && effective.seriesName && !hasVolumeMismatch && !hasTitleMismatch && titleMatchedDistinctively) {
      const baseIn = normalizeTextKey(stripLeadingArticles(cleanSeriesName(input.series)).replace(/\s*&\s*/g, ' et '));
      const baseOut = normalizeTextKey(
        stripLeadingArticles(extractFranchiseBaseName(effective.seriesName).baseName).replace(/\s*&\s*/g, ' et ')
      );
      if (baseIn.length >= 4 && baseOut.length >= 4 && (baseOut.includes(baseIn) || baseIn.includes(baseOut))) {
        seriesOk = true;
      }
    }
    if (!seriesOk) {
      warnings.push('series_mismatch');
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

  const inputMentionsIntegral =
    input.isIntegral === true ||
    /\b(?:integrale|omnibus|coffret|compilation)\b/i.test(normalizeTextKey(`${input.series ?? ''} ${input.title ?? ''}`));
  if (input.isIntegral !== null && input.isIntegral !== effective.isIntegral) {
    warnings.push('integral_mismatch');
  } else if (input.isIntegral === null && effective.isIntegral && !inputMentionsIntegral) {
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
  const doubtReasons: ImportDoubtReason[] = rawWarnings.filter(
    (w): w is Exclude<BenchmarkWarningCode, 'missing_cover'> => w !== 'missing_cover'
  );

  // Tout ouvrage retrouvé via le rattrapage IA passe systématiquement en « Doutes à vérifier »
  // jusqu'à validation explicite par l'utilisateur (Valider les infos en ligne / Comparer & modifier).
  const isAiRescued =
    item.resolutionChannel === 'ai_catalog_rewrite' || item.resolutionChannel === 'ai_web_search';
  if (isAiRescued && !doubtReasons.includes('ai_rescued')) {
    doubtReasons.unshift('ai_rescued');
  }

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

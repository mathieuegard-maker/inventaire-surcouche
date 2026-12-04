// src/shared/bibliographic/collective-consensus.util.ts
// Moteur pur d'arbitrage collectif (Couche 1.5) & périmètre de propagation Admin perso (Couche 2).
// Zéro import Vue, Node.js, SQL ou réseau.

import type { LibraryBookOverrides } from '../types/domain.types';

/** Nombre minimal de foyers actifs sur la plateforme pour réveiller l'intelligence collective. */
export const COLLECTIVE_MIN_ACTIVE_LIBRARIES = 10;

/** Nombre minimal de livres (possédés ou wishlist) pour qu'un foyer soit compté comme « actif ». */
export const COLLECTIVE_ACTIVE_LIBRARY_MIN_BOOKS = 10;

/** Nombre minimal de foyers d'accord sur une même fiche pour émettre une proposition. */
export const COLLECTIVE_MIN_VOTES_FOR = 3;

/** Seuil en dessous duquel l'application automatique exige zéro opposition explicite. */
export const COLLECTIVE_SMALL_SAMPLE_CUTOFF = 10;

/** Quantile normal bilatéral à 95 % de confiance pour la borne inférieure de Wilson. */
export const COLLECTIVE_WILSON_Z_95 = 1.96;

/** Plancher de borne de Wilson (95 %) pour l'application automatique sur grand échantillon. */
export const COLLECTIVE_WILSON_AUTO_THRESHOLD = 0.7;

/** Plancher de ratio brut pour l'application automatique (évite l'auto sur un vrai débat ex. 87 %). */
export const COLLECTIVE_RATIO_AUTO_FLOOR = 0.9;

/** Plancher de borne de Wilson (95 %) pour remonter une proposition en digeste Admin sur grand échantillon. */
export const COLLECTIVE_WILSON_ADMIN_THRESHOLD = 0.45;

/** Multiplicateur de votes requis pour rouvrir une proposition précédemment rejetée par l'Admin. */
export const COLLECTIVE_REJECTION_REOPEN_MULTIPLIER = 3;

export type CollectiveFieldKey =
  | 'integral'
  | 'volumeNumber'
  | 'isHorsSerie'
  | 'mainCategory'
  | 'title'
  | 'authors'
  | 'publisher'
  | 'publishYear'
  | 'pageCount'
  | 'seriesAssignment'
  | 'hideFromSeries'
  | 'merge_books'
  | 'merge_series';

export const COLLECTIVE_AUTO_ELIGIBLE_FIELDS: ReadonlySet<CollectiveFieldKey> = new Set<CollectiveFieldKey>([
  'integral',
  'volumeNumber',
  'isHorsSerie',
  'mainCategory'
]);

export const COLLECTIVE_ADMIN_ONLY_FIELDS: ReadonlySet<CollectiveFieldKey> = new Set<CollectiveFieldKey>([
  'title',
  'authors',
  'publisher',
  'publishYear',
  'pageCount',
  'seriesAssignment',
  'hideFromSeries',
  'merge_books',
  'merge_series'
]);

/**
 * Champs bibliographiques factuels autorisés à remonter en Couche 2 (Catalogue Central)
 * lorsqu'un administrateur modifie une fiche depuis sa bibliothèque personnelle avec l'option cochée.
 * EXCLUT STRICTEMENT : `coverKey` (édition physique locale), `genres` (sous-genres personnels),
 * `hiddenSeriesIds` (goût personnel ex. hors-séries), possessions/suppressions et fusions.
 */
export const ADMIN_PERSONAL_FACTUAL_FIELDS = [
  'title',
  'authors',
  'scriptwriters',
  'illustrators',
  'colorists',
  'seriesId',
  'oneShotForced',
  'volumeNumber',
  'volumeLabel',
  'sortOrder',
  'isHorsSerie',
  'isIntegral',
  'includedVolumes',
  'publisher',
  'publishYear',
  'pageCount',
  'mainCategory'
] as const;

export type AdminPersonalFactualField = (typeof ADMIN_PERSONAL_FACTUAL_FIELDS)[number];

const ADMIN_PERSONAL_FACTUAL_FIELD_SET: ReadonlySet<string> = new Set<string>(ADMIN_PERSONAL_FACTUAL_FIELDS);

export function isAdminPersonalFactualField(field: string): field is AdminPersonalFactualField {
  return ADMIN_PERSONAL_FACTUAL_FIELD_SET.has(field);
}

/**
 * Filtre un objet `LibraryBookOverrides` pour ne conserver que les champs bibliographiques factuels
 * éligibles à la Couche 2 (exclut strictement couverture, sous-genres et `hiddenSeriesIds`).
 */
export function extractFactualAdminOverrides(overrides: LibraryBookOverrides): Partial<LibraryBookOverrides> {
  const out: Partial<LibraryBookOverrides> = {};
  if (overrides.title !== undefined) out.title = overrides.title;
  if (overrides.authors !== undefined) out.authors = overrides.authors;
  if (overrides.scriptwriters !== undefined) out.scriptwriters = overrides.scriptwriters;
  if (overrides.illustrators !== undefined) out.illustrators = overrides.illustrators;
  if (overrides.colorists !== undefined) out.colorists = overrides.colorists;
  if (overrides.oneShotForced !== undefined) out.oneShotForced = overrides.oneShotForced;
  if (overrides.seriesId !== undefined) out.seriesId = overrides.seriesId;
  if (overrides.volumeNumber !== undefined) out.volumeNumber = overrides.volumeNumber;
  if (overrides.volumeLabel !== undefined) out.volumeLabel = overrides.volumeLabel;
  if (overrides.sortOrder !== undefined) out.sortOrder = overrides.sortOrder;
  if (overrides.isHorsSerie !== undefined) out.isHorsSerie = overrides.isHorsSerie;
  if (overrides.isIntegral !== undefined) out.isIntegral = overrides.isIntegral;
  if (overrides.includedVolumes !== undefined) out.includedVolumes = overrides.includedVolumes;
  if (overrides.publisher !== undefined) out.publisher = overrides.publisher;
  if (overrides.publishYear !== undefined) out.publishYear = overrides.publishYear;
  if (overrides.pageCount !== undefined) out.pageCount = overrides.pageCount;
  if (overrides.mainCategory !== undefined) out.mainCategory = overrides.mainCategory;
  return out;
}

/**
 * Retourne les clés de verrouillage (`locked_fields_json` / `collective_locked_fields_json`)
 * associées à une clé de champ collectif.
 */
export function getLockedFieldsForCollectiveKey(fieldKey: CollectiveFieldKey): string[] {
  switch (fieldKey) {
    case 'integral':
      return ['isIntegral', 'includedVolumes'];
    case 'volumeNumber':
      return ['volumeNumber', 'volumeLabel', 'sortOrder'];
    case 'isHorsSerie':
      return ['isHorsSerie'];
    case 'mainCategory':
      return ['mainCategory'];
    case 'title':
      return ['title'];
    case 'authors':
      return ['authors'];
    case 'publisher':
      return ['publisher'];
    case 'publishYear':
      return ['publishYear'];
    case 'pageCount':
      return ['pageCount'];
    case 'seriesAssignment':
      return ['seriesId'];
    case 'hideFromSeries':
      return ['seriesId'];
    case 'merge_books':
    case 'merge_series':
      return [];
  }
}

/**
 * Calcule la borne inférieure de l'intervalle de confiance de Wilson pour une proportion binomiale.
 * Retourne un réel dans `[0, 1]`.
 */
export function computeWilsonLowerBound(
  votesFor: number,
  totalVotes: number,
  z = COLLECTIVE_WILSON_Z_95
): number {
  if (totalVotes <= 0 || votesFor <= 0) return 0;
  const clampedFor = Math.min(votesFor, totalVotes);
  const phat = clampedFor / totalVotes;
  const z2 = z * z;
  const denom = 1 + z2 / totalVotes;
  const center = phat + z2 / (2 * totalVotes);
  const margin = z * Math.sqrt((phat * (1 - phat) + z2 / (4 * totalVotes)) / totalVotes);
  const raw = (center - margin) / denom;
  return Math.max(0, Math.min(1, Math.round(raw * 10000) / 10000));
}

export type CollectiveConsensusDecision = 'ignore' | 'admin_review' | 'auto_apply';

export interface CollectiveConsensusInput {
  fieldKey: CollectiveFieldKey;
  votesFor: number;
  votesAgainstExplicit: number;
  votesAgainstImplicit?: number;
  activeLibrariesCount: number;
  /** Pour la prévisualisation / simulation Admin : ignore le verrou global des 10 foyers actifs. */
  ignoreActivationGate?: boolean;
}

export interface CollectiveConsensusEvaluation {
  decision: CollectiveConsensusDecision;
  mode: 'auto' | 'admin_review';
  ratio: number;
  wilsonLowerBound: number;
  reason:
    | 'below_active_libraries_threshold'
    | 'below_min_votes'
    | 'owned_by_households'
    | 'small_sample_unanimous_auto'
    | 'small_sample_conflict_admin'
    | 'small_sample_insufficient'
    | 'wilson_auto'
    | 'wilson_admin_review'
    | 'admin_only_field'
    | 'below_consensus_threshold';
}

/**
 * Évalue si un consensus collectif doit être ignoré, envoyé au digeste hebdo Admin ou appliqué automatiquement en Couche 1.5.
 */
export function evaluateCollectiveConsensus(input: CollectiveConsensusInput): CollectiveConsensusEvaluation {
  const votesFor = Math.max(0, Math.floor(input.votesFor));
  const votesAgainstExplicit = Math.max(0, Math.floor(input.votesAgainstExplicit));
  const votesAgainstImplicit = Math.max(0, Math.floor(input.votesAgainstImplicit ?? 0));
  const totalExplicit = votesFor + votesAgainstExplicit;
  const ratio = totalExplicit > 0 ? Math.round((votesFor / totalExplicit) * 10000) / 10000 : 0;
  const wilsonLowerBound = computeWilsonLowerBound(votesFor, totalExplicit);
  const isAutoField = COLLECTIVE_AUTO_ELIGIBLE_FIELDS.has(input.fieldKey);
  const defaultMode: 'auto' | 'admin_review' = isAutoField ? 'auto' : 'admin_review';

  if (!input.ignoreActivationGate && input.activeLibrariesCount < COLLECTIVE_MIN_ACTIVE_LIBRARIES) {
    return {
      decision: 'ignore',
      mode: defaultMode,
      ratio,
      wilsonLowerBound,
      reason: 'below_active_libraries_threshold'
    };
  }

  if (votesFor < COLLECTIVE_MIN_VOTES_FOR) {
    return {
      decision: 'ignore',
      mode: defaultMode,
      ratio,
      wilsonLowerBound,
      reason: 'below_min_votes'
    };
  }

  // Cas spécifique `hideFromSeries` (détection de tomes fantômes BnF) :
  // Tout foyer qui possède/souhaite ce livre dans la série constitue un contre-signal implicite fort.
  if (input.fieldKey === 'hideFromSeries') {
    const totalWithImplicit = totalExplicit + votesAgainstImplicit;
    const effectiveRatio = totalWithImplicit > 0 ? votesFor / totalWithImplicit : 0;
    const effectiveWilson = computeWilsonLowerBound(votesFor, totalWithImplicit);
    if (votesAgainstImplicit > 0 && (votesFor < 5 || effectiveRatio < 0.85)) {
      return {
        decision: 'ignore',
        mode: 'admin_review',
        ratio: Math.round(effectiveRatio * 10000) / 10000,
        wilsonLowerBound: effectiveWilson,
        reason: 'owned_by_households'
      };
    }
    return {
      decision: 'admin_review',
      mode: 'admin_review',
      ratio: Math.round(effectiveRatio * 10000) / 10000,
      wilsonLowerBound: effectiveWilson,
      reason: 'admin_only_field'
    };
  }

  // Champs éligibles à l'application automatique (Couche 1.5)
  if (isAutoField) {
    if (totalExplicit < COLLECTIVE_SMALL_SAMPLE_CUTOFF) {
      if (votesAgainstExplicit === 0) {
        return {
          decision: 'auto_apply',
          mode: 'auto',
          ratio,
          wilsonLowerBound,
          reason: 'small_sample_unanimous_auto'
        };
      }
      if (ratio >= 0.6) {
        return {
          decision: 'admin_review',
          mode: 'admin_review',
          ratio,
          wilsonLowerBound,
          reason: 'small_sample_conflict_admin'
        };
      }
      return {
        decision: 'ignore',
        mode: 'admin_review',
        ratio,
        wilsonLowerBound,
        reason: 'small_sample_insufficient'
      };
    }

    // Grand échantillon (>= 10 votes explicites sur la fiche) : borne de Wilson + plancher 90 %
    if (wilsonLowerBound >= COLLECTIVE_WILSON_AUTO_THRESHOLD && ratio >= COLLECTIVE_RATIO_AUTO_FLOOR) {
      return {
        decision: 'auto_apply',
        mode: 'auto',
        ratio,
        wilsonLowerBound,
        reason: 'wilson_auto'
      };
    }
    if (wilsonLowerBound >= COLLECTIVE_WILSON_ADMIN_THRESHOLD && ratio >= 0.7) {
      return {
        decision: 'admin_review',
        mode: 'admin_review',
        ratio,
        wilsonLowerBound,
        reason: 'wilson_admin_review'
      };
    }
    return {
      decision: 'ignore',
      mode: 'admin_review',
      ratio,
      wilsonLowerBound,
      reason: 'below_consensus_threshold'
    };
  }

  // Champs complexes / structurels : toujours soumis à validation Admin (jamais auto)
  if (totalExplicit < COLLECTIVE_SMALL_SAMPLE_CUTOFF) {
    if (ratio >= 0.75) {
      return {
        decision: 'admin_review',
        mode: 'admin_review',
        ratio,
        wilsonLowerBound,
        reason: 'admin_only_field'
      };
    }
    return {
      decision: 'ignore',
      mode: 'admin_review',
      ratio,
      wilsonLowerBound,
      reason: 'small_sample_insufficient'
    };
  }

  if (wilsonLowerBound >= COLLECTIVE_WILSON_ADMIN_THRESHOLD && ratio >= 0.7) {
    return {
      decision: 'admin_review',
      mode: 'admin_review',
      ratio,
      wilsonLowerBound,
      reason: 'admin_only_field'
    };
  }

  return {
    decision: 'ignore',
    mode: 'admin_review',
    ratio,
    wilsonLowerBound,
    reason: 'below_consensus_threshold'
  };
}

/**
 * Détermine si une proposition précédemment rejetée par l'Admin peut être rouverte
 * (uniquement si le nombre de votes POUR a au moins triplé depuis le rejet).
 */
export function shouldReopenRejectedProposal(currentVotesFor: number, rejectedVotesFor: number | null): boolean {
  if (rejectedVotesFor === null || rejectedVotesFor <= 0) return true;
  return currentVotesFor >= rejectedVotesFor * COLLECTIVE_REJECTION_REOPEN_MULTIPLIER;
}

/**
 * Sérialisation déterministe d'une valeur canonique (clés triées) pour hachage stable et comparaison.
 */
export function stableSerializeCollectiveValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value.trim());
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerializeCollectiveValue(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerializeCollectiveValue(v)}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

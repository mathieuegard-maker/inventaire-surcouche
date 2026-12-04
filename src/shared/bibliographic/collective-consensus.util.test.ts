// src/shared/bibliographic/collective-consensus.util.test.ts
import { describe, expect, it } from 'vitest';
import {
  COLLECTIVE_MIN_ACTIVE_LIBRARIES,
  computeWilsonLowerBound,
  evaluateCollectiveConsensus,
  extractFactualAdminOverrides,
  shouldReopenRejectedProposal,
  stableSerializeCollectiveValue
} from './collective-consensus.util';

describe('collective-consensus.util — Wilson 95 %, paliers et filtres factuels', () => {
  it('calcule correctement la borne inférieure de Wilson (95 %)', () => {
    expect(computeWilsonLowerBound(0, 0)).toBe(0);
    expect(computeWilsonLowerBound(5, 5)).toBeCloseTo(0.5655, 2);
    expect(computeWilsonLowerBound(10, 11)).toBeCloseTo(0.6226, 2);
    expect(computeWilsonLowerBound(15, 16)).toBeCloseTo(0.7167, 2);
    expect(computeWilsonLowerBound(50, 53)).toBeCloseTo(0.8463, 2);
    expect(computeWilsonLowerBound(100, 105)).toBeCloseTo(0.8926, 2);
  });

  it('reste strictement en sommeil sous 10 foyers actifs', () => {
    const res = evaluateCollectiveConsensus({
      fieldKey: 'integral',
      votesFor: 9,
      votesAgainstExplicit: 0,
      activeLibrariesCount: COLLECTIVE_MIN_ACTIVE_LIBRARIES - 1
    });
    expect(res.decision).toBe('ignore');
    expect(res.reason).toBe('below_active_libraries_threshold');
  });

  it('exige zéro opposition sous 10 voix sur la fiche pour le passage auto, et bascule en Admin sur désaccord', () => {
    const unanimous = evaluateCollectiveConsensus({
      fieldKey: 'integral',
      votesFor: 4,
      votesAgainstExplicit: 0,
      activeLibrariesCount: 12
    });
    expect(unanimous.decision).toBe('auto_apply');

    const withOneAgainst = evaluateCollectiveConsensus({
      fieldKey: 'integral',
      votesFor: 4,
      votesAgainstExplicit: 1,
      activeLibrariesCount: 12
    });
    expect(withOneAgainst.decision).toBe('admin_review');

    const tooFewVotes = evaluateCollectiveConsensus({
      fieldKey: 'integral',
      votesFor: 2,
      votesAgainstExplicit: 0,
      activeLibrariesCount: 12
    });
    expect(tooFewVotes.decision).toBe('ignore');
  });

  it('tolère le bruit humain à grande échelle via Wilson + plancher 90 %, mais envoie un vrai débat (87 %) en Admin', () => {
    // 10/1 -> ratio 91 % mais Wilson 62 % < 70 % : encore en validation Admin
    expect(
      evaluateCollectiveConsensus({
        fieldKey: 'mainCategory',
        votesFor: 10,
        votesAgainstExplicit: 1,
        activeLibrariesCount: 20
      }).decision
    ).toBe('admin_review');

    // 15/1 -> ratio 93.8 %, Wilson 71.7 % >= 70 % : Auto
    expect(
      evaluateCollectiveConsensus({
        fieldKey: 'mainCategory',
        votesFor: 15,
        votesAgainstExplicit: 1,
        activeLibrariesCount: 30
      }).decision
    ).toBe('auto_apply');

    // 50/3 -> ratio 94.3 %, Wilson 84.6 % : Auto
    expect(
      evaluateCollectiveConsensus({
        fieldKey: 'volumeNumber',
        votesFor: 50,
        votesAgainstExplicit: 3,
        activeLibrariesCount: 80
      }).decision
    ).toBe('auto_apply');

    // 100/5 -> ratio 95.2 %, Wilson 89.3 % : Auto
    expect(
      evaluateCollectiveConsensus({
        fieldKey: 'isHorsSerie',
        votesFor: 100,
        votesAgainstExplicit: 5,
        activeLibrariesCount: 150
      }).decision
    ).toBe('auto_apply');

    // 100/15 -> ratio 87 % (< 90 %) : vrai débat -> Digeste Admin
    expect(
      evaluateCollectiveConsensus({
        fieldKey: 'isHorsSerie',
        votesFor: 100,
        votesAgainstExplicit: 15,
        activeLibrariesCount: 150
      }).decision
    ).toBe('admin_review');

    // 100/45 -> ratio 69 % : trop divisé -> ignoré
    expect(
      evaluateCollectiveConsensus({
        fieldKey: 'isHorsSerie',
        votesFor: 100,
        votesAgainstExplicit: 45,
        activeLibrariesCount: 200
      }).decision
    ).toBe('ignore');
  });

  it('ne passe JAMAIS en auto les champs structurels/éditoriaux (title, seriesAssignment, merge_books)', () => {
    for (const fieldKey of ['title', 'authors', 'seriesAssignment', 'merge_books', 'merge_series'] as const) {
      const res = evaluateCollectiveConsensus({
        fieldKey,
        votesFor: 50,
        votesAgainstExplicit: 0,
        activeLibrariesCount: 100
      });
      expect(res.decision).toBe('admin_review');
    }
  });

  it('bloque hideFromSeries si des foyers possèdent réellement ce tome (contre-signal implicite)', () => {
    // 4 foyers masquent un hors-série que 2 foyers possèdent -> bloqué
    const ownedHs = evaluateCollectiveConsensus({
      fieldKey: 'hideFromSeries',
      votesFor: 4,
      votesAgainstExplicit: 0,
      votesAgainstImplicit: 2,
      activeLibrariesCount: 15
    });
    expect(ownedHs.decision).toBe('ignore');
    expect(ownedHs.reason).toBe('owned_by_households');

    // 4 foyers masquent un tome fantôme que 0 foyer ne possède -> Digeste Admin
    const ghostVolume = evaluateCollectiveConsensus({
      fieldKey: 'hideFromSeries',
      votesFor: 4,
      votesAgainstExplicit: 0,
      votesAgainstImplicit: 0,
      activeLibrariesCount: 15
    });
    expect(ghostVolume.decision).toBe('admin_review');
  });

  it('applique la mémoire des rejets (réouverture uniquement si les votes triplent)', () => {
    expect(shouldReopenRejectedProposal(5, 4)).toBe(false);
    expect(shouldReopenRejectedProposal(11, 4)).toBe(false);
    expect(shouldReopenRejectedProposal(12, 4)).toBe(true);
  });

  it('extractFactualAdminOverrides exclut strictement couverture, sous-genres et hiddenSeriesIds', () => {
    const factual = extractFactualAdminOverrides({
      title: 'Magasin Général Intégrale 1',
      isIntegral: true,
      includedVolumes: ['1', '2', '3'],
      mainCategory: 'BD',
      coverKey: 'cov_perso_123',
      genres: ['À lire cet été', 'Coup de cœur'],
      hiddenSeriesIds: ['ser_abc']
    });
    expect(factual).toEqual({
      title: 'Magasin Général Intégrale 1',
      isIntegral: true,
      includedVolumes: ['1', '2', '3'],
      mainCategory: 'BD'
    });
    expect('coverKey' in factual).toBe(false);
    expect('genres' in factual).toBe(false);
    expect('hiddenSeriesIds' in factual).toBe(false);
  });

  it('sérialise de façon déterministe indépendamment de l’ordre des clés', () => {
    expect(stableSerializeCollectiveValue({ b: 2, a: 1 })).toBe(stableSerializeCollectiveValue({ a: 1, b: 2 }));
  });
});

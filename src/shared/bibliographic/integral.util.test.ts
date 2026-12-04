// src/shared/bibliographic/integral.util.test.ts
import { describe, expect, it } from 'vitest';
import {
  annotateIntegralCoverage,
  extractIncludedVolumesFromEditorialText,
  extractIncludedVolumesFromTitle,
  findOwnedVolumesCoveredByIntegral,
  formatIncludedVolumeNumbers,
  formatIntegralRangeLabel,
  parseIncludedVolumeNumbers,
  parseRomanNumeral,
  type IntegralCheckBook
} from './integral.util';

describe('integral.util', () => {
  it('parse et formate les plages de tomes inclus en ignorant les années (ex. 1946-1948)', () => {
    expect(parseIncludedVolumeNumbers('1 à 3')).toEqual(['1', '2', '3']);
    expect(parseIncludedVolumeNumbers('T.1-3, 5')).toEqual(['1', '2', '3', '5']);
    expect(parseIncludedVolumeNumbers("Buck Danny, l'intégrale 1 (1946-1948)")).toEqual(['1']);
    expect(formatIncludedVolumeNumbers(['1', '2', '3'])).toBe('1-3');
    expect(formatIncludedVolumeNumbers(['1', '3', '5'])).toBe('1, 3, 5');
    expect(formatIntegralRangeLabel(['1', '2', '3'])).toBe('Int. T.1-3');
  });

  it('extrait les tomes inclus depuis les notes MARC 300/327 sans capturer les nombres narratifs d’un résumé', () => {
    expect(extractIncludedVolumesFromEditorialText('Réunit les tomes 1 à 9 de la série.')).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9'
    ]);
    expect(
      extractIncludedVolumesFromEditorialText(
        'Réunit : 1, Le combat ordinaire ; 2, Les quantités négligeables ; 3, Ce qui est précieux ; 4, Planter des clous'
      )
    ).toEqual(['1', '2', '3', '4']);
    expect(extractIncludedVolumesFromEditorialText('Coffret réunissant les quatre tomes du cycle.')).toEqual([
      '1',
      '2',
      '3',
      '4'
    ]);
    // Zéro faux positif sur un résumé narratif contenant des chiffres
    expect(
      extractIncludedVolumesFromEditorialText('En 14 jours, 3 amis traversent 7 mers entre 1940 et 1945.')
    ).toEqual([]);
  });

  it('annote correctement un tome couvert par une intégrale possédée de la même série', () => {
    const books: IntegralCheckBook[] = [
      {
        id: 'bk_int_1',
        title: 'Thorgal Intégrale 1',
        seriesId: 'ser_thorgal',
        seriesName: 'Thorgal',
        volumeNumber: null,
        volumeLabel: 'Intégrale 1',
        isIntegral: true,
        includedVolumes: ['1', '2', '3'],
        ownershipStatus: 'owned',
        primaryIsbn13: '9782803630001',
        ownedViaIntegral: null
      },
      {
        id: 'bk_t2',
        title: "L'Île des mers gelées",
        seriesId: 'ser_thorgal',
        seriesName: 'Thorgal',
        volumeNumber: 2,
        volumeLabel: '2',
        isIntegral: false,
        includedVolumes: [],
        ownershipStatus: 'none',
        primaryIsbn13: '9782803603589',
        ownedViaIntegral: null
      },
      {
        id: 'bk_t4',
        title: 'La Galère noire',
        seriesId: 'ser_thorgal',
        seriesName: 'Thorgal',
        volumeNumber: 4,
        volumeLabel: '4',
        isIntegral: false,
        includedVolumes: [],
        ownershipStatus: 'none',
        primaryIsbn13: '9782803604050',
        ownedViaIntegral: null
      }
    ];

    const annotated = annotateIntegralCoverage(books, books);
    expect(annotated[0].ownedViaIntegral).toBeNull();
    expect(annotated[1].ownedViaIntegral?.integralBookId).toBe('bk_int_1');
    expect(annotated[2].ownedViaIntegral).toBeNull();
  });

  it('gère les chiffres romains (I-III, IV-VI, X-XI-XII) dans parseIncludedVolumeNumbers et extractIncludedVolumesFromTitle', () => {
    expect(parseRomanNumeral('I')).toBe(1);
    expect(parseRomanNumeral('IV')).toBe(4);
    expect(parseRomanNumeral('XII')).toBe(12);
    expect(parseRomanNumeral('L')).toBeNull(); // évite "L'" élidé français
    expect(parseRomanNumeral('IL')).toBeNull();

    expect(parseIncludedVolumeNumbers('I-III')).toEqual(['1', '2', '3']);
    expect(parseIncludedVolumeNumbers('X-XI-XII')).toEqual(['10', '11', '12']);
    expect(parseIncludedVolumeNumbers('I, II, III')).toEqual(['1', '2', '3']);

    expect(extractIncludedVolumesFromTitle('De cape et de crocs actes X-XI-XII')).toEqual(['10', '11', '12']);
    expect(extractIncludedVolumesFromTitle("De cape et de crocs, actes I-III : l'intégrale")).toEqual([
      '1',
      '2',
      '3'
    ]);
    expect(extractIncludedVolumesFromTitle('De cape et de crocs : actes IV-VI')).toEqual(['4', '5', '6']);
    expect(extractIncludedVolumesFromTitle('De cape et de crocs : tomes 4 à 6')).toEqual(['4', '5', '6']);
    expect(extractIncludedVolumesFromTitle("Les Vieux Fourneaux - L'intégrale T.1-3")).toEqual(['1', '2', '3']);
    expect(extractIncludedVolumesFromTitle('Undertaker - Intégrale Tomes 1 & 2')).toEqual(['1', '2']);
    expect(extractIncludedVolumesFromTitle('Fables Intégrale Tome 1 (1-3)')).toEqual(['1', '2', '3']);
    expect(extractIncludedVolumesFromEditorialText('Réunit les actes X, XI et XII de la série.')).toEqual([
      '10',
      '11',
      '12'
    ]);
  });

  it('évite tout faux positif sur les chiffres isolés dans un titre brut (3 Adolf, 47 cordes, 100 houses, 14-18, Buck Danny 1)', () => {
    expect(extractIncludedVolumesFromTitle("L'histoire des 3 Adolf")).toEqual([]);
    expect(extractIncludedVolumesFromTitle("L'histoire des 3 Adolf - Intégrale")).toEqual([]);
    expect(extractIncludedVolumesFromTitle('47 cordes - Tome 1')).toEqual([]);
    expect(extractIncludedVolumesFromTitle('100 contemporary houses')).toEqual([]);
    expect(extractIncludedVolumesFromTitle("Buck Danny, l'intégrale 1 (1946-1948)")).toEqual([]);
    expect(extractIncludedVolumesFromTitle('14-18 - Tome 1 : Le petit soldat')).toEqual([]);
    expect(extractIncludedVolumesFromTitle('14-18 - Intégrale')).toEqual([]);
    expect(extractIncludedVolumesFromTitle('X-Men : Intégrale 1963-1964')).toEqual([]);
    expect(extractIncludedVolumesFromTitle('Louis XIV - Intégrale')).toEqual([]);
    expect(extractIncludedVolumesFromTitle('20th Century Boys - Perfect Edition 1')).toEqual([]);
  });

  it('calcule la couverture inverse : intégrale scannée dont les tomes unitaires sont déjà possédés', () => {
    const integral: IntegralCheckBook = {
      id: 'bk_dcc_int_4',
      title: 'De cape et de crocs actes X-XI-XII',
      seriesId: 'ser_dcc',
      seriesName: 'De cape et de crocs',
      volumeNumber: null,
      volumeLabel: null,
      isIntegral: true,
      includedVolumes: ['10', '11', '12'],
      ownershipStatus: 'none',
      primaryIsbn13: '9782756086484',
      ownedViaIntegral: null
    };
    const ownedUnitaries: IntegralCheckBook[] = [10, 11, 12].map((n) => ({
      id: `bk_dcc_${n}`,
      title: `Acte ${n}`,
      seriesId: 'ser_dcc',
      seriesName: 'De cape et de crocs',
      volumeNumber: n,
      volumeLabel: String(n),
      isIntegral: false,
      includedVolumes: [],
      ownershipStatus: 'owned',
      primaryIsbn13: `97827560000${n}`,
      ownedViaIntegral: null
    }));

    const fullCov = findOwnedVolumesCoveredByIntegral(integral, ownedUnitaries);
    expect(fullCov).toEqual({
      kind: 'integral_volumes_owned',
      includedVolumes: ['10', '11', '12'],
      ownedVolumes: ['10', '11', '12'],
      missingVolumes: [],
      totalIncludedVolumes: 3,
      isFullyCovered: true
    });

    const partialCov = findOwnedVolumesCoveredByIntegral(integral, ownedUnitaries.slice(0, 2));
    expect(partialCov).toEqual({
      kind: 'integral_volumes_owned',
      includedVolumes: ['10', '11', '12'],
      ownedVolumes: ['10', '11'],
      missingVolumes: ['12'],
      totalIncludedVolumes: 3,
      isFullyCovered: false
    });
  });
});

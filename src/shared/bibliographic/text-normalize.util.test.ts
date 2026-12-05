// src/shared/bibliographic/text-normalize.util.test.ts
import { describe, expect, it } from 'vitest';
import {
  allEditionTokensPresent,
  cleanAuthor,
  cleanPageCount,
  cleanPublishDate,
  cleanPublisher,
  cleanSeriesName,
  cleanTitle,
  compactAlnumKey,
  extractAuthorLastNameForQuery,
  extractFranchiseBaseName,
  formatCompactAuthors,
  getLevenshteinDistance,
  hasDistinctEditionCutTag,
  isCompatibleSeriesName,
  isCompilationSeriesName,
  isGenericVolumeTitle,
  isLatinScriptLabel,
  isTechnicalUnimarcHeader,
  matchesAuthorName,
  normalizeSeriesNumber,
  normalizeTextKey,
  seriesTokenOverlapRatio,
  stripCompilationSeriesPrefix,
  stripEditionCutSuffix,
  stripLeadingArticles,
  tokenOverlapRatio
} from './text-normalize.util';

describe('text-normalize.util', () => {
  it('normalise les accents, ligatures œ/æ, ponctuations et clés alphanumériques compactes', () => {
    expect(normalizeTextKey('L’Œuvre d’Astérix — Tome 1 !')).toBe('l oeuvre d asterix tome 1');
    expect(normalizeTextKey('Æon Flux™')).toBe('aeon flux');
    expect(compactAlnumKey('Bwouf allô Bill ?')).toBe(compactAlnumKey('Bwoufallo Bill ?'));
    expect(stripLeadingArticles('Les Aventures de Tintin')).toBe('Aventures de Tintin');
    expect(stripLeadingArticles("L'Incal")).toBe('Incal');
  });

  it('filtre les écritures non latines tout en acceptant le latin et les chiffres seuls', () => {
    expect(isLatinScriptLabel('Astérix le Gaulois')).toBe(true);
    expect(isLatinScriptLabel('1984')).toBe(true);
    expect(isLatinScriptLabel('ሃሪ ፖተር')).toBe(false);
    expect(isLatinScriptLabel('ワンピース')).toBe(false);
    expect(isLatinScriptLabel('')).toBe(false);
    expect(isLatinScriptLabel(null)).toBe(false);
  });

  it('normalise les numéros de tome et rejette les années glissées en MARC 460$v', () => {
    expect(normalizeSeriesNumber('Tome 04')).toBe('4');
    expect(normalizeSeriesNumber('[T. 12]')).toBe('12');
    expect(normalizeSeriesNumber('n°3.')).toBe('3');
    expect(normalizeSeriesNumber('HS1')).toBe('HS1');
    expect(normalizeSeriesNumber('2017')).toBe('');
    expect(normalizeSeriesNumber('1998')).toBe('');
    expect(normalizeSeriesNumber(null)).toBe('');
  });

  it('calcule distance de Levenshtein et recouvrements lexicaux avec tolérance aux pluriels FR', () => {
    expect(getLevenshteinDistance('Astérix', 'Asterix')).toBe(0);
    expect(getLevenshteinDistance('Tintin', 'Tonton')).toBe(2);
    expect(tokenOverlapRatio('La caste des Méta-Barons', 'La caste des Meta-Barons')).toBe(1);
    expect(seriesTokenOverlapRatio('La caste des meta baron', 'La caste des Méta-Barons')).toBe(1);
    expect(seriesTokenOverlapRatio('Schtroumpf', 'Les Schtroumpfs')).toBe(1);
  });

  it('nettoie titres, auteurs MARC, en-têtes UNIMARC 100$a, éditeurs, dates et pagination', () => {
    expect(cleanTitle('Astérix le Gaulois | / René Goscinny')).toBe('Astérix le Gaulois');
    expect(isTechnicalUnimarcHeader('20150412d2015    k  y0frey50      ba')).toBe(true);
    expect(cleanAuthor('20150412d2015    k  y0frey50      ba')).toBe('');
    expect(cleanAuthor('Goscinny, René (1926-1977). Auteur du texte')).toBe('René Goscinny');
    expect(cleanAuthor('Jacobs, Edgar P.')).toBe('Edgar P. Jacobs');
    expect(cleanPublisher('Dargaud (Paris)')).toBe('Dargaud');
    expect(cleanPublishDate('DL 2021, impr. 2020')).toBe('2021');
    expect(cleanPageCount('1 vol. (48 p.) : ill. en coul.')).toBe(48);
    expect(cleanPageCount('sans pagination')).toBeUndefined();
    expect(cleanSeriesName('« Astérix » (Paris)')).toBe('Astérix');
    expect(cleanSeriesName('Astérix.')).toBe('Astérix');
    expect(extractAuthorLastNameForQuery('René Goscinny et Albert Uderzo')).toBe('Goscinny');
    expect(extractAuthorLastNameForQuery('Auteur inconnu')).toBe('');
  });

  it('extrait les troncs de franchises, marqueurs de découpages éditoriaux et préfixes de compilation', () => {
    expect(extractFranchiseBaseName('Les Aventures d’Astérix')).toEqual({
      baseName: 'Astérix',
      normalizedKey: 'asterix'
    });
    expect(extractFranchiseBaseName('Boule & Bill').normalizedKey).toBe(
      extractFranchiseBaseName('Boule et Bill').normalizedKey
    );
    expect(stripEditionCutSuffix('Fables Urban Nomad')).toEqual({
      baseName: 'Fables',
      normalizedKey: 'fables',
      editionTag: 'urban nomad'
    });
    expect(hasDistinctEditionCutTag('Dragon Ball Full Color')).toBe(true);
    expect(hasDistinctEditionCutTag('Astérix le Gaulois')).toBe(false);
    expect(isCompilationSeriesName('La collection Spirou et Fantasio')).toBe(true);
    expect(stripCompilationSeriesPrefix('La collection Spirou et Fantasio')).toBe('Spirou et Fantasio');
  });

  it('détecte les titres génériques et valide la compatibilité entre noms de séries', () => {
    expect(isGenericVolumeTitle('Tome 4', 'Bug')).toBe(true);
    expect(isGenericVolumeTitle('Bug, Tome 4', 'Bug')).toBe(true);
    expect(isGenericVolumeTitle('Boule & Bill', 'Boule et Bill')).toBe(true);
    expect(isGenericVolumeTitle('La Serpe d’or', 'Astérix')).toBe(false);

    expect(isCompatibleSeriesName('Lt. Blueberry', 'Lieutenant Blueberry')).toBe(true);
    expect(isCompatibleSeriesName('Les Aventures de Tintin', 'Tintin')).toBe(true);
    expect(isCompatibleSeriesName('Les archives Tintin', 'Les Aventures de Tintin')).toBe(false);
  });

  it('compare les auteurs (initiales doubles, duos, inversion), les collections et le format compact', () => {
    expect(matchesAuthorName('Edgar P. Jacobs', 'EP Jacobs')).toBe(true);
    expect(matchesAuthorName('René Goscinny', 'Uderzo / Goscinny')).toBe(true);
    expect(matchesAuthorName('Jean-Michel Charlier', 'JM Charlier')).toBe(true);
    expect(matchesAuthorName('Hergé', 'Franquin')).toBe(false);

    expect(allEditionTokensPresent('Urban comics nomad', 'Urban Nomad')).toBe(true);
    expect(allEditionTokensPresent('Dupuis classique', 'Urban Nomad')).toBe(false);

    expect(formatCompactAuthors(['A', 'B', 'C'], 'Inconnu', 2)).toEqual({
      display: 'A, B, …',
      full: 'A, B, C'
    });
    expect(formatCompactAuthors([], 'Inconnu')).toEqual({ display: 'Inconnu', full: 'Inconnu' });
  });
});

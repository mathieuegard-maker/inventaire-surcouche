// src/shared/bibliographic/candidate-match.util.test.ts
// Tests unitaires du helper DRY de validation candidat (anti-hallucination & anti-collision test aveugle v2.20.0).

import { describe, expect, it } from 'vitest';
import {
  extractPartHint,
  isCandidateMatchAcceptable,
  titlesCompatibleForMatch
} from './candidate-match.util';

describe('candidate-match.util — garde-fous partagés Import & Rattrapage manuel', () => {
  it('extrait correctement les indices de partie et d’épisode (diptyques / triptyques)', () => {
    expect(extractPartHint('Toscane - Première partie')).toBe(1);
    expect(extractPartHint('Toscane - Deuxième partie')).toBe(2);
    expect(extractPartHint('Airblues 1948 (épisode 1)')).toBe(1);
    expect(extractPartHint('Airblues 1948, épisode 2')).toBe(2);
    expect(extractPartHint('La Serpe d’or')).toBeNull();
  });

  it('rejette L’Incal noir vs L’Incal lumière (exclut les mots de la série du recouvrement titre)', () => {
    expect(titlesCompatibleForMatch("L'incal noir", "Incal (L')", "L'Incal lumière")).toBe(false);
    expect(titlesCompatibleForMatch("L'incal noir", "Incal (L')", "L'Incal noir")).toBe(true);
    expect(
      isCandidateMatchAcceptable(
        { title: "L'incal noir", series: "Incal (L')", volumeNumber: '1', author: 'Moebius, Jodorowski' },
        {
          isbn13: '9782731612790',
          title: "L'Incal lumière",
          seriesName: "L'Incal",
          volumeNumber: 2,
          authors: ['Alejandro Jodorowsky', 'Moebius']
        }
      )
    ).toBe(false);
  });

  it('rejette les collisions de diptyques / épisodes et d’années (In Vino Veritas, Jack Blues)', () => {
    expect(
      isCandidateMatchAcceptable(
        { title: 'Toscane - Première partie', series: 'In Vino Veritas', volumeNumber: '1', author: 'Corbeyran, Malisan' },
        {
          isbn13: '9782723495721',
          title: 'Toscane',
          seriesName: 'In vino veritas',
          volumeNumber: 2,
          authors: ['Éric Corbeyran', 'Luca Malisan']
        }
      )
    ).toBe(false);

    expect(
      isCandidateMatchAcceptable(
        { title: 'Airblues 1948 (épisode 1)', series: 'Jack Blues', volumeNumber: '2', author: 'Zumbiehl, Durand' },
        {
          isbn13: '9782361180041',
          title: 'Airblues 1948, épisode 2',
          seriesName: 'Jack Blues',
          volumeNumber: 3,
          authors: ['Frédéric Zumbiehl', 'Jean-Michel Arroyo']
        }
      )
    ).toBe(false);

    expect(
      isCandidateMatchAcceptable(
        { title: 'Airblues 1947', series: 'Jack Blues', volumeNumber: '1', author: 'Zumbiehl, Durand' },
        {
          isbn13: '9782361180249',
          title: 'Airblues',
          seriesName: 'Jack Blues',
          volumeNumber: 4,
          authors: ['Frédéric Zumbiehl', 'Jean-Michel Arroyo']
        }
      )
    ).toBe(false);
  });

  it('rejette les faux matchs Saison 1 vs Saison 2 (Insiders) et auteur/titre contradictoires (Indien Français T8)', () => {
    expect(
      isCandidateMatchAcceptable(
        { title: 'Guérilla Tchétchène', series: 'Insiders', volumeNumber: '1', author: 'Bartoll, Garreta' },
        {
          isbn13: '9782205053722',
          title: 'Narco business',
          seriesName: 'Insiders',
          volumeNumber: 1,
          authors: ['Jean-Claude Bartoll', 'Renaud Garreta']
        }
      )
    ).toBe(false);

    expect(
      isCandidateMatchAcceptable(
        { title: 'Hurlements', series: 'Indien Français', volumeNumber: '8', author: 'Durand, Ramaïoli' },
        {
          isbn13: '9782877640893',
          title: 'Histoires fantastiques',
          seriesName: "L'Indien français",
          volumeNumber: 8,
          authors: ['Vicente Segrelles']
        }
      )
    ).toBe(false);
  });

  it('accepte les vrais matchs classiques (Astérix T2 La Serpe d’or) et les notices génériques légitimes (I.R.$. T26, L’Ange d’Yeu T1)', () => {
    expect(
      isCandidateMatchAcceptable(
        { title: "La Serpe d'or", series: 'Astérix', volumeNumber: '2', author: 'Goscinny, Uderzo' },
        {
          isbn13: '9782012101340',
          title: "La Serpe d'or",
          seriesName: 'Astérix',
          volumeNumber: 2,
          authors: ['René Goscinny', 'Albert Uderzo']
        }
      )
    ).toBe(true);

    expect(
      isCandidateMatchAcceptable(
        { title: "L'art du profit", series: 'I.R.$.', volumeNumber: '26', author: 'Desberg, Duarte' },
        {
          isbn13: '9782808217798',
          title: 'IRS',
          seriesName: 'IRS',
          volumeNumber: 26,
          authors: ['Stephen Desberg', 'Carlos Rafael Duarte']
        },
        { allowGenericSeriesVolumeTitle: true }
      )
    ).toBe(true);
  });
});

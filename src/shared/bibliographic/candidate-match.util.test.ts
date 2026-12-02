// src/shared/bibliographic/candidate-match.util.test.ts
// Tests unitaires du helper DRY de validation candidat (anti-hallucination & anti-collision test aveugle v2.20.0).

import { describe, expect, it } from 'vitest';
import {
  extractPartHint,
  isCandidateMatchAcceptable,
  titlesCompatibleForMatch
} from './candidate-match.util';
import { extractFranchiseBaseName, isCompatibleSeriesName } from './text-normalize.util';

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

  it('accepte un titre BnF purement numérique (ex. Rahan T.2 = "02") si série + tome + auteur concordent, mais rejette un autre tome titré', () => {
    expect(
      isCandidateMatchAcceptable(
        { title: 'La jeunesse de Rahan…', series: 'Rahan', volumeNumber: '2', author: 'Lecureux, Cheret', mainCategory: 'BD' },
        {
          isbn13: '9782877647755',
          title: '02',
          seriesName: 'Rahan',
          volumeNumber: 2,
          authors: ['Roger Lécureux', 'André Chéret'],
          mainCategory: 'BD'
        },
        { allowGenericSeriesVolumeTitle: true }
      )
    ).toBe(true);

    // En revanche un album nommé différemment au même tome (ex. L'Île des morts-vivants T.2) reste rejeté
    expect(
      isCandidateMatchAcceptable(
        { title: 'La jeunesse de Rahan…', series: 'Rahan', volumeNumber: '2', author: 'Lecureux, Cheret', mainCategory: 'BD' },
        {
          isbn13: '9782302075085',
          title: "L'Île des morts-vivants",
          seriesName: 'Rahan',
          volumeNumber: 2,
          authors: ['Roger Lécureux', 'André Chéret'],
          mainCategory: 'BD'
        },
        { allowGenericSeriesVolumeTitle: true }
      )
    ).toBe(false);
  });

  it('rejette les spin-offs (One Piece Party), les artbooks (Color Walk) et les romans longs sur import BD (Nestor Burma)', () => {
    // 1. Spin-off sur titre générique : One Piece T.6 ne doit PAS matcher One Piece Party T.6
    expect(
      isCandidateMatchAcceptable(
        { title: 'tome 6', series: 'One Piece', volumeNumber: '6', author: 'Eiichiro Oda', mainCategory: 'Manga' },
        {
          isbn13: '9782344044704',
          title: '06',
          seriesName: 'One piece party',
          volumeNumber: 6,
          authors: ['Ei Andō', 'Eiichirō Oda'],
          mainCategory: 'Manga'
        }
      )
    ).toBe(false);

    // Mais la vraie série One Piece (même avec suffixe collection) reste acceptée
    expect(
      isCandidateMatchAcceptable(
        { title: 'tome 6', series: 'One Piece', volumeNumber: '6', author: 'Eiichiro Oda', mainCategory: 'Manga' },
        {
          isbn13: '9782723435604',
          title: 'Le serment',
          seriesName: 'One piece (Shonen manga)',
          volumeNumber: 6,
          authors: ['Eiichirō Oda'],
          mainCategory: 'Manga'
        }
      )
    ).toBe(true);

    // 2. Artbook Color Walk rejeté sur demande Manga T.3
    expect(
      isCandidateMatchAcceptable(
        { title: 'tome 3', series: 'One Piece', volumeNumber: '3', author: 'Eiichiro Oda', mainCategory: 'Manga' },
        {
          isbn13: '9782723484138',
          title: 'Lion',
          subtitle: 'color walk',
          seriesName: 'One piece',
          volumeNumber: 3,
          authors: ['Eiichirō Oda'],
          mainCategory: 'Art / Beau livre',
          pageCount: 107
        }
      )
    ).toBe(false);

    // 3. Roman 224 p. Nestor Burma rejeté sur import BD
    expect(
      isCandidateMatchAcceptable(
        {
          title: 'Nestor Burma contre C.Q.F.D.',
          series: 'Nestor Burma',
          volumeNumber: '10',
          author: 'Leo malet, Moynot',
          mainCategory: 'BD'
        },
        {
          isbn13: '9782264012784',
          title: 'Nestor Burma contre "CQFD"',
          seriesName: null,
          volumeNumber: null,
          authors: ['Léo Malet', 'Francis Lacassin'],
          mainCategory: 'Roman',
          pageCount: 224
        }
      )
    ).toBe(false);

    // Mais une BD courte (48 p.) classée Roman par défaut BnF reste tolérée
    expect(
      isCandidateMatchAcceptable(
        { title: 'Le cri du plouillon', series: 'Les Maîtres cartographes', volumeNumber: '5', author: 'Arleston, Glaudel', mainCategory: 'BD' },
        {
          isbn13: '9782877648110',
          title: 'Le cri du plouillon',
          seriesName: 'Les Maîtres cartographes',
          volumeNumber: 5,
          authors: ['Christophe Arleston', 'Paul Glaudel'],
          mainCategory: 'Roman',
          pageCount: 48
        }
      )
    ).toBe(true);
  });

  it('v1.2.3-dev.1 — accepte Sergent Kirk <-> Sgt Kirk, 0+0=Duco! <-> 0+0 = Duco !, EP Jacobs <-> Edgar P. Jacobs et Juarez fallback Inventaire', () => {
    // 1. Abréviation courante Sergent <-> Sgt sur titre vide
    expect(
      isCandidateMatchAcceptable(
        { title: null, series: 'Sergent Kirk', volumeNumber: '1', author: 'Hugo Pratt', mainCategory: 'BD' },
        {
          isbn13: '9782754802369',
          title: 'Sgt Kirk',
          seriesName: 'Sgt Kirk',
          volumeNumber: 1,
          authors: ['Hugo Pratt', 'Hector Oesterheld'],
          mainCategory: 'BD',
          pageCount: 186
        }
      )
    ).toBe(true);

    // 2. Opérateurs mathématiques collés 0+0=Duco! vs 0+0 = Duco !
    expect(
      isCandidateMatchAcceptable(
        { title: '0+0=Duco!', series: "Elève Ducobu (L')", volumeNumber: '20', author: 'Zidrou, Godi', mainCategory: 'BD' },
        {
          isbn13: '9782803634477',
          title: '0+0 = Duco !',
          seriesName: "L'élève Ducobu",
          volumeNumber: 20,
          authors: ['Bernard Godi', 'Zidrou'],
          mainCategory: 'BD',
          pageCount: 45
        }
      )
    ).toBe(true);

    // 3. Initiales doubles EP Jacobs <-> Edgar P. Jacobs
    expect(
      isCandidateMatchAcceptable(
        { title: "Le mystère de la grande pyramide", series: 'Blake et Mortimer', volumeNumber: '4', author: 'EP Jacobs', mainCategory: 'BD' },
        {
          isbn13: '9782870970089',
          title: 'Le Mystère de la Grande Pyramide Tome 1: le Papyrus de Manethon',
          seriesName: 'Blake et Mortimer',
          volumeNumber: 4,
          authors: ['Edgar P. Jacobs'],
          mainCategory: 'BD',
          pageCount: 57
        }
      )
    ).toBe(true);

    // 4. One-shot BD sur Inventaire.io en fallback 'Roman' sans pagination (Juarez)
    expect(
      isCandidateMatchAcceptable(
        { title: 'Juarez', series: null, volumeNumber: null, author: 'Sergeef, Rouge', mainCategory: 'BD' },
        {
          isbn13: '9782723482134',
          title: 'Juarez',
          seriesName: null,
          volumeNumber: null,
          authors: ['Corentin Rouge', 'Nathalie Sergeef'],
          mainCategory: 'Roman',
          mainCategoryConfidence: 'fallback',
          pageCount: null
        }
      )
    ).toBe(true);
  });

  it('v1.2.3 — unifie les préfixes éditoriaux "Gags de / 60 gags de / Les gags de" avec la franchise canonique (ex. Boule & Bill)', () => {
    const canonicalKey = extractFranchiseBaseName('Boule & Bill').normalizedKey;
    expect(extractFranchiseBaseName('Gags de Boule et Bill').normalizedKey).toBe(canonicalKey);
    expect(extractFranchiseBaseName('60 gags de Boule et Bill').normalizedKey).toBe(canonicalKey);
    expect(extractFranchiseBaseName('Les gags de Boule et Bill').normalizedKey).toBe(canonicalKey);
    expect(extractFranchiseBaseName('Boule et Bill').normalizedKey).toBe(canonicalKey);
    expect(isCompatibleSeriesName('Gags de Boule et Bill', 'Boule & Bill')).toBe(true);
    expect(isCompatibleSeriesName('60 gags de Boule et Bill', 'Boule et Bill')).toBe(true);
  });
});

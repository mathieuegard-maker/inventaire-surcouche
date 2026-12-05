// src/server/connectors/gemini.connector.ts
// Connecteur Gemini multimodal (Vision OCR + Dictée vocale audio/texte) : clé serveur GEMINI_API_KEY,
// streaming SSE pour la transcription vocale sans thinking, structuration JSON stricte et cascade multi-modèles.

import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import type {
  VoiceExcludedTitleHint,
  VoiceExtractedEntry,
  VoiceIntentMediaHint,
  VoiceSeriesSelectionMode
} from '../../shared/types/domain.types';

export type GeminiSpineTilt = 'vertical' | 'lean_left' | 'lean_right' | 'horizontal';

export interface GeminiExtractedBookHint {
  /** Position d'ordre visuel (1 = 1er livre à gauche ou en haut d'une pile). */
  spineIndex?: number;
  /** Inclinaison détectée de la tranche sur la photo. */
  tilt?: GeminiSpineTilt;
  /** Couleur / motif dominant du dos (verrou visuel de continuité haut -> bas). */
  spineColor?: string;
  /** Position horizontale normalisée (0..1000) du centre du sommet de la tranche. */
  topX?: number;
  /** Position horizontale normalisée (0..1000) du centre du pied de la tranche. */
  bottomX?: number;
  /** Texte brut exact lu sur cette tranche / couverture. */
  rawText?: string;
  title: string;
  series?: string;
  volumeNumber?: string;
  author?: string;
  publisher?: string;
  isbn?: string;
  confidence: 'high' | 'medium' | 'low';
}

export interface GeminiAttemptTrace {
  modelId: string;
  enhanced: boolean;
  status: number;
  durationMs: number;
  error?: string;
}

export interface GeminiCallDiagnostics {
  operation: 'transcribe' | 'extract_intents';
  modelUsed: string | null;
  durationMs: number;
  firstChunkMs?: number | null;
  rawOutput: string;
  attempts: GeminiAttemptTrace[];
}

export interface GeminiWebIsbnQueryItem {
  rowNumber: number;
  title?: string | null;
  series?: string | null;
  volumeNumber?: string | null;
  author?: string | null;
  publisher?: string | null;
  publishYear?: string | null;
}

export interface GeminiWebIsbnMatch {
  rowNumber: number;
  isbn13: string | null;
  foundTitle?: string | null;
  foundSeries?: string | null;
  foundAuthors?: string[];
  sourceUrl?: string | null;
  confidence: 'high' | 'medium' | 'low';
}

export interface GeminiWebSearchDiagnostics {
  modelUsed: string | null;
  durationMs: number;
  webSearchQueries: string[];
  groundingUrls: string[];
  rawOutput: string;
  attempts: GeminiAttemptTrace[];
}

export interface GeminiCatalogRewriteSuggestion {
  rowNumber: number;
  cleanTitle: string | null;
  cleanSeries: string | null;
  cleanVolumeNumber: string | null;
  cleanAuthor: string | null;
  cleanPublisher: string | null;
  searchQueries: string[];
  reason?: string | null;
}

export interface GeminiCatalogRewriteDiagnostics {
  modelUsed: string | null;
  durationMs: number;
  rawOutput: string;
  attempts: GeminiAttemptTrace[];
}

export class GeminiSearchGroundingUnavailableError extends Error {
  readonly code = 'GEMINI_SEARCH_GROUNDING_UNAVAILABLE';
  readonly attempts: GeminiAttemptTrace[];
  constructor(message: string, attempts: GeminiAttemptTrace[]) {
    super(message);
    this.name = 'GeminiSearchGroundingUnavailableError';
    this.attempts = attempts;
  }
}

export interface GeminiConnector {
  isConfigured(): boolean;
  extractBooksFromImage(input: {
    imageDataUrl: string;
    mimeType: string;
    mode?: 'auto' | 'shelf' | 'cover';
  }): Promise<GeminiExtractedBookHint[]>;
  transcribeVoiceAudio?(input: {
    audioDataUrl: string;
    mimeType: string;
    onChunk?: (chunkText: string) => void;
    onDiagnostics?: (diag: GeminiCallDiagnostics) => void;
  }): Promise<string>;
  extractVoiceIntentsFromText?(input: {
    transcript: string;
    onDiagnostics?: (diag: GeminiCallDiagnostics) => void;
  }): Promise<VoiceExtractedEntry[]>;
  rewriteMissingBooksForCatalogSearch?(input: {
    items: GeminiWebIsbnQueryItem[];
    onDiagnostics?: (diag: GeminiCatalogRewriteDiagnostics) => void;
  }): Promise<GeminiCatalogRewriteSuggestion[]>;
  lookupMissingIsbnsWithWebSearch?(input: {
    items: GeminiWebIsbnQueryItem[];
    onDiagnostics?: (diag: GeminiWebSearchDiagnostics) => void;
  }): Promise<GeminiWebIsbnMatch[]>;
}

export const PREFERRED_GEMINI_MODELS = [
  'gemini-3-flash-preview',
  'gemini-flash-latest',
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.1-flash-lite-preview',
  'gemini-3.1-flash-lite'
] as const;

/**
 * Pour la Passe 1 (réécriture / désambiguïsation sans Google Search), on privilégie les modèles Flash-Lite
 * (ultrarapides, 0,002 €/paquet et compatibles Free Tier).
 */
export const PREFERRED_AI_REWRITE_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash-lite-preview',
  'gemini-flash-lite-latest',
  'gemini-3-flash-preview',
  'gemini-flash-latest'
] as const;

/**
 * Pour la Passe 2 (Google Search Grounding), on privilégie Gemini 3.5 Flash-Lite / 3 Flash (Tier 1).
 */
export const PREFERRED_WEB_SEARCH_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite',
  'gemini-flash-latest',
  'gemini-flash-lite-latest'
] as const;

/**
 * Pour la transcription audio en streaming, on privilégie `gemini-3-flash-preview` (rapide + fidèle sur les noms propres)
 * suivi de `gemini-3.5-flash-lite` / `gemini-flash-lite-latest` puis `gemini-3.1-flash-lite*` (`gemini-flash-latest` en dernier recours).
 */
export const PREFERRED_VOICE_TRANSCRIBE_MODELS = [
  'gemini-3-flash-preview',
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.1-flash-lite-preview',
  'gemini-3.1-flash-lite',
  'gemini-flash-latest'
] as const;

const GEMINI_TIMEOUT_MS = 55_000;
const VOICE_TRANSCRIBE_ATTEMPT_TIMEOUT_MS = 18_000;
const TILT_DELTA_THRESHOLD = 35;

const SHELF_RESPONSE_SCHEMA = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      spineIndex: { type: 'INTEGER' },
      tilt: { type: 'STRING', enum: ['vertical', 'lean_left', 'lean_right', 'horizontal'] },
      spineColor: { type: 'STRING' },
      topX: { type: 'INTEGER' },
      bottomX: { type: 'INTEGER' },
      rawText: { type: 'STRING' },
      title: { type: 'STRING' },
      series: { type: 'STRING' },
      volumeNumber: { type: 'STRING' },
      author: { type: 'STRING' },
      publisher: { type: 'STRING' },
      isbn: { type: 'STRING' },
      confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] }
    },
    propertyOrdering: [
      'spineIndex',
      'tilt',
      'spineColor',
      'topX',
      'bottomX',
      'rawText',
      'title',
      'series',
      'volumeNumber',
      'author',
      'publisher',
      'isbn',
      'confidence'
    ],
    required: ['spineIndex', 'tilt', 'spineColor', 'topX', 'bottomX', 'rawText', 'title', 'confidence']
  }
} as const;

function isGemini3Model(modelId: string): boolean {
  return /^gemini-3/i.test(modelId);
}

function extractBase64Payload(dataUrl: string): { mimeType: string; data: string } | null {
  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) return null;
  return { mimeType: match[1], data: match[2].replace(/\s+/g, '') };
}

export function buildGeminiPrompt(mode: 'auto' | 'shelf' | 'cover' = 'auto'): string {
  if (mode === 'cover') {
    return [
      'Tu es un moteur OCR spécialisé dans les livres et bandes dessinées.',
      'Cette photo montre la couverture (ou 4e de couverture) d’un livre unique.',
      'Extrais STRICTEMENT le texte visible sans rien inventer, sous forme de tableau JSON (1 objet) :',
      '[{"spineIndex": 1, "rawText": "texte exact visible", "title": "...", "series": "...", "volumeNumber": "...", "author": "...", "publisher": "...", "isbn": "...", "confidence": "high|medium|low"}]',
      'Laisse vides les champs illisibles. Ne devine jamais un ISBN absent.'
    ].join('\n');
  }

  return [
    'Tu es un moteur OCR expert en livres, bandes dessinées, comics et mangas (couverture unique, 4e de couverture, étagère ou pile).',
    '',
    'CAS 1 — COUVERTURE UNIQUE (ou 4e de couverture) d’un seul livre :',
    '- Retourne un tableau JSON contenant 1 seul objet avec `spineIndex: 1`, `tilt: "vertical"`, `topX: 500`, `bottomX: 500`, `spineColor` (couleur dominante de la couverture) et tous les champs texte lisibles (`rawText`, `title`, `series`, `volumeNumber`, `author`, `publisher`, `isbn` si visible).',
    '',
    'CAS 2 — ÉTAGÈRE OU PILE DE PLUSIEURS LIVRES (MÉTHODE EN 3 ÉTAPES OBLIGATOIRE) :',
    'Étape 1 — Repérage par contraste et blocs parallèles :',
    '- Repère d’abord les frontières nettes entre les tranches (fort contraste de couleur de fond, liserés d’ombre, arêtes, épaisseurs).',
    '- Identifie les groupes de livres qui partagent le même angle d’inclinaison (bloc vertical, bloc penché à gauche, bloc penché à droite, pile horizontale). Dans un bloc penché, les tranches sont parallèles entre elles : suis cet axe oblique, JAMAIS la verticale pure de la photo.',
    '',
    'Étape 2 — Suivi strict du haut vers le bas pour CHAQUE tranche :',
    '- Pour chaque livre, repère le centre de son sommet (`topX`, entier de 0 à 1000) et le centre de son pied (`bottomX`, entier de 0 à 1000), ainsi que la couleur/motif de son dos (`spineColor`).',
    '- Si le livre est penché (`topX` différent de `bottomX`), suis STRICTEMENT le segment diagonal reliant `topX` à `bottomX` en vérifiant que la couleur de fond et les bords restent continus jusqu’en bas.',
    '- PIÈGE FRÉQUENT À ÉVITER : sur un livre penché, le logo éditeur ou le numéro de tome situé à la verticale directe sous le titre appartient souvent au livre VOISIN. Ne mélange JAMAIS le haut d’un livre avec le bas du livre d’à côté.',
    '',
    'Étape 3 — Extraction JSON stricte (ordre de GAUCHE À DROITE selon le pied du livre, ou HAUT EN BAS pour une pile) :',
    'Pour chaque livre, remplis les champs DANS CET ORDRE EXACT :',
    '1. `spineIndex` (1, 2, 3...)',
    '2. `tilt` ("vertical" | "lean_left" | "lean_right" | "horizontal")',
    '3. `spineColor` (description courte du fond du dos/couverture, ex: "jaune", "noir filet rouge")',
    '4. `topX` (entier 0..1000, position horizontale du haut de la tranche)',
    '5. `bottomX` (entier 0..1000, position horizontale du bas de la tranche)',
    '6. `rawText` (tout le texte lisible sur ce livre/segment oblique uniquement, du haut vers le bas)',
    '7. `title`, `series`, `volumeNumber` (chiffre de tome uniquement, jamais une année/prix), `author`, `publisher`, `isbn` (si lisible), `confidence` ("high" | "medium" | "low")',
    '',
    'Retourne UNIQUEMENT un tableau JSON strict (sans markdown) :',
    '[{"spineIndex": 1, "tilt": "vertical", "spineColor": "...", "topX": 120, "bottomX": 120, "rawText": "...", "title": "...", "series": "...", "volumeNumber": "...", "author": "...", "publisher": "...", "isbn": "...", "confidence": "high|medium|low"}]',
    'RÈGLE ANTI-HALLUCINATION : laisse vides les champs illisibles ou incertains ; si le bas d’une tranche est masqué ou ambigu, laisse `publisher` ou `volumeNumber` vide plutôt que d’emprunter celui du voisin.'
  ].join('\n');
}

function parseNormalizedCoord(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const num = Number(value);
  if (!Number.isFinite(num)) return undefined;
  return Math.max(0, Math.min(1000, Math.round(num)));
}

function parseTilt(value: unknown): GeminiSpineTilt | undefined {
  if (typeof value !== 'string') return undefined;
  const norm = value.trim().toLowerCase();
  if (norm === 'vertical' || norm === 'lean_left' || norm === 'lean_right' || norm === 'horizontal') {
    return norm;
  }
  return undefined;
}

function normalizeHints(raw: unknown, mode: 'auto' | 'shelf' | 'cover'): GeminiExtractedBookHint[] {
  if (!Array.isArray(raw)) return [];
  const out: GeminiExtractedBookHint[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    const series = typeof obj.series === 'string' ? obj.series.trim() || undefined : undefined;
    const rawText = typeof obj.rawText === 'string' ? obj.rawText.trim() || undefined : undefined;
    if (!title && !series && !rawText) continue;

    const confRaw = typeof obj.confidence === 'string' ? obj.confidence.toLowerCase() : 'medium';
    const confidence: 'high' | 'medium' | 'low' =
      confRaw === 'high' || confRaw === 'low' ? confRaw : 'medium';

    const rawIndex = Number(obj.spineIndex);
    const spineIndex = Number.isInteger(rawIndex) && rawIndex > 0 ? rawIndex : out.length + 1;

    const topX = parseNormalizedCoord(obj.topX);
    const bottomX = parseNormalizedCoord(obj.bottomX);
    let tilt = parseTilt(obj.tilt);
    if ((!tilt || tilt === 'vertical') && topX !== undefined && bottomX !== undefined) {
      const delta = topX - bottomX;
      if (delta >= TILT_DELTA_THRESHOLD) {
        tilt = 'lean_right';
      } else if (delta <= -TILT_DELTA_THRESHOLD) {
        tilt = 'lean_left';
      }
    }

    const spineColorRaw = typeof obj.spineColor === 'string' ? obj.spineColor.trim() : '';
    const spineColor = spineColorRaw ? spineColorRaw.slice(0, 80) : undefined;

    out.push({
      spineIndex,
      ...(tilt ? { tilt } : {}),
      ...(spineColor ? { spineColor } : {}),
      ...(topX !== undefined ? { topX } : {}),
      ...(bottomX !== undefined ? { bottomX } : {}),
      rawText,
      title: title || series || rawText || '',
      series,
      volumeNumber:
        typeof obj.volumeNumber === 'string' || typeof obj.volumeNumber === 'number'
          ? String(obj.volumeNumber).trim() || undefined
          : undefined,
      author: typeof obj.author === 'string' ? obj.author.trim() || undefined : undefined,
      publisher: typeof obj.publisher === 'string' ? obj.publisher.trim() || undefined : undefined,
      isbn: typeof obj.isbn === 'string' ? obj.isbn.trim() || undefined : undefined,
      confidence
    });
  }

  // En mode étagère (hors pile horizontale), trier par coordonnée spatiale `bottomX` si toutes les tranches sont géolocalisées
  // avec un étalement horizontal significatif (garantit l'ordre strict gauche -> droite même sur livres penchés).
  const horizontalCount = out.filter((item) => item.tilt === 'horizontal').length;
  const isHorizontalStack = out.length > 0 && horizontalCount >= Math.ceil(out.length / 2);
  const allHaveSpatialX =
    mode !== 'cover' &&
    !isHorizontalStack &&
    out.length >= 2 &&
    out.every((item) => typeof item.bottomX === 'number' || typeof item.topX === 'number');

  let useSpatialSort = false;
  if (allHaveSpatialX) {
    const xs = out.map((item) => item.bottomX ?? item.topX ?? 0);
    const spread = Math.max(...xs) - Math.min(...xs);
    useSpatialSort = spread >= 80;
  }

  if (useSpatialSort) {
    out.sort((a, b) => {
      const xa = a.bottomX ?? a.topX ?? 0;
      const xb = b.bottomX ?? b.topX ?? 0;
      if (xa !== xb) return xa - xb;
      return (a.spineIndex ?? 0) - (b.spineIndex ?? 0);
    });
  } else {
    out.sort((a, b) => (a.spineIndex ?? 0) - (b.spineIndex ?? 0));
  }

  return out.slice(0, 60).map((item, idx) => ({ ...item, spineIndex: idx + 1 }));
}

function extractResponseJsonText(data: {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
}): string {
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const answerParts = parts.filter((p) => !p.thought && typeof p.text === 'string' && p.text.trim().length > 0);
  if (answerParts.length > 0) {
    return answerParts.map((p) => p.text!).join('\n');
  }
  const fallbackPart = parts.find((p) => typeof p.text === 'string' && p.text.trim().length > 0);
  return fallbackPart?.text ?? '[]';
}

function parseGeminiJsonArray(rawText: string): unknown {
  const cleaned = rawText.replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('[');
    const end = cleaned.lastIndexOf(']');
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new SyntaxError('Réponse JSON Gemini invalide');
  }
}

function buildRequestBody(params: {
  modelId: string;
  mode: 'auto' | 'shelf' | 'cover';
  payload: { mimeType: string; data: string };
  enhanced: boolean;
}): string {
  const generationConfig: Record<string, unknown> = {
    responseMimeType: 'application/json',
    temperature: 0.1
  };

  if (params.enhanced) {
    generationConfig.mediaResolution = 'MEDIA_RESOLUTION_HIGH';
    if (params.mode !== 'cover') {
      generationConfig.responseSchema = SHELF_RESPONSE_SCHEMA;
      if (isGemini3Model(params.modelId)) {
        generationConfig.thinkingConfig = { thinkingLevel: 'low' };
      }
    }
  }

  return JSON.stringify({
    contents: [
      {
        parts: [
          { inline_data: { mime_type: params.payload.mimeType, data: params.payload.data } },
          { text: buildGeminiPrompt(params.mode) }
        ]
      }
    ],
    generationConfig
  });
}

function formatFriendlyGeminiError(status: number, rawDetail: string, contextLabel = "d'analyse IA"): string {
  const lower = rawDetail.toLowerCase();
  if (status === 503 || lower.includes('high demand') || lower.includes('unavailable') || lower.includes('overloaded')) {
    return `Le service ${contextLabel} (IA Gemini) est momentanément surchargé. Patientez quelques secondes puis cliquez sur « Réessayer ».`;
  }
  if (status === 429 || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return 'Limite temporaire du service IA atteinte. Patientez une minute puis cliquez sur « Réessayer ».';
  }
  if (status === 401 || status === 403) {
    return 'Accès au service IA Gemini refusé côté serveur (vérifiez la clé API).';
  }
  if (lower.includes('timeout') || lower.includes('aborted')) {
    return 'Le service IA met trop de temps à répondre. Cliquez sur « Réessayer ».';
  }
  if (status >= 500) {
    return `Le service IA Gemini rencontre une erreur temporaire (HTTP ${status}). Cliquez sur « Réessayer ».`;
  }
  return `Impossible d'exécuter le service ${contextLabel} pour le moment. Cliquez sur « Réessayer ».`;
}

// ==================== DICTÉE VOCALE IA (AUDIO STREAMING + INTENTIONS JSON) ====================

const VOICE_INTENTS_RESPONSE_SCHEMA = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      kind: { type: 'STRING', enum: ['series_range', 'single_book'] },
      series: { type: 'STRING' },
      title: { type: 'STRING' },
      volumeNumber: { type: 'STRING' },
      author: { type: 'STRING' },
      publisher: { type: 'STRING' },
      collection: { type: 'STRING' },
      mediaHint: {
        type: 'STRING',
        enum: ['BD', 'Manga', 'Comics', 'Roman', 'Jeunesse', 'Essai', 'Autre']
      },
      selectionMode: { type: 'STRING', enum: ['all', 'all_except', 'include_list'] },
      includedVolumes: { type: 'ARRAY', items: { type: 'STRING' } },
      excludedVolumes: { type: 'ARRAY', items: { type: 'STRING' } },
      excludedTitleHints: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            volume: { type: 'STRING' },
            title: { type: 'STRING' }
          },
          required: ['title']
        }
      },
      isIntegral: { type: 'BOOLEAN' },
      notes: { type: 'STRING' },
      confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] }
    },
    propertyOrdering: [
      'kind',
      'series',
      'title',
      'volumeNumber',
      'author',
      'publisher',
      'collection',
      'mediaHint',
      'selectionMode',
      'includedVolumes',
      'excludedVolumes',
      'excludedTitleHints',
      'isIntegral',
      'notes',
      'confidence'
    ],
    required: ['kind', 'confidence']
  }
} as const;

export function extractAudioBase64Payload(
  dataUrl: string,
  fallbackMime = 'audio/webm'
): { mimeType: string; data: string } | null {
  const match = dataUrl.match(/^data:(audio\/[a-zA-Z0-9.+-]+)(?:;[^,]+)*;base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return null;
  const rawMime = (match[1] || fallbackMime).split(';')[0].trim().toLowerCase();
  const normalizedMime = rawMime === 'audio/x-m4a' || rawMime === 'audio/m4a' ? 'audio/mp4' : rawMime;
  return {
    mimeType: normalizedMime,
    data: match[2].replace(/\s+/g, '')
  };
}

export function buildVoiceTranscribePrompt(): string {
  return [
    'Tu es un transcripteur audio spécialisé en livres, bandes dessinées, mangas, comics et romans en français.',
    'Transcris fidèlement la dictée audio de l’utilisateur décrivant sa bibliothèque personnelle.',
    'RÈGLES STRICTES :',
    '- Écris uniquement la transcription en français, SANS introduction, SANS commentaire, SANS puces Markdown.',
    '- Corrige l’orthographe des titres, séries et auteurs connus quand la prononciation est évidente (ex. « Astérix », « Le Petit Spirou », « Thorgal », « Dune », « Shiloh »).',
    '- Supprime uniquement les tics d’hésitation parasites (« euh », « bah », « hum »), mais conserve fidèlement les numéros de tomes, les plages (« du 1 au 6 »), les exceptions (« sauf le tome 21 »), les types de livres (« roman », « BD », « manga », « intégrale ») et les corrections orales.',
    '- Mets un saut de ligne entre chaque série ou livre distinct mentionné pour faciliter la relecture rapide.',
    '- Si aucun contenu compréhensible n’est audible, renvoie une chaîne vide.'
  ].join('\n');
}

export function buildVoiceIntentsPrompt(transcript: string): string {
  return [
    'Tu es un analyseur bibliographique expert. L’utilisateur décrit sa collection de livres, BD, mangas, comics ou romans en langage naturel.',
    'Transforme CHAQUE œuvre ou série mentionnée dans son texte en un élément distinct d’un tableau JSON STRICT.',
    'RÈGLE ABSOLUE D’EXHAUSTIVITÉ : parcours TOUTES les lignes/phrases du texte ; n’omets AUCUNE œuvre mentionnée et ne duplique JAMAIS deux fois la même série.',
    'RÈGLE D’ORTHOGRAPHE : corrige l’orthographe manifestement phonétique ou fautive des séries, titres et auteurs connus (ex. « Mortel Adèle » -> « Mortelle Adèle », « Astérics » -> « Astérix », « Gaston Lagafe » -> « Gaston Lagaffe ») tout en respectant strictement l’œuvre demandée.',
    'RÈGLE ANTI-HALLUCINATION : n’invente JAMAIS d’ISBN ni de titres absents du texte.',
    '',
    'DEUX TYPES D’ENTRÉES UNIQUEMENT :',
    '1. `kind: "series_range"` — Pour toute série/collection avec plusieurs tomes, une collection complète, une plage ou des exceptions :',
    '   - `series`: nom propre de la série (ex. "Astérix", "Le Petit Spirou", "Dune", "Silo")',
    '   - `author`: auteur si mentionné',
    '   - `publisher`: éditeur si mentionné (ex. "Pocket", "Gallimard", "Dargaud", "Glénat", "Urban Comics")',
    '   - `collection`: collection ou format si mentionné (ex. "Pocket", "Folio SF", "Urban Nomad", "Poche")',
    '   - `mediaHint`: "BD" | "Manga" | "Comics" | "Roman" | "Jeunesse" | "Essai" | "Autre" — NE RENSEIGNE ce champ QUE si le texte mentionne explicitement le format (« roman », « BD », « manga », « comics », « essai ») ou s’il s’agit indiscutablement d’une BD/Manga/Comics ; OMETS-LE en cas de doute et n’utilise JAMAIS "Jeunesse" pour une bande dessinée (ex. Mortelle Adèle -> "BD" ou omis).',
    '   - `selectionMode`:',
    '     * "all" : toute la série sans exception mentionnée',
    '     * "all_except" : toute la série SAUF certains tomes ("il me manque le 21", "sauf le tome 7") -> mets les numéros exclus dans `excludedVolumes` (et leurs titres éventuels dans `excludedTitleHints`)',
    '     * "include_list" : une plage ou liste précise ("du 1 au 6", "tomes 1, 2 et 3") -> développe TOUS les numéros dans `includedVolumes` (ex. ["1","2","3","4","5","6"])',
    '   - `confidence`: "high" | "medium" | "low"',
    '',
    '2. `kind: "single_book"` — Pour un livre isolé (one-shot), une intégrale unique ("l’intégrale du roman Silo") ou un seul tome précis :',
    '   - `title`: titre du livre ou de l’intégrale (ex. "Silo", "Le Petit Prince")',
    '   - `series`: nom de la série si c’est une intégrale ou un tome d’une série (ex. "Silo")',
    '   - `volumeNumber`, `author`, `publisher`, `collection`, `mediaHint`, `isIntegral` (`true` si le texte dit "intégrale" ou "coffret"), `includedVolumes` si précisés',
    '   - `confidence`: "high" | "medium" | "low"',
    '',
    'EXEMPLES DE RÉFÉRENCE :',
    '- "J’ai la collection complète des Dune en roman, en collection Pocket, poche." + "J’ai l’intégrale du roman Silo." =>',
    '  [{"kind":"series_range","series":"Dune","publisher":"Pocket","collection":"Pocket","mediaHint":"Roman","selectionMode":"all","confidence":"high"},{"kind":"single_book","title":"Silo","series":"Silo","mediaHint":"Roman","isIntegral":true,"confidence":"high"}]',
    '- "J’ai tous les Astérix sauf le 21 Le Cadeau de César, et les Petit Spirou du 1 au 6." =>',
    '  [{"kind":"series_range","series":"Astérix","mediaHint":"BD","selectionMode":"all_except","excludedVolumes":["21"],"excludedTitleHints":[{"volume":"21","title":"Le Cadeau de César"}],"confidence":"high"},{"kind":"series_range","series":"Le Petit Spirou","mediaHint":"BD","selectionMode":"include_list","includedVolumes":["1","2","3","4","5","6"],"confidence":"high"}]',
    '',
    'RÈGLES FINALES :',
    '- Si l’utilisateur se corrige ("euh non pardon jusqu’au 5"), applique UNIQUEMENT l’état final corrigé.',
    '- Ne renvoie QUE le tableau JSON brut (sans bloc markdown).',
    '',
    'TEXTE DE L’UTILISATEUR :',
    transcript
  ].join('\n');
}

export function expandVolumeTokenList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (val: string) => {
    const clean = val.trim();
    if (!clean || seen.has(clean) || out.length >= 250) return;
    seen.add(clean);
    out.push(clean);
  };

  for (const item of raw) {
    const text = typeof item === 'number' ? String(item) : typeof item === 'string' ? item.trim() : '';
    if (!text) continue;

    // Développe les plages éventuelles ("1-6", "1 à 6", "1..6")
    const rangeMatch = text.match(/^(\d{1,3})\s*(?:-|–|—|\.\.|à|au|a|to)\s*(\d{1,3})$/i);
    if (rangeMatch) {
      const start = parseInt(rangeMatch[1], 10);
      const end = parseInt(rangeMatch[2], 10);
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 200) {
        for (let n = start; n <= end; n++) {
          push(String(n));
        }
        continue;
      }
    }

    // Supprime les préfixes courants ("tome 21", "n°6", "#3")
    const stripped = text.replace(/^(?:tome|t\.?|n°|num[ée]ro|vol\.?|#)\s*/i, '').trim();
    if (/^\d+(?:\.\d+)?$/.test(stripped)) {
      push(String(Number(stripped)));
    } else if (stripped.length > 0 && stripped.length <= 24) {
      push(stripped);
    }
  }

  return out;
}

const VALID_VOICE_MEDIA_HINTS = new Set<VoiceIntentMediaHint>([
  'BD',
  'Manga',
  'Comics',
  'Roman',
  'Jeunesse',
  'Essai',
  'Autre'
]);

function parseVoiceMediaHint(value: unknown): VoiceIntentMediaHint | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (VALID_VOICE_MEDIA_HINTS.has(trimmed as VoiceIntentMediaHint)) {
    return trimmed as VoiceIntentMediaHint;
  }
  const low = trimmed.toLowerCase();
  if (low.includes('bd') || low.includes('bande')) return 'BD';
  if (low.includes('manga')) return 'Manga';
  if (low.includes('comic')) return 'Comics';
  if (low.includes('roman') || low.includes('novel')) return 'Roman';
  if (low.includes('jeun')) return 'Jeunesse';
  if (low.includes('essai')) return 'Essai';
  return undefined;
}

export function normalizeVoiceEntries(raw: unknown): VoiceExtractedEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: VoiceExtractedEntry[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const kind = obj.kind === 'series_range' ? 'series_range' : obj.kind === 'single_book' ? 'single_book' : null;
    if (!kind) continue;

    const confRaw = typeof obj.confidence === 'string' ? obj.confidence.toLowerCase() : 'medium';
    const confidence: 'high' | 'medium' | 'low' =
      confRaw === 'high' || confRaw === 'low' ? confRaw : 'medium';
    const mediaHint = parseVoiceMediaHint(obj.mediaHint);
    const author = typeof obj.author === 'string' ? obj.author.trim().slice(0, 140) || undefined : undefined;
    const publisher = typeof obj.publisher === 'string' ? obj.publisher.trim().slice(0, 140) || undefined : undefined;
    const collection = typeof obj.collection === 'string' ? obj.collection.trim().slice(0, 140) || undefined : undefined;
    const notes = typeof obj.notes === 'string' ? obj.notes.trim().slice(0, 300) || undefined : undefined;
    const isIntegral = Boolean(obj.isIntegral);

    if (kind === 'series_range') {
      const series = (
        typeof obj.series === 'string' && obj.series.trim()
          ? obj.series.trim()
          : typeof obj.title === 'string'
            ? obj.title.trim()
            : ''
      ).slice(0, 180);
      if (!series) continue;

      const includedVolumes = expandVolumeTokenList(obj.includedVolumes);
      const excludedVolumes = expandVolumeTokenList(obj.excludedVolumes);
      const rawMode = typeof obj.selectionMode === 'string' ? obj.selectionMode : '';
      let selectionMode: VoiceSeriesSelectionMode =
        rawMode === 'all' || rawMode === 'all_except' || rawMode === 'include_list'
          ? rawMode
          : includedVolumes.length > 0
            ? 'include_list'
            : excludedVolumes.length > 0
              ? 'all_except'
              : 'all';

      if (selectionMode === 'all_except' && excludedVolumes.length === 0) {
        selectionMode = 'all';
      }

      const excludedTitleHints: VoiceExcludedTitleHint[] = [];
      if (Array.isArray(obj.excludedTitleHints)) {
        for (const h of obj.excludedTitleHints) {
          if (!h || typeof h !== 'object') continue;
          const ho = h as Record<string, unknown>;
          const title = typeof ho.title === 'string' ? ho.title.trim().slice(0, 180) : '';
          if (!title) continue;
          const volume =
            typeof ho.volume === 'string' || typeof ho.volume === 'number'
              ? String(ho.volume).trim().slice(0, 24) || undefined
              : undefined;
          excludedTitleHints.push({ volume, title });
        }
      }

      const candidate: VoiceExtractedEntry = {
        kind: 'series_range',
        series,
        ...(author ? { author } : {}),
        ...(publisher ? { publisher } : {}),
        ...(collection ? { collection } : {}),
        ...(mediaHint ? { mediaHint } : {}),
        selectionMode,
        ...(includedVolumes.length > 0 ? { includedVolumes } : {}),
        ...(excludedVolumes.length > 0 ? { excludedVolumes } : {}),
        ...(excludedTitleHints.length > 0 ? { excludedTitleHints } : {}),
        ...(isIntegral ? { isIntegral: true } : {}),
        ...(notes ? { notes } : {}),
        confidence
      };

      // Déduplication anti-bégaiement LLM : fusionne deux series_range identiques (même série + média + éditeur + collection distincte)
      const buildRangeDedupKey = (s: string, mh?: string, pub?: string, col?: string): string => {
        const normPub = (pub ?? '').trim().toLowerCase();
        const rawCol = (col ?? '').trim().toLowerCase();
        const distinctCol = rawCol && rawCol !== normPub ? rawCol : '';
        return `${s.toLowerCase()}|${mh ?? ''}|${normPub}|${distinctCol}`;
      };
      const dedupKey = buildRangeDedupKey(series, mediaHint, publisher, collection);
      const existing = out.find(
        (e) =>
          e.kind === 'series_range' &&
          buildRangeDedupKey(e.series, e.mediaHint, e.publisher, e.collection) === dedupKey
      );
      if (existing && existing.kind === 'series_range') {
        if (includedVolumes.length > 0) {
          existing.includedVolumes = Array.from(new Set([...(existing.includedVolumes ?? []), ...includedVolumes]));
        }
        if (excludedVolumes.length > 0) {
          existing.excludedVolumes = Array.from(new Set([...(existing.excludedVolumes ?? []), ...excludedVolumes]));
        }
        continue;
      }

      out.push(candidate);
    } else {
      const title = (
        typeof obj.title === 'string' && obj.title.trim()
          ? obj.title.trim()
          : typeof obj.series === 'string'
            ? obj.series.trim()
            : ''
      ).slice(0, 200);
      if (!title) continue;

      const series = typeof obj.series === 'string' ? obj.series.trim().slice(0, 180) || undefined : undefined;
      const volumeNumber =
        typeof obj.volumeNumber === 'string' || typeof obj.volumeNumber === 'number'
          ? String(obj.volumeNumber).trim().slice(0, 24) || undefined
          : undefined;
      const includedVolumes = expandVolumeTokenList(obj.includedVolumes);

      out.push({
        kind: 'single_book',
        title,
        ...(series ? { series } : {}),
        ...(volumeNumber ? { volumeNumber } : {}),
        ...(author ? { author } : {}),
        ...(publisher ? { publisher } : {}),
        ...(collection ? { collection } : {}),
        ...(mediaHint ? { mediaHint } : {}),
        ...(isIntegral ? { isIntegral: true } : {}),
        ...(includedVolumes.length > 0 ? { includedVolumes } : {}),
        ...(notes ? { notes } : {}),
        confidence
      });
    }

    if (out.length >= 60) break;
  }

  return out;
}

async function readGeminiSseTextStream(
  res: Response,
  onChunk?: (chunkText: string) => void
): Promise<string> {
  if (!res.body) {
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
    };
    const text = extractResponseJsonText(data);
    if (text && text !== '[]') {
      onChunk?.(text);
      return text;
    }
    return '';
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let fullText = '';

  const processEventBlock = (block: string) => {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    if (dataLines.length === 0) return;
    const rawJson = dataLines.join('\n');
    if (rawJson === '[DONE]') return;
    try {
      const parsed = JSON.parse(rawJson) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      };
      const parts = parsed.candidates?.[0]?.content?.parts ?? [];
      for (const p of parts) {
        if (!p.thought && typeof p.text === 'string' && p.text.length > 0) {
          fullText += p.text;
          onChunk?.(p.text);
        }
      }
    } catch {
      // ignore malformed partial frame
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sepIdx = buffer.search(/\r?\n\r?\n/);
    while (sepIdx >= 0) {
      const block = buffer.slice(0, sepIdx);
      buffer = buffer.slice(sepIdx).replace(/^\r?\n\r?\n/, '');
      processEventBlock(block);
      sepIdx = buffer.search(/\r?\n\r?\n/);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    processEventBlock(buffer);
  }

  return fullText.trim();
}

export function createGeminiConnector(apiKey: string, fetchImpl: typeof fetch = fetch): GeminiConnector {
  const cleanKey = (apiKey || '').trim();
  const sleepRetry = (ms: number): Promise<void> =>
    process.env.NODE_ENV === 'test' || process.env.VITEST === 'true'
      ? Promise.resolve()
      : new Promise((r) => setTimeout(r, ms));

  return {
    isConfigured(): boolean {
      return cleanKey.length > 0;
    },

    async extractBooksFromImage(input): Promise<GeminiExtractedBookHint[]> {
      if (!cleanKey) {
        throw new Error('Clé serveur GEMINI_API_KEY non configurée.');
      }

      const payload = extractBase64Payload(input.imageDataUrl);
      if (!payload) {
        throw new Error('Format image data URL invalide.');
      }

      const effectiveMode: 'auto' | 'shelf' | 'cover' = input.mode ?? 'auto';
      let lastStatus = 0;
      let lastErrorText = '';

      for (let round = 1; round <= 2; round++) {
        if (round > 1) {
          await sleepRetry(1500);
        }

        for (const modelId of PREFERRED_GEMINI_MODELS) {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(cleanKey)}`;
          try {
            let res = await fetchImpl(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: buildRequestBody({ modelId, mode: effectiveMode, payload, enhanced: true }),
              signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS)
            });

            // Repli de compatibilité automatique si un modèle rejette un paramètre Vision HD / Thinking / Schema (HTTP 400)
            if (res.status === 400) {
              res = await fetchImpl(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: buildRequestBody({ modelId, mode: effectiveMode, payload, enhanced: false }),
                signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS)
              });
            }

            if (res.ok) {
              const data = (await res.json()) as {
                candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
              };
              const rawText = extractResponseJsonText(data);
              const parsed = parseGeminiJsonArray(rawText);
              return normalizeHints(parsed, effectiveMode);
            }

            lastStatus = res.status;
            lastErrorText = (await res.text().catch(() => '')).slice(0, 200);

            if (res.status === 404 || res.status === 429 || res.status === 503 || res.status >= 500) {
              continue;
            }
            throw new Error(formatFriendlyGeminiError(res.status, lastErrorText, "d'analyse photo"));
          } catch (err) {
            if (err instanceof Error && err.message.startsWith('Accès au service IA')) {
              throw err;
            }
            lastErrorText = err instanceof Error ? err.message : 'Erreur réseau';
          }
        }
      }

      throw new Error(formatFriendlyGeminiError(lastStatus, lastErrorText, "d'analyse photo"));
    },

    async transcribeVoiceAudio(input): Promise<string> {
      if (!cleanKey) {
        throw new Error('Clé serveur GEMINI_API_KEY non configurée.');
      }

      const payload = extractAudioBase64Payload(input.audioDataUrl, input.mimeType);
      if (!payload) {
        throw new Error('Format audio data URL invalide.');
      }

      const startedAt = Date.now();
      let firstChunkMs: number | null = null;
      const attempts: GeminiAttemptTrace[] = [];

      const buildTranscribeBody = (modelId: string, withNoThinking: boolean): string => {
        const generationConfig: Record<string, unknown> = {
          temperature: 0.1
        };
        if (withNoThinking) {
          // Coupe explicitement le thinking : Gemini 3 (`thinkingLevel: 'minimal'`) ET Gemini 2.5 Flash (`thinkingBudget: 0`),
          // sinon `gemini-flash-latest` (2.5 Flash) active le dynamic thinking par défaut et ralentit de 5–10 s !
          generationConfig.thinkingConfig = isGemini3Model(modelId)
            ? { thinkingLevel: 'minimal' }
            : { thinkingBudget: 0 };
        }
        return JSON.stringify({
          contents: [
            {
              parts: [
                { inline_data: { mime_type: payload.mimeType, data: payload.data } },
                { text: buildVoiceTranscribePrompt() }
              ]
            }
          ],
          generationConfig
        });
      };

      const useStream = typeof input.onChunk === 'function';
      const trackedOnChunk = useStream
        ? (chunkText: string) => {
            if (firstChunkMs === null && chunkText.length > 0) {
              firstChunkMs = Date.now() - startedAt;
            }
            input.onChunk?.(chunkText);
          }
        : undefined;

      let lastStatus = 0;
      let lastErrorText = '';

      for (const modelId of PREFERRED_VOICE_TRANSCRIBE_MODELS) {
        const endpoint = useStream ? 'streamGenerateContent?alt=sse&' : 'generateContent?';
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:${endpoint}key=${encodeURIComponent(cleanKey)}`;
        let attemptStart = Date.now();

        try {
          let enhancedUsed = true;
          let res = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: buildTranscribeBody(modelId, true),
            signal: AbortSignal.timeout(VOICE_TRANSCRIBE_ATTEMPT_TIMEOUT_MS)
          });

          if (res.status === 400) {
            const err400 = (await res.text().catch(() => '')).slice(0, 180);
            attempts.push({
              modelId,
              enhanced: true,
              status: 400,
              durationMs: Date.now() - attemptStart,
              error: err400
            });
            attemptStart = Date.now();
            enhancedUsed = false;
            res = await fetchImpl(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: buildTranscribeBody(modelId, false),
              signal: AbortSignal.timeout(VOICE_TRANSCRIBE_ATTEMPT_TIMEOUT_MS)
            });
          }

          if (res.ok) {
            const contentType = (res.headers.get('content-type') || '').toLowerCase();
            let transcript = '';
            if (useStream && contentType.includes('text/event-stream')) {
              transcript = await readGeminiSseTextStream(res, trackedOnChunk);
            } else {
              const data = (await res.json()) as {
                candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
              };
              const text = extractResponseJsonText(data);
              transcript = text === '[]' ? '' : text.trim();
              if (transcript && trackedOnChunk) {
                trackedOnChunk(transcript);
              }
            }
            attempts.push({
              modelId,
              enhanced: enhancedUsed,
              status: res.status,
              durationMs: Date.now() - attemptStart
            });
            input.onDiagnostics?.({
              operation: 'transcribe',
              modelUsed: modelId,
              durationMs: Date.now() - startedAt,
              firstChunkMs,
              rawOutput: transcript,
              attempts
            });
            return transcript;
          }

          lastStatus = res.status;
          lastErrorText = (await res.text().catch(() => '')).slice(0, 200);
          attempts.push({
            modelId,
            enhanced: enhancedUsed,
            status: res.status,
            durationMs: Date.now() - attemptStart,
            error: lastErrorText
          });
          if (res.status === 404 || res.status === 429 || res.status === 503 || res.status >= 500) {
            continue;
          }
          input.onDiagnostics?.({
            operation: 'transcribe',
            modelUsed: null,
            durationMs: Date.now() - startedAt,
            firstChunkMs,
            rawOutput: '',
            attempts
          });
          throw new Error(formatFriendlyGeminiError(res.status, lastErrorText, 'de transcription vocale'));
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('Accès au service IA')) {
            throw err;
          }
          lastErrorText = err instanceof Error ? err.message : 'Erreur réseau';
          attempts.push({
            modelId,
            enhanced: true,
            status: 0,
            durationMs: Date.now() - attemptStart,
            error: lastErrorText.slice(0, 200)
          });
        }
      }

      input.onDiagnostics?.({
        operation: 'transcribe',
        modelUsed: null,
        durationMs: Date.now() - startedAt,
        firstChunkMs,
        rawOutput: '',
        attempts
      });
      throw new Error(formatFriendlyGeminiError(lastStatus, lastErrorText, 'de transcription vocale'));
    },

    async extractVoiceIntentsFromText(input): Promise<VoiceExtractedEntry[]> {
      if (!cleanKey) {
        throw new Error('Clé serveur GEMINI_API_KEY non configurée.');
      }

      const transcript = (input.transcript || '').trim();
      if (!transcript) return [];

      const startedAt = Date.now();
      const attempts: GeminiAttemptTrace[] = [];

      const buildIntentsBody = (modelId: string, enhanced: boolean): string => {
        const generationConfig: Record<string, unknown> = {
          responseMimeType: 'application/json',
          temperature: 0.1
        };
        if (enhanced) {
          generationConfig.responseSchema = VOICE_INTENTS_RESPONSE_SCHEMA;
          generationConfig.thinkingConfig = isGemini3Model(modelId)
            ? { thinkingLevel: 'low' }
            : { thinkingBudget: 0 };
        }
        return JSON.stringify({
          contents: [
            {
              parts: [{ text: buildVoiceIntentsPrompt(transcript) }]
            }
          ],
          generationConfig
        });
      };

      let lastStatus = 0;
      let lastErrorText = '';

      for (let round = 1; round <= 2; round++) {
        if (round > 1) {
          await sleepRetry(1200);
        }

        for (const modelId of PREFERRED_GEMINI_MODELS) {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(cleanKey)}`;
          try {
            let attemptStart = Date.now();
            let enhancedUsed = true;
            let res = await fetchImpl(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: buildIntentsBody(modelId, true),
              signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS)
            });

            if (res.status === 400) {
              const err400 = (await res.text().catch(() => '')).slice(0, 180);
              attempts.push({
                modelId,
                enhanced: true,
                status: 400,
                durationMs: Date.now() - attemptStart,
                error: err400
              });
              attemptStart = Date.now();
              enhancedUsed = false;
              res = await fetchImpl(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: buildIntentsBody(modelId, false),
                signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS)
              });
            }

            if (res.ok) {
              const data = (await res.json()) as {
                candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
              };
              const rawText = extractResponseJsonText(data);
              const parsed = parseGeminiJsonArray(rawText);
              const normalized = normalizeVoiceEntries(parsed);
              attempts.push({
                modelId,
                enhanced: enhancedUsed,
                status: res.status,
                durationMs: Date.now() - attemptStart
              });
              input.onDiagnostics?.({
                operation: 'extract_intents',
                modelUsed: modelId,
                durationMs: Date.now() - startedAt,
                rawOutput: rawText,
                attempts
              });
              return normalized;
            }

            lastStatus = res.status;
            lastErrorText = (await res.text().catch(() => '')).slice(0, 200);
            attempts.push({
              modelId,
              enhanced: enhancedUsed,
              status: res.status,
              durationMs: Date.now() - attemptStart,
              error: lastErrorText
            });
            if (res.status === 404 || res.status === 429 || res.status === 503 || res.status >= 500) {
              continue;
            }
            input.onDiagnostics?.({
              operation: 'extract_intents',
              modelUsed: null,
              durationMs: Date.now() - startedAt,
              rawOutput: '',
              attempts
            });
            throw new Error(formatFriendlyGeminiError(res.status, lastErrorText, "d'analyse vocale"));
          } catch (err) {
            if (err instanceof Error && err.message.startsWith('Accès au service IA')) {
              throw err;
            }
            lastErrorText = err instanceof Error ? err.message : 'Erreur réseau';
            attempts.push({
              modelId,
              enhanced: true,
              status: 0,
              durationMs: 0,
              error: lastErrorText.slice(0, 200)
            });
          }
        }
      }

      input.onDiagnostics?.({
        operation: 'extract_intents',
        modelUsed: null,
        durationMs: Date.now() - startedAt,
        rawOutput: '',
        attempts
      });
      throw new Error(formatFriendlyGeminiError(lastStatus, lastErrorText, "d'analyse vocale"));
    },

    async rewriteMissingBooksForCatalogSearch(input): Promise<GeminiCatalogRewriteSuggestion[]> {
      if (!cleanKey) {
        throw new Error('Clé serveur GEMINI_API_KEY non configurée.');
      }
      const items = (input.items ?? []).slice(0, 8);
      if (items.length === 0) return [];

      const startedAt = Date.now();
      const attempts: GeminiAttemptTrace[] = [];

      const compactInput = items.map((it) => ({
        rowNumber: it.rowNumber,
        ...(it.series ? { series: it.series } : {}),
        ...(it.volumeNumber ? { volumeNumber: it.volumeNumber } : {}),
        ...(it.title ? { title: it.title } : {}),
        ...(it.author ? { author: it.author } : {}),
        ...(it.publisher ? { publisher: it.publisher } : {}),
        ...(it.publishYear ? { publishYear: it.publishYear } : {})
      }));

      const prompt = [
        'Tu es un bibliothécaire expert en bandes dessinées, mangas, comics et livres francophones.',
        'Ces lignes proviennent d’un fichier personnel (Excel/CSV) qui n’a pas trouvé de correspondance automatique dans les catalogues (BnF, SUDOC, Google Books, Open Library) à cause de fautes d’orthographe, abréviations, articles déplacés ("(Les)"), parenthèses parasites ("(Livre 2/2)"), noms de série imprécis ou éditeurs écorchés.',
        '',
        'TA MISSION (PASSE 1 — DÉSÀMBIGUÏSATION & NORMALISATION UNIQUEMENT) :',
        '- N’INVENTE JAMAIS d’ISBN et ne mets JAMAIS d’ISBN dans ta réponse.',
        '- Corrige les fautes d’orthographe, accents, articles inversés et abréviations de série, titre, auteur et éditeur en gardant STRICTEMENT le même ouvrage et le même numéro de tome.',
        '- Retire les suffixes parasites du titre (ex. "(Livre 2/2)", "(1)", "Edition : 2025").',
        '- Si le champ `series` contient en réalité un nom d’auteur ou un faux nom de série (ex. "B.Clavel" ou "Jack Blues" pour "Airblues 1947"), corrige `cleanSeries`, `cleanTitle` et `cleanAuthor` vers les libellés officiels francophones.',
        '- Propose 1 à 3 requêtes textuelles courtes et ciblées (`searchQueries`, 2 à 6 mots, sans ponctuation superflue) optimales pour retrouver la notice exacte à la BnF / Google Books / Inventaire.io.',
        '- Ne remplace JAMAIS un tome par un autre tome de la même série. En cas de doute, conserve le texte d’origine simplement nettoyé.',
        '',
        'FORMAT JSON STRICT OBLIGATOIRE (un tableau JSON brut contenant un objet par `rowNumber`) :',
        '[{"rowNumber":42,"cleanSeries":"Largo Winch","cleanVolumeNumber":"24","cleanTitle":"Le Centile d\'or","cleanAuthor":"Philippe Francq, Éric Giacometti","cleanPublisher":"Dupuis","searchQueries":["Largo Winch Le Centile d\'or","Le Centile d\'or Francq"],"reason":"Correction faute centille -> Centile"}]',
        '',
        'OUVRAGES À NORMALISER :',
        JSON.stringify(compactInput)
      ].join('\n');

      const requestBody = JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0
        }
      });

      const validRowNumbers = new Set(items.map((it) => it.rowNumber));

      const normalizeSuggestions = (raw: unknown): GeminiCatalogRewriteSuggestion[] => {
        if (!Array.isArray(raw)) return [];
        const byRow = new Map<number, GeminiCatalogRewriteSuggestion>();
        for (const entry of raw) {
          if (!entry || typeof entry !== 'object') continue;
          const obj = entry as Record<string, unknown>;
          const rowNumber = typeof obj.rowNumber === 'number' ? Math.round(obj.rowNumber) : Number(obj.rowNumber);
          if (!Number.isFinite(rowNumber) || !validRowNumbers.has(rowNumber)) continue;
          const cleanStr = (v: unknown, maxLen: number): string | null =>
            typeof v === 'string' && v.trim().length > 0 ? v.trim().slice(0, maxLen) : null;
          const searchQueries = Array.isArray(obj.searchQueries)
            ? Array.from(
                new Set(
                  obj.searchQueries
                    .filter((q): q is string => typeof q === 'string' && q.trim().length >= 3)
                    .map((q) => q.replace(/\b97[89][\d-\s]{10,15}\b/g, '').trim().slice(0, 140))
                    .filter((q) => q.length >= 3)
                )
              ).slice(0, 3)
            : [];
          byRow.set(rowNumber, {
            rowNumber,
            cleanTitle: cleanStr(obj.cleanTitle, 220),
            cleanSeries: cleanStr(obj.cleanSeries, 180),
            cleanVolumeNumber: cleanStr(obj.cleanVolumeNumber, 30),
            cleanAuthor: cleanStr(obj.cleanAuthor, 180),
            cleanPublisher: cleanStr(obj.cleanPublisher, 140),
            searchQueries,
            reason: cleanStr(obj.reason, 160)
          });
        }
        return items.map(
          (it) =>
            byRow.get(it.rowNumber) ?? {
              rowNumber: it.rowNumber,
              cleanTitle: it.title ?? null,
              cleanSeries: it.series ?? null,
              cleanVolumeNumber: it.volumeNumber ?? null,
              cleanAuthor: it.author ?? null,
              cleanPublisher: it.publisher ?? null,
              searchQueries: [],
              reason: null
            }
        );
      };

      let lastStatus = 0;
      let lastErrorText = '';

      for (const modelId of PREFERRED_AI_REWRITE_MODELS) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(cleanKey)}`;
        const attemptStart = Date.now();
        try {
          const res = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: requestBody,
            signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS)
          });

          if (res.ok) {
            const data = (await res.json()) as {
              candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
            };
            const rawText = extractResponseJsonText(data);
            const parsed = parseGeminiJsonArray(rawText);
            const suggestions = normalizeSuggestions(parsed);

            attempts.push({
              modelId,
              enhanced: false,
              status: res.status,
              durationMs: Date.now() - attemptStart
            });
            input.onDiagnostics?.({
              modelUsed: modelId,
              durationMs: Date.now() - startedAt,
              rawOutput: rawText.slice(0, 4000),
              attempts
            });
            return suggestions;
          }

          lastStatus = res.status;
          lastErrorText = (await res.text().catch(() => '')).slice(0, 300);
          attempts.push({
            modelId,
            enhanced: false,
            status: res.status,
            durationMs: Date.now() - attemptStart,
            error: lastErrorText
          });
          if (res.status === 404 || res.status === 429 || res.status === 503 || res.status >= 500) {
            continue;
          }
          input.onDiagnostics?.({
            modelUsed: null,
            durationMs: Date.now() - startedAt,
            rawOutput: '',
            attempts
          });
          throw new Error(formatFriendlyGeminiError(res.status, lastErrorText, 'de normalisation IA'));
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('Accès au service IA')) {
            throw err;
          }
          lastErrorText = err instanceof Error ? err.message : 'Erreur réseau';
          attempts.push({
            modelId,
            enhanced: false,
            status: 0,
            durationMs: Date.now() - attemptStart,
            error: lastErrorText.slice(0, 200)
          });
        }
      }

      input.onDiagnostics?.({
        modelUsed: null,
        durationMs: Date.now() - startedAt,
        rawOutput: '',
        attempts
      });
      throw new Error(formatFriendlyGeminiError(lastStatus, lastErrorText, 'de normalisation IA'));
    },

    async lookupMissingIsbnsWithWebSearch(input): Promise<GeminiWebIsbnMatch[]> {
      if (!cleanKey) {
        throw new Error('Clé serveur GEMINI_API_KEY non configurée.');
      }
      const items = (input.items ?? []).slice(0, 8);
      if (items.length === 0) return [];

      const startedAt = Date.now();
      const attempts: GeminiAttemptTrace[] = [];

      const compactInput = items.map((it) => ({
        rowNumber: it.rowNumber,
        ...(it.series ? { series: it.series } : {}),
        ...(it.volumeNumber ? { volumeNumber: it.volumeNumber } : {}),
        ...(it.title ? { title: it.title } : {}),
        ...(it.author ? { author: it.author } : {}),
        ...(it.publisher ? { publisher: it.publisher } : {}),
        ...(it.publishYear ? { publishYear: it.publishYear } : {})
      }));

      const prompt = [
        'Tu es un bibliothécaire expert en bandes dessinées, mangas, comics et livres francophones.',
        'Pour chaque livre de la liste JSON ci-dessous, tu DOIS utiliser systématiquement l’outil Google Search (`google_search`) pour trouver son véritable ISBN-13 (ou ISBN-10) d’édition francophone sur des fiches réelles (BnF, Bedetheque, Babelio, BDGest, Fnac, Decitre, Amazon.fr, Place des Libraires, sites éditeurs).',
        '',
        'RÈGLES STRICTES ANTI-HALLUCINATION :',
        '- N’INVENTE JAMAIS un ISBN de mémoire et ne devine JAMAIS un chiffre.',
        '- Ne renvoie un `isbn13` QUE si tu as lu cet ISBN noir sur blanc dans un résultat Google Search correspondant à CET ouvrage précis (même titre/série, bon numéro de tome, mêmes auteurs).',
        '- Ne confonds JAMAIS deux tomes différents d’une même série, ni une intégrale avec un tome unitaire.',
        '- Privilégie l’édition francophone (ISBN commençant par 9782 ou 97910 si disponible).',
        '- Si aucun ISBN fiable n’apparaît dans les résultats de recherche pour une ligne, renvoie OBLIGATOIREMENT `"isbn13": null` et `"confidence": "low"`.',
        '',
        'FORMAT DE RÉPONSE OBLIGATOIRE :',
        'Renvoie UNIQUEMENT un tableau JSON brut (aucun texte avant ou après, aucun commentaire) contenant exactement un objet par `rowNumber` reçu :',
        '[{"rowNumber":159,"isbn13":"9782878811728","foundTitle":"Mais où est donc Astérix ?","foundSeries":"Astérix","foundAuthors":["Albert Uderzo"],"sourceUrl":"https://...","confidence":"high"}]',
        '',
        'OUVRAGES À RECHERCHER :',
        JSON.stringify(compactInput)
      ].join('\n');

      const requestBody = JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        tools: [{ google_search: {} }],
        generationConfig: {
          temperature: 0
        }
      });

      const validRowNumbers = new Set(items.map((it) => it.rowNumber));

      const normalizeMatches = (raw: unknown): GeminiWebIsbnMatch[] => {
        if (!Array.isArray(raw)) return [];
        const byRow = new Map<number, GeminiWebIsbnMatch>();
        for (const entry of raw) {
          if (!entry || typeof entry !== 'object') continue;
          const obj = entry as Record<string, unknown>;
          const rowNumber = typeof obj.rowNumber === 'number' ? Math.round(obj.rowNumber) : Number(obj.rowNumber);
          if (!Number.isFinite(rowNumber) || !validRowNumbers.has(rowNumber)) continue;
          const rawIsbn =
            typeof obj.isbn13 === 'string'
              ? obj.isbn13
              : typeof obj.isbn === 'string'
                ? obj.isbn
                : '';
          // Verrou 1 immédiat : conversion ISBN-10 -> ISBN-13 + contrôle strict clé EAN-13
          const validIsbn13 = rawIsbn ? isbnUtil.normalizeToIsbn13(rawIsbn) : null;
          const strictBookIsbn = validIsbn13 && isbnUtil.isValidBookBarcode(validIsbn13) ? validIsbn13 : null;
          const confidence: 'high' | 'medium' | 'low' =
            obj.confidence === 'high' || obj.confidence === 'medium' || obj.confidence === 'low'
              ? obj.confidence
              : strictBookIsbn
                ? 'medium'
                : 'low';
          const foundAuthors = Array.isArray(obj.foundAuthors)
            ? obj.foundAuthors
                .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
                .map((a) => a.trim().slice(0, 120))
                .slice(0, 8)
            : [];
          const sourceUrl =
            typeof obj.sourceUrl === 'string' && /^https?:\/\//i.test(obj.sourceUrl.trim())
              ? obj.sourceUrl.trim().slice(0, 500)
              : null;
          byRow.set(rowNumber, {
            rowNumber,
            isbn13: strictBookIsbn,
            foundTitle: typeof obj.foundTitle === 'string' ? obj.foundTitle.trim().slice(0, 250) || null : null,
            foundSeries: typeof obj.foundSeries === 'string' ? obj.foundSeries.trim().slice(0, 180) || null : null,
            foundAuthors,
            sourceUrl,
            confidence: strictBookIsbn ? confidence : 'low'
          });
        }
        return items.map(
          (it) =>
            byRow.get(it.rowNumber) ?? {
              rowNumber: it.rowNumber,
              isbn13: null,
              foundTitle: null,
              foundSeries: null,
              foundAuthors: [],
              sourceUrl: null,
              confidence: 'low'
            }
        );
      };

      let lastStatus = 0;
      let lastErrorText = '';

      for (const modelId of PREFERRED_WEB_SEARCH_MODELS) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(cleanKey)}`;
        const attemptStart = Date.now();
        try {
          const res = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: requestBody,
            signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS)
          });

          if (res.ok) {
            const data = (await res.json()) as {
              candidates?: Array<{
                content?: { parts?: Array<{ text?: string; thought?: boolean }> };
                groundingMetadata?: {
                  webSearchQueries?: string[];
                  groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
                };
              }>;
            };
            const rawText = extractResponseJsonText(data);
            const parsed = parseGeminiJsonArray(rawText);
            const matches = normalizeMatches(parsed);
            const gm = data.candidates?.[0]?.groundingMetadata;
            const webSearchQueries = Array.isArray(gm?.webSearchQueries)
              ? gm.webSearchQueries.filter((q): q is string => typeof q === 'string').slice(0, 20)
              : [];
            const groundingUrls = Array.isArray(gm?.groundingChunks)
              ? gm.groundingChunks
                  .map((c) => c?.web?.uri)
                  .filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u))
                  .slice(0, 20)
              : [];

            attempts.push({
              modelId,
              enhanced: true,
              status: res.status,
              durationMs: Date.now() - attemptStart
            });
            input.onDiagnostics?.({
              modelUsed: modelId,
              durationMs: Date.now() - startedAt,
              webSearchQueries,
              groundingUrls,
              rawOutput: rawText.slice(0, 4000),
              attempts
            });
            return matches;
          }

          lastStatus = res.status;
          lastErrorText = (await res.text().catch(() => '')).slice(0, 300);
          attempts.push({
            modelId,
            enhanced: true,
            status: res.status,
            durationMs: Date.now() - attemptStart,
            error: lastErrorText
          });
          // 400 peut signifier que ce modèle ne supporte pas google_search -> on tente le modèle suivant
          if (res.status === 400 || res.status === 404 || res.status === 429 || res.status === 503 || res.status >= 500) {
            continue;
          }
          input.onDiagnostics?.({
            modelUsed: null,
            durationMs: Date.now() - startedAt,
            webSearchQueries: [],
            groundingUrls: [],
            rawOutput: '',
            attempts
          });
          throw new Error(formatFriendlyGeminiError(res.status, lastErrorText, 'de recherche web IA'));
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('Accès au service IA')) {
            throw err;
          }
          lastErrorText = err instanceof Error ? err.message : 'Erreur réseau';
          attempts.push({
            modelId,
            enhanced: true,
            status: 0,
            durationMs: Date.now() - attemptStart,
            error: lastErrorText.slice(0, 200)
          });
        }
      }

      input.onDiagnostics?.({
        modelUsed: null,
        durationMs: Date.now() - startedAt,
        webSearchQueries: [],
        groundingUrls: [],
        rawOutput: '',
        attempts
      });

      const allQuotaOrUnsupported =
        attempts.length > 0 &&
        attempts.every((a) => a.status === 429 || a.status === 400 || a.status === 404);
      if (allQuotaOrUnsupported) {
        throw new GeminiSearchGroundingUnavailableError(
          formatFriendlyGeminiError(lastStatus || 429, lastErrorText, 'de recherche web IA'),
          attempts
        );
      }
      throw new Error(formatFriendlyGeminiError(lastStatus, lastErrorText, 'de recherche web IA'));
    }
  };
}

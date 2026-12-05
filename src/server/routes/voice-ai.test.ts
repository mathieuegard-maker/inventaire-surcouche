// src/server/routes/voice-ai.test.ts
// Tests unitaires et d'intégration SQLite :memory: pour la Dictée vocale IA (v2.14.0) :
// - Parsing audio / plages / intentions Gemini + streaming SSE + cascade 429
// - Flux complet 2 temps (Transcription SSE -> Relecture -> Analyse -> Arbitrage pastilles -> Commit)
// - Crédit IA unique par session (audio + suite vocale + analyse)
// - Manquants simplement décochés (`all_except`) & isolation stricte par foyer

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { loadServerConfig } from '../config';
import {
  createGeminiConnector,
  expandVolumeTokenList,
  extractAudioBase64Payload,
  normalizeVoiceEntries,
  PREFERRED_VOICE_TRANSCRIBE_MODELS,
  type GeminiConnector
} from '../connectors/gemini.connector';
import type { BibliographicConnectors } from '../connectors/types';
import { applySqlMigrations } from '../db/migrator';
import { SqliteDatabaseAdapter } from '../db/sqlite.adapter';
import { CatalogRepository } from '../repositories/catalog.repo';
import { computeSelectedVolumesForOption } from '../services/voice-ai.service';
import { noopCoverFetch } from '../test-helpers';
import type { VoiceJobResultPayload, VoiceResolvedBookItem, VoiceResolvedSeriesItem } from '../../shared/types/domain.types';

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') || '';
  const m = raw.match(/biblio_session=([^;]+)/);
  if (!m) throw new Error('Cookie manquant');
  return `biblio_session=${m[1]}`;
}

function makeFakeAudioDataUrl(mime = 'audio/webm;codecs=opus'): string {
  const payload = Buffer.from('fake-opus-voice-bytes-for-test-only').toString('base64');
  return `data:${mime};base64,${payload}`;
}

describe('Dictée vocale IA — Helpers purs & Connecteur Gemini Audio', () => {
  it('extrait proprement un data URL audio (y compris ;codecs=opus et audio/x-m4a)', () => {
    const webm = extractAudioBase64Payload(makeFakeAudioDataUrl('audio/webm;codecs=opus'));
    expect(webm?.mimeType).toBe('audio/webm');
    expect(webm?.data.length).toBeGreaterThan(10);

    const m4a = extractAudioBase64Payload(makeFakeAudioDataUrl('audio/x-m4a'));
    expect(m4a?.mimeType).toBe('audio/mp4');

    expect(extractAudioBase64Payload('data:image/png;base64,AAAA')).toBeNull();
  });

  it('développe les plages de tomes et normalise les intentions vocales', () => {
    expect(expandVolumeTokenList(['1-6'])).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(expandVolumeTokenList(['tome 1', 'n°2', '3 à 5'])).toEqual(['1', '2', '3', '4', '5']);

    const entries = normalizeVoiceEntries([
      {
        kind: 'series_range',
        series: 'Astérix',
        mediaHint: 'BD',
        selectionMode: 'all_except',
        excludedVolumes: ['tome 21'],
        excludedTitleHints: [{ volume: '21', title: 'Le Cadeau de César' }],
        confidence: 'high'
      },
      {
        kind: 'series_range',
        series: 'Le Petit Spirou',
        mediaHint: 'BD',
        selectionMode: 'include_list',
        includedVolumes: ['1 à 6'],
        confidence: 'high'
      },
      {
        kind: 'single_book',
        title: 'Le Petit Prince',
        author: 'Antoine de Saint-Exupéry',
        mediaHint: 'Roman',
        confidence: 'high'
      }
    ]);

    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      kind: 'series_range',
      series: 'Astérix',
      selectionMode: 'all_except',
      excludedVolumes: ['21']
    });
    expect(entries[1]).toMatchObject({
      kind: 'series_range',
      series: 'Le Petit Spirou',
      selectionMode: 'include_list',
      includedVolumes: ['1', '2', '3', '4', '5', '6']
    });
    expect(entries[2]).toMatchObject({
      kind: 'single_book',
      title: 'Le Petit Prince',
      mediaHint: 'Roman'
    });
  });

  it('calcule les pastilles cochées (manquants simplement décochés par numéro ou titre)', () => {
    const option = {
      id: 'local:ser_asterix',
      canonicalName: 'Astérix',
      mediaFamily: 'graphic' as const,
      authors: ['René Goscinny', 'Albert Uderzo'],
      volumes: [
        { volumeNumber: 1, volumeLabel: '1', title: 'Astérix le Gaulois', alreadyStatus: 'none' as const, source: 'local' as const },
        { volumeNumber: 2, volumeLabel: '2', title: 'La Serpe d’or', alreadyStatus: 'none' as const, source: 'local' as const },
        { volumeNumber: 21, volumeLabel: '21', title: 'Le Cadeau de César', alreadyStatus: 'none' as const, source: 'local' as const },
        { volumeNumber: 22, volumeLabel: '22', title: 'La Grande Traversée', alreadyStatus: 'none' as const, source: 'local' as const }
      ],
      source: 'local' as const
    };

    const selected = computeSelectedVolumesForOption(option, {
      kind: 'series_range',
      series: 'Astérix',
      selectionMode: 'all_except',
      excludedVolumes: ['21'],
      excludedTitleHints: [{ volume: '21', title: 'Le Cadeau de César' }],
      confidence: 'high'
    });
    expect(selected).toEqual(['1', '2', '22']);
  });

  it('streame la transcription audio SSE, coupe thinkingBudget sur Gemini 2.5 Flash et bascule en cas de HTTP 429', async () => {
    const calledModels: string[] = [];
    const sentBodies: Array<Record<string, unknown>> = [];
    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const modelMatch = url.match(/models\/([^:]+):/);
      if (modelMatch) calledModels.push(decodeURIComponent(modelMatch[1]));
      if (typeof init?.body === 'string') {
        sentBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }

      // 1er modèle en 429 -> doit basculer sur le 2e
      if (calledModels.length === 1) {
        return new Response('RESOURCE_EXHAUSTED', { status: 429 });
      }

      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'J’ai tous les Astérix ' }] } }] })}\n\n`
            )
          );
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'sauf le tome 21.' }] } }] })}\n\n`
            )
          );
          controller.close();
        }
      });

      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
      });
    };

    const gemini = createGeminiConnector('fake-key', mockFetch as typeof fetch);
    const chunks: string[] = [];
    let capturedModel: string | null = null;
    const transcript = await gemini.transcribeVoiceAudio!({
      audioDataUrl: makeFakeAudioDataUrl(),
      mimeType: 'audio/webm;codecs=opus',
      onChunk: (txt) => chunks.push(txt),
      onDiagnostics: (d) => {
        capturedModel = d.modelUsed;
      }
    });

    expect(calledModels).toEqual([
      PREFERRED_VOICE_TRANSCRIBE_MODELS[0],
      PREFERRED_VOICE_TRANSCRIBE_MODELS[1]
    ]);
    // Vérifie que `gemini-3-flash-preview` est en tête avec `thinkingLevel: 'minimal'`
    expect(PREFERRED_VOICE_TRANSCRIBE_MODELS[0]).toBe('gemini-3-flash-preview');
    const firstGenCfg = sentBodies[0]?.generationConfig as
      | { thinkingConfig?: { thinkingLevel?: string; thinkingBudget?: number } }
      | undefined;
    expect(firstGenCfg?.thinkingConfig?.thinkingLevel).toBe('minimal');
    expect(capturedModel).toBe(PREFERRED_VOICE_TRANSCRIBE_MODELS[1]);
    expect(chunks).toEqual(['J’ai tous les Astérix ', 'sauf le tome 21.']);
    expect(transcript).toBe('J’ai tous les Astérix sauf le tome 21.');
  });

  it('déduplique les séries bégayées, conserve publisher/collection et écarte les entrées audiobook', () => {
    const entries = normalizeVoiceEntries([
      {
        kind: 'series_range',
        series: 'Dune',
        publisher: 'Pocket',
        collection: 'Pocket',
        mediaHint: 'Roman',
        selectionMode: 'all',
        confidence: 'high'
      },
      {
        kind: 'series_range',
        series: 'Dune',
        publisher: 'Pocket',
        mediaHint: 'Roman',
        selectionMode: 'all',
        confidence: 'high'
      },
      {
        kind: 'single_book',
        title: 'Silo',
        series: 'Silo',
        mediaHint: 'Roman',
        isIntegral: true,
        confidence: 'high'
      }
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ kind: 'series_range', series: 'Dune', publisher: 'Pocket', mediaHint: 'Roman' });
    expect(entries[1]).toMatchObject({ kind: 'single_book', title: 'Silo', isIntegral: true });

    const selected = computeSelectedVolumesForOption(
      {
        id: 'wd:Q6095696',
        canonicalName: 'Dune',
        mediaFamily: 'prose',
        authors: ['Frank Herbert'],
        volumes: [
          { volumeNumber: 1, volumeLabel: '1', title: 'Dune', alreadyStatus: 'none', source: 'wikidata' },
          { volumeNumber: 2, volumeLabel: '2', title: 'Le Messie de Dune', alreadyStatus: 'none', source: 'wikidata' },
          { volumeNumber: null, volumeLabel: 'Dune audiobook series', title: 'Dune audiobook series', alreadyStatus: 'none', source: 'wikidata' }
        ],
        source: 'wikidata'
      },
      { kind: 'series_range', series: 'Dune', selectionMode: 'all', confidence: 'high' }
    );
    expect(selected).toEqual(['1', '2']);
  });
});

describe('Dictée vocale IA — Intégration API complète (SQLite :memory:)', () => {
  let db: SqliteDatabaseAdapter;
  let tmpCoversDir: string;
  let appCtx: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, path.resolve(process.cwd(), 'migrations'));
    tmpCoversDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-voice-test-'));

    const mockGemini: GeminiConnector = {
      isConfigured: () => true,
      async extractBooksFromImage() {
        return [];
      },
      async transcribeVoiceAudio(input) {
        const part1 = 'J’ai tous les Astérix sauf le tome 21.\n';
        const part2 = 'J’ai les Petit Spirou du 1 au 3.\nJ’ai le roman Dune sauf le tome 2.\nJ’ai Le Petit Prince.';
        input.onChunk?.(part1);
        input.onChunk?.(part2);
        return part1 + part2;
      },
      async extractVoiceIntentsFromText() {
        return [
          {
            kind: 'series_range',
            series: 'Astérix',
            mediaHint: 'BD',
            selectionMode: 'all_except',
            excludedVolumes: ['21'],
            excludedTitleHints: [{ volume: '21', title: 'Le Cadeau de César' }],
            confidence: 'high'
          },
          {
            kind: 'series_range',
            series: 'Le Petit Spirou',
            mediaHint: 'BD',
            selectionMode: 'include_list',
            includedVolumes: ['1', '2', '3'],
            confidence: 'high'
          },
          {
            kind: 'series_range',
            series: 'Dune',
            mediaHint: 'Roman',
            selectionMode: 'all_except',
            excludedVolumes: ['2'],
            confidence: 'high'
          },
          {
            kind: 'single_book',
            title: 'Le Petit Prince',
            author: 'Antoine de Saint-Exupéry',
            mediaHint: 'Roman',
            confidence: 'high'
          }
        ];
      }
    };

    const mockConnectors: BibliographicConnectors = {
      bnf: {
        async lookupByIsbn(isbn13) {
          if (isbn13 === '9782800117270') {
            return {
              source: 'bnf',
              isbn13,
              title: 'Dis bonjour à la dame !',
              seriesName: 'Le Petit Spirou',
              seriesLinkKind: 'marc_ensemble_460',
              volumeNumber: '1',
              authors: ['Tome', 'Janry'],
              scriptwriters: ['Tome'],
              illustrators: ['Janry'],
              publisher: 'Dupuis',
              rawSubjects: ['Bandes dessinées']
            };
          }
          if (isbn13 === '9782800118208') {
            return {
              source: 'bnf',
              isbn13,
              title: 'Tu veux mon doigt ?',
              seriesName: 'Le Petit Spirou',
              seriesLinkKind: 'marc_ensemble_460',
              volumeNumber: '2',
              authors: ['Tome', 'Janry'],
              scriptwriters: ['Tome'],
              illustrators: ['Janry'],
              publisher: 'Dupuis',
              rawSubjects: ['Bandes dessinées']
            };
          }
          if (isbn13 === '9782800119120') {
            return {
              source: 'bnf',
              isbn13,
              title: 'Mais ! Qu’est-ce que tu fabriques ?',
              seriesName: 'Le Petit Spirou',
              seriesLinkKind: 'marc_ensemble_460',
              volumeNumber: '3',
              authors: ['Tome', 'Janry'],
              scriptwriters: ['Tome'],
              illustrators: ['Janry'],
              publisher: 'Dupuis',
              rawSubjects: ['Bandes dessinées']
            };
          }
          if (isbn13 === '9782070612758') {
            return {
              source: 'bnf',
              isbn13,
              title: 'Le Petit Prince',
              authors: ['Antoine de Saint-Exupéry'],
              scriptwriters: [],
              illustrators: [],
              publisher: 'Gallimard',
              rawSubjects: ['Roman']
            };
          }
          return null;
        },
        async searchByEnsembleId() {
          return [];
        },
        async sampleByCollectionName() {
          return [];
        },
        async searchByTitleAndAuthor(title) {
          if (title.toLowerCase().includes('petit prince')) {
            return [
              {
                source: 'bnf',
                isbn13: '9782070612758',
                title: 'Le Petit Prince',
                authors: ['Antoine de Saint-Exupéry'],
                scriptwriters: [],
                illustrators: [],
                publisher: 'Gallimard',
                rawSubjects: ['Roman']
              }
            ];
          }
          return [];
        }
      },
      sudoc: { async lookupByIsbn() { return null; } },
      inventaire: {
        async lookupByIsbn() { return null; },
        async fetchSeriesWorks() { return []; }
      },
      wikidata: {
        async lookupWorkByQid() { return null; },
        async searchSeriesQids(name) {
          if (name.toLowerCase().includes('petit spirou')) return ['Q1756572'];
          return [];
        },
        async fetchSeriesWorksByQid(qid) {
          if (qid === 'Q1756572') {
            return [
              {
                title: 'Dis bonjour à la dame !',
                volumeNumber: 1,
                volumeLabel: '1',
                authors: ['Tome', 'Janry'],
                isbn13s: ['9782800117270'],
                source: 'wikidata'
              },
              {
                title: 'Tu veux mon doigt ?',
                volumeNumber: 2,
                volumeLabel: '2',
                authors: ['Tome', 'Janry'],
                isbn13s: ['9782800118208'],
                source: 'wikidata'
              },
              {
                title: 'Mais ! Qu’est-ce que tu fabriques ?',
                volumeNumber: 3,
                volumeLabel: '3',
                authors: ['Tome', 'Janry'],
                isbn13s: ['9782800119120'],
                source: 'wikidata'
              },
              {
                title: 'C’est pour ton bien !',
                volumeNumber: 4,
                volumeLabel: '4',
                authors: ['Tome', 'Janry'],
                isbn13s: ['9782800120126'],
                source: 'wikidata'
              }
            ];
          }
          return [];
        }
      },
      googleBooks: { async lookupByIsbn() { return null; } },
      openLibrary: { async lookupByIsbn() { return null; } }
    };

    const config = loadServerConfig({
      NODE_ENV: 'test',
      DATA_DIR: tmpCoversDir,
      COVERS_DIR: tmpCoversDir,
      GEMINI_API_KEY: 'test-key',
      MONTHLY_AI_QUOTA: '5'
    });

    appCtx = createApp({
      db,
      config,
      connectors: mockConnectors,
      geminiConnector: mockGemini,
      coverFetchImpl: noopCoverFetch,
      rateLimitEnabled: false
    });

    // Pré-alimente 2 séries dans le Catalogue Central : Astérix (BD) et Dune (Roman + BD pour tester la priorité mediaHint)
    const catalogRepo = new CatalogRepository(db);
    const now = new Date().toISOString();

    const seedAutoBook = (params: {
      id: string;
      seriesId: string;
      title: string;
      volumeNumber: number;
      authors: string[];
      publisher: string;
      mainCategory: 'BD' | 'Roman';
      isbn: string;
    }) => {
      catalogRepo.upsertBookAutomatic({
        id: params.id,
        workCanonicalId: `work:${params.id}`,
        seriesId: params.seriesId,
        title: params.title,
        normalizedTitle: params.title.toLowerCase(),
        volumeNumber: params.volumeNumber,
        volumeLabel: String(params.volumeNumber),
        sortOrder: params.volumeNumber,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: params.authors,
        scriptwriters: [],
        illustrators: [],
        publisher: params.publisher,
        collectionName: null,
        publishYear: null,
        pageCount: null,
        description: null,
        language: 'fr',
        mainCategory: params.mainCategory,
        subgenres: [],
        coverKey: null,
        wikidataQid: null,
        inventaireUri: null,
        sourceOrigin: 'auto',
        now
      });
      catalogRepo.upsertBookEdition({
        isbn13: params.isbn,
        bookId: params.id,
        publisher: params.publisher,
        collectionName: null,
        publishYear: null,
        pageCount: null,
        coverKey: null,
        source: 'bnf',
        now
      });
    };

    const fAst = catalogRepo.createFranchise({
      id: 'fr_asterix',
      canonicalName: 'Astérix',
      normalizedKey: 'asterix',
      wikidataQid: null,
      now
    });
    const sAst = catalogRepo.createSeries({
      id: 'ser_asterix',
      franchiseId: fAst.id,
      canonicalName: 'Astérix',
      normalizedKey: 'asterix',
      editionSignature: '',
      aliases: [],
      primaryAuthors: ['René Goscinny', 'Albert Uderzo'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now: '2024-01-01T00:00:00.000Z'
    });
    const astVols = [
      { id: 'bk_ast_1', num: 1, title: 'Astérix le Gaulois', isbn: '9782012101333' },
      { id: 'bk_ast_2', num: 2, title: 'La Serpe d’or', isbn: '9782012101340' },
      { id: 'bk_ast_21', num: 21, title: 'Le Cadeau de César', isbn: '9782012101531' },
      { id: 'bk_ast_22', num: 22, title: 'La Grande Traversée', isbn: '9782012101548' }
    ];
    for (const v of astVols) {
      seedAutoBook({
        id: v.id,
        seriesId: sAst.id,
        title: v.title,
        volumeNumber: v.num,
        authors: ['René Goscinny', 'Albert Uderzo'],
        publisher: 'Hachette',
        mainCategory: 'BD',
        isbn: v.isbn
      });
    }

    const fDune = catalogRepo.createFranchise({
      id: 'fr_dune',
      canonicalName: 'Dune',
      normalizedKey: 'dune',
      wikidataQid: null,
      now
    });
    const sDuneBd = catalogRepo.createSeries({
      id: 'ser_dune_bd',
      franchiseId: fDune.id,
      canonicalName: 'Dune',
      normalizedKey: 'dune',
      editionSignature: 'BD',
      aliases: [],
      primaryAuthors: ['Brian Herbert'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });
    seedAutoBook({
      id: 'bk_dune_bd_1',
      seriesId: sDuneBd.id,
      title: 'Dune BD Tome 1',
      volumeNumber: 1,
      authors: ['Brian Herbert'],
      publisher: 'Huginn',
      mainCategory: 'BD',
      isbn: '9782377541003'
    });

    const sDuneRoman = catalogRepo.createSeries({
      id: 'ser_dune_roman',
      franchiseId: fDune.id,
      canonicalName: 'Dune',
      normalizedKey: 'dune',
      editionSignature: 'Roman',
      aliases: [],
      primaryAuthors: ['Frank Herbert'],
      wikidataQid: null,
      bnfEnsembleIds: [],
      now
    });
    for (const [id, num, title, isbn] of [
      ['bk_dune_1', 1, 'Dune', '9782266233200'],
      ['bk_dune_2', 2, 'Le Messie de Dune', '9782266233217'],
      ['bk_dune_3', 3, 'Les Enfants de Dune', '9782266233224']
    ] as const) {
      seedAutoBook({
        id,
        seriesId: sDuneRoman.id,
        title,
        volumeNumber: num,
        authors: ['Frank Herbert'],
        publisher: 'Pocket',
        mainCategory: 'Roman',
        isbn
      });
    }
  });

  afterEach(() => {
    appCtx.worker.stop();
    db.close();
    fs.rmSync(tmpCoversDir, { recursive: true, force: true });
  });

  it('exécute le flux complet 2 temps en 1 seul crédit IA, respecte microphone=(self) et cloisonne par foyer', async () => {
    // 0. En-tête Permissions-Policy autorisant le micro sur la même origine
    const healthRes = await appCtx.app.request('/api/health');
    expect(healthRes.headers.get('permissions-policy')).toContain('microphone=(self)');

    // 1. Inscription de 2 utilisateurs dans 2 foyers séparés
    const regA = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'AliceVoice',
        email: 'alice@example.com',
        password: 'Password123!',
        gdprAccepted: true
      })
    });
    expect(regA.status).toBe(201);
    const cookieA = extractCookie(regA);

    const regB = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'BobOther',
        email: 'bob@example.com',
        password: 'Password123!',
        gdprAccepted: true
      })
    });
    expect(regB.status).toBe(201);
    const cookieB = extractCookie(regB);

    // 2. Étape 1 : Transcription audio en streaming SSE -> consomme 1 crédit (remaining 4/5)
    const transRes = await appCtx.app.request('/api/jobs/voice/transcribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Cookie: cookieA
      },
      body: JSON.stringify({
        audioDataUrl: makeFakeAudioDataUrl(),
        mimeType: 'audio/webm;codecs=opus',
        durationSec: 12
      })
    });
    expect(transRes.status).toBe(200);
    expect(transRes.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await transRes.text();
    expect(sseText).toContain('event: chunk');
    expect(sseText).toContain('event: done');

    const doneMatch = sseText.match(/event: done\ndata: (.+)\n/);
    expect(doneMatch).toBeTruthy();
    const donePayload = JSON.parse(doneMatch![1]) as {
      transcript: string;
      sessionToken: string;
      quota: { used: number; remaining: number };
    };
    expect(donePayload.transcript).toContain('Astérix');
    expect(donePayload.quota.used).toBe(1);
    expect(donePayload.quota.remaining).toBe(4);

    // 2b. Suite vocale dans la même session -> 0 crédit supplémentaire
    const appendRes = await appCtx.app.request('/api/jobs/voice/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({
        audioDataUrl: makeFakeAudioDataUrl(),
        mimeType: 'audio/webm',
        sessionToken: donePayload.sessionToken
      })
    });
    expect(appendRes.status).toBe(200);
    const appendData = (await appendRes.json()) as { quota: { used: number }; sessionToken: string };
    expect(appendData.quota.used).toBe(1);
    expect(appendData.sessionToken).toBe(donePayload.sessionToken);

    // 3. Étape 2 : Analyse du texte corrigé avec le même sessionToken -> toujours 1 seul crédit IA !
    const analyzeRes = await appCtx.app.request('/api/jobs/voice/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({
        transcript: donePayload.transcript,
        sessionToken: donePayload.sessionToken
      })
    });
    expect(analyzeRes.status).toBe(201);
    const analyzeData = (await analyzeRes.json()) as {
      job: { id: string; status: string };
      quota: { used: number };
    };
    expect(analyzeData.quota.used).toBe(1);

    await appCtx.worker.processNextJob();

    const jobsRes = await appCtx.app.request('/api/jobs', { headers: { Cookie: cookieA } });
    const jobsBody = (await jobsRes.json()) as { jobs: Array<{ id: string; status: string; result: VoiceJobResultPayload }> };
    const voiceJob = jobsBody.jobs.find((j) => j.id === analyzeData.job.id)!;
    expect(voiceJob.status).toBe('done');
    expect(voiceJob.result.items).toHaveLength(4);

    const asterixItem = voiceJob.result.items.find(
      (i): i is VoiceResolvedSeriesItem => i.kind === 'series' && i.rawIntent.series === 'Astérix'
    )!;
    expect(asterixItem.selectedVolumes).toEqual(['1', '2', '22']); // Tome 21 manquant simplement décoché !

    const spirouItem = voiceJob.result.items.find(
      (i): i is VoiceResolvedSeriesItem => i.kind === 'series' && i.rawIntent.series === 'Le Petit Spirou'
    )!;
    expect(spirouItem.selectedVolumes).toEqual(['1', '2', '3']); // Tome 4 non sélectionné

    const duneItem = voiceJob.result.items.find(
      (i): i is VoiceResolvedSeriesItem => i.kind === 'series' && i.rawIntent.series === 'Dune'
    )!;
    // Le découpage Roman doit être choisi en priorité devant la BD grâce à `mediaHint: 'Roman'`
    expect(duneItem.selectedSeriesOptionId).toBe('local:ser_dune_roman');
    expect(duneItem.selectedVolumes).toEqual(['1', '3']); // Tome 2 manquant décoché !

    const princeItem = voiceJob.result.items.find(
      (i): i is VoiceResolvedBookItem => i.kind === 'book'
    )!;
    expect(princeItem.selected).toBe(true);
    expect(princeItem.selectedOptionIsbn13).toBe('9782070612758');

    // 4. Sécurité foyer : Bob (autre foyer) ne peut pas modifier ni valider la dictée d'Alice
    const forbiddenPatch = await appCtx.app.request(
      `/api/jobs/voice/${voiceJob.id}/items/${asterixItem.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookieB },
        body: JSON.stringify({ ignored: true })
      }
    );
    expect(forbiddenPatch.status).toBe(403);

    // 5. Arbitrage d'Alice : décoche aussi Astérix tome 22
    const patchRes = await appCtx.app.request(
      `/api/jobs/voice/${voiceJob.id}/items/${asterixItem.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ selectedVolumes: ['1', '2'] })
      }
    );
    expect(patchRes.status).toBe(200);

    // 6. Validation finale (commit asynchrone -> 2 Astérix + 3 Petit Spirou + 2 Dune + 1 Petit Prince = 8 livres)
    const commitRes = await appCtx.app.request(`/api/jobs/voice/${voiceJob.id}/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ targetStatus: 'owned' })
    });
    expect(commitRes.status).toBe(200);
    const commitBody = (await commitRes.json()) as { queued: boolean; targetCount: number };
    expect(commitBody.queued).toBe(true);
    expect(commitBody.targetCount).toBe(8);

    await appCtx.worker.processNextJob();

    // Vérifie la bibliothèque d'Alice : 8 livres possédés, et ni Astérix 21 ni Dune 2 ne sont possédés !
    const syncRes = await appCtx.app.request('/api/sync/pull', { headers: { Cookie: cookieA } });
    const syncData = (await syncRes.json()) as {
      books: Array<{ id: string; title: string; ownershipStatus: string; volumeNumber: number | null }>;
      series: Array<{ id: string; canonicalName: string; updatedAt: string }>;
    };
    const owned = syncData.books.filter((b) => b.ownershipStatus === 'owned');
    expect(owned).toHaveLength(8);
    expect(owned.some((b) => b.id === 'bk_ast_21')).toBe(false);
    expect(owned.some((b) => b.id === 'bk_dune_2')).toBe(false);
    expect(owned.some((b) => b.title === 'Le Petit Prince')).toBe(true);

    // Vérifie le tri « Récent » des séries : `ser_asterix` (créée en 2024 au Catalogue Central)
    // doit porter la date d'ajout récente du foyer (> 2025) pour remonter tout en haut !
    const asterixSeries = syncData.series.find((s) => s.id === 'ser_asterix');
    expect(asterixSeries).toBeTruthy();
    expect(asterixSeries!.updatedAt > '2025-01-01T00:00:00.000Z').toBe(true);

    // 7. Vérifie la journalisation complète dans pipeline_logs (transcription brute, texte corrigé, intentions JSON, court-circuit local)
    const voiceLogs = db.all<{ stage: string; step: string; payload_json: string | null }>(
      `SELECT stage, step, payload_json FROM pipeline_logs WHERE channel = 'voice_ai' ORDER BY id ASC`
    );
    expect(voiceLogs.some((l) => l.stage === 'voice_transcribe' && l.step === 'gemini_audio')).toBe(true);
    expect(voiceLogs.some((l) => l.stage === 'voice_analyze' && l.step === 'user_input')).toBe(true);
    expect(voiceLogs.some((l) => l.stage === 'voice_analyze' && l.step === 'gemini_intents')).toBe(true);
    const astResolveLog = voiceLogs.find(
      (l) => l.stage === 'voice_resolve' && l.payload_json?.includes('"query":"Astérix"')
    );
    expect(astResolveLog).toBeTruthy();
    expect(JSON.parse(astResolveLog!.payload_json!).skippedExternalNetwork).toBe(true);
  }, 15_000);

  it('propose en 1re option le découpage éditeur BnF (ex. Dune Pocket 7 tomes) quand éditeur/collection est précisé', async () => {
    const db2 = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db2, path.resolve(process.cwd(), 'migrations'));
    const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-voice-pocket-'));
    try {
      const pocketGemini: GeminiConnector = {
        isConfigured: () => true,
        async extractBooksFromImage() {
          return [];
        },
        async extractVoiceIntentsFromText(input) {
          input.onDiagnostics?.({
            operation: 'extract_intents',
            modelUsed: 'gemini-3-flash-preview',
            durationMs: 420,
            rawOutput: '[{"kind":"series_range","series":"Dune","publisher":"Pocket","mediaHint":"Roman","selectionMode":"all","confidence":"high"}]',
            attempts: [{ modelId: 'gemini-3-flash-preview', enhanced: true, status: 200, durationMs: 420 }]
          });
          return [
            {
              kind: 'series_range',
              series: 'Dune',
              publisher: 'Pocket',
              collection: 'Pocket',
              mediaHint: 'Roman',
              selectionMode: 'all',
              confidence: 'high'
            }
          ];
        }
      };

      const pocketConnectors: BibliographicConnectors = {
        bnf: {
          async lookupByIsbn() {
            return null;
          },
          async searchByEnsembleId() {
            return [];
          },
          async searchBySeriesName() {
            return {
              discoveredEnsembleIds: [],
              works: [1, 2, 3, 4, 5, 6, 7].map((n) => ({
                title: n <= 2 ? `Dune (${n})` : `Dune Tome ${n}`,
                volumeNumber: n,
                volumeLabel: String(n),
                authors: ['Frank Herbert'],
                isbn13s: [`97822662332${10 + n}`],
                publisher: 'Pocket',
                collectionName: 'Pocket',
                contentKind: 'text_only' as const,
                source: 'bnf' as const
              }))
            };
          },
          async sampleByCollectionName() {
            return [];
          },
          async searchByTitleAndAuthor() {
            return [];
          }
        },
        sudoc: { async lookupByIsbn() { return null; } },
        inventaire: { async lookupByIsbn() { return null; }, async fetchSeriesWorks() { return []; } },
        wikidata: {
          async lookupWorkByQid() { return null; },
          async searchSeriesQids() { return ['Q6095696']; },
          async fetchSeriesWorksByQid() {
            return [1, 2, 3, 4, 5, 6].map((n) => ({
              title: `Dune Œuvre ${n}`,
              volumeNumber: n,
              volumeLabel: String(n),
              authors: ['Frank Herbert'],
              isbn13s: [],
              source: 'wikidata' as const
            }));
          }
        },
        googleBooks: { async lookupByIsbn() { return null; } },
        openLibrary: { async lookupByIsbn() { return null; } }
      };

      const ctx2 = createApp({
        db: db2,
        config: loadServerConfig({ NODE_ENV: 'test', DATA_DIR: tmpDir2, COVERS_DIR: tmpDir2, GEMINI_API_KEY: 'test-key' }),
        connectors: pocketConnectors,
        geminiConnector: pocketGemini,
        coverFetchImpl: noopCoverFetch,
        rateLimitEnabled: false
      });

      const reg = await ctx2.app.request('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'PocketFan', email: 'pocket@example.com', password: 'Password123!', gdprAccepted: true })
      });
      const cookie = extractCookie(reg);

      const analyze = await ctx2.app.request('/api/jobs/voice/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ transcript: 'J’ai la collection complète des Dune en roman Pocket.' })
      });
      expect(analyze.status).toBe(201);
      const { job } = (await analyze.json()) as { job: { id: string } };
      await ctx2.worker.processNextJob();

      const jobsRes = await ctx2.app.request('/api/jobs', { headers: { Cookie: cookie } });
      const jobsBody = (await jobsRes.json()) as { jobs: Array<{ id: string; result: VoiceJobResultPayload }> };
      const doneJob = jobsBody.jobs.find((j) => j.id === job.id)!;
      const dune = doneJob.result.items[0] as VoiceResolvedSeriesItem;
      expect(dune.seriesOptions).toHaveLength(2);
      // Le découpage Pocket (7 tomes) prime automatiquement sur le découpage Wikidata (6 œuvres)
      const selectedOpt = dune.seriesOptions.find((o) => o.id === dune.selectedSeriesOptionId);
      expect(selectedOpt?.source).toBe('bnf');
      expect(selectedOpt?.publisher).toBe('Pocket');
      expect(selectedOpt?.matchesRequestedEdition).toBe(true);
      expect(selectedOpt?.volumes).toHaveLength(7);
      expect(dune.selectedVolumes).toEqual(['1', '2', '3', '4', '5', '6', '7']);

      ctx2.worker.stop();
    } finally {
      db2.close();
      fs.rmSync(tmpDir2, { recursive: true, force: true });
    }
  });

  it('corrige une faute phonétique via Inventaire (« Mortel Adèle » -> « Mortelle Adèle ») et résout les 16 tomes distincts 1..15 + 20 (v1.3.2)', async () => {
    const db3 = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db3, path.resolve(process.cwd(), 'migrations'));
    const tmpDir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-voice-adele-'));
    try {
      const adeleGemini: GeminiConnector = {
        isConfigured: () => true,
        async extractBooksFromImage() {
          return [];
        },
        async extractVoiceIntentsFromText() {
          return [
            {
              kind: 'series_range',
              series: 'Mortel Adèle',
              mediaHint: 'BD',
              selectionMode: 'include_list',
              includedVolumes: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '20'],
              confidence: 'high'
            }
          ];
        }
      };

      const adeleConnectors: BibliographicConnectors = {
        bnf: {
          async lookupByIsbn() {
            return null;
          },
          async searchByEnsembleId() {
            return [];
          },
          async searchBySeriesName(name) {
            // Reproduit la BnF réelle : 0 BD pour "Mortel Adèle", 20 tomes pour "Mortelle Adèle"
            if (!name.toLowerCase().includes('mortelle')) {
              return { discoveredEnsembleIds: [], works: [] };
            }
            return {
              discoveredEnsembleIds: [],
              works: Array.from({ length: 20 }, (_, i) => {
                const n = i + 1;
                return {
                  title: `Mortelle Adèle Tome ${n}`,
                  volumeNumber: n,
                  volumeLabel: String(n),
                  authors: ['Mr Tan', 'Diane Le Feyer'],
                  isbn13s: [`9782848018${String(100 + n)}`],
                  publisher: 'Mr Tan & Co',
                  contentKind: 'illustrated' as const,
                  source: 'bnf' as const
                };
              })
            };
          },
          async sampleByCollectionName() {
            return [];
          },
          async searchByTitleAndAuthor() {
            return [];
          }
        },
        sudoc: { async lookupByIsbn() { return null; } },
        inventaire: {
          async lookupByIsbn() { return null; },
          async fetchSeriesWorks() { return []; },
          async searchSeriesUri(seriesName) {
            if (seriesName.toLowerCase().includes('mortel')) {
              return { seriesUri: 'wd:Q3324557', wikidataQid: 'Q3324557', label: 'Mortelle Adèle' };
            }
            return null;
          }
        },
        wikidata: {
          async lookupWorkByQid() { return null; },
          async searchSeriesQids() { return []; },
          async fetchSeriesWorksByQid() { return []; }
        },
        googleBooks: { async lookupByIsbn() { return null; } },
        openLibrary: { async lookupByIsbn() { return null; } }
      };

      const ctx3 = createApp({
        db: db3,
        config: loadServerConfig({ NODE_ENV: 'test', DATA_DIR: tmpDir3, COVERS_DIR: tmpDir3, GEMINI_API_KEY: 'test-key' }),
        connectors: adeleConnectors,
        geminiConnector: adeleGemini,
        coverFetchImpl: noopCoverFetch,
        rateLimitEnabled: false
      });

      const reg = await ctx3.app.request('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'AdeleFan', email: 'adele@example.com', password: 'Password123!', gdprAccepted: true })
      });
      const cookie = extractCookie(reg);

      const analyze = await ctx3.app.request('/api/jobs/voice/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ transcript: 'On a tous les Mortel Adèle du 1 au 15 et en plus le 20.' })
      });
      expect(analyze.status).toBe(201);
      const { job } = (await analyze.json()) as { job: { id: string } };
      await ctx3.worker.processNextJob();

      const jobsBody = (await (await ctx3.app.request('/api/jobs', { headers: { Cookie: cookie } })).json()) as {
        jobs: Array<{ id: string; result: VoiceJobResultPayload }>;
      };
      const doneJob = jobsBody.jobs.find((j) => j.id === job.id)!;
      const item = doneJob.result.items[0] as VoiceResolvedSeriesItem;
      const selectedOpt = item.seriesOptions.find((o) => o.id === item.selectedSeriesOptionId)!;
      expect(selectedOpt.canonicalName).toBe('Mortelle Adèle');
      expect(item.selectedVolumes).toEqual([
        '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '20'
      ]);
      const chosenIsbns = selectedOpt.volumes
        .filter((v) => item.selectedVolumes.includes(v.volumeLabel))
        .map((v) => v.isbn13);
      expect(new Set(chosenIsbns).size).toBe(16);

      ctx3.worker.stop();
    } finally {
      db3.close();
      fs.rmSync(tmpDir3, { recursive: true, force: true });
    }
  });

  it('empêche la duplication d ISBN, rejette les hors-sujets et ne tronque pas à 12 dans le filet de secours vocal (v1.3.2)', async () => {
    const db4 = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db4, path.resolve(process.cwd(), 'migrations'));
    const tmpDir4 = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-voice-fallback-'));
    try {
      const indieGemini: GeminiConnector = {
        isConfigured: () => true,
        async extractBooksFromImage() {
          return [];
        },
        async extractVoiceIntentsFromText() {
          return [
            {
              kind: 'series_range',
              series: 'Chroniques de Zorglubia',
              mediaHint: 'BD',
              selectionMode: 'include_list',
              includedVolumes: Array.from({ length: 14 }, (_, i) => String(i + 1)),
              confidence: 'high'
            }
          ];
        }
      };

      const indieConnectors: BibliographicConnectors = {
        bnf: {
          async lookupByIsbn() { return null; },
          async searchByEnsembleId() { return []; },
          async searchBySeriesName() { return { discoveredEnsembleIds: [], works: [] }; },
          async sampleByCollectionName() { return []; },
          async searchByTitleAndAuthor(query) {
            // Simule une API bruitée renvoyant un hors-sujet sur T.3 et le même ISBN T.4 sur T.4..T.14
            if (query.includes(' 1')) {
              return [{
                source: 'bnf',
                isbn13: '9782800100012',
                title: 'Chroniques de Zorglubia — Le Départ',
                seriesName: 'Chroniques de Zorglubia',
                volumeNumber: '1',
                authors: ['Auteur Z'],
                scriptwriters: [],
                illustrators: [],
                rawSubjects: []
              }];
            }
            if (query.includes(' 3')) {
              return [{
                source: 'bnf',
                isbn13: '9780385738774',
                title: 'Le Remède mortel',
                seriesName: 'L’Épreuve',
                volumeNumber: '3',
                authors: ['James Dashner'],
                scriptwriters: [],
                illustrators: [],
                rawSubjects: []
              }];
            }
            return [{
              source: 'bnf',
              isbn13: '9782800100043',
              title: 'Chroniques de Zorglubia — Tome 4',
              seriesName: 'Chroniques de Zorglubia',
              volumeNumber: '4',
              authors: ['Auteur Z'],
              scriptwriters: [],
              illustrators: [],
              rawSubjects: []
            }];
          }
        },
        sudoc: { async lookupByIsbn() { return null; } },
        inventaire: {
          async lookupByIsbn() { return null; },
          async fetchSeriesWorks() { return []; },
          async searchSeriesUri() { return null; }
        },
        wikidata: {
          async lookupWorkByQid() { return null; },
          async searchSeriesQids() { return []; },
          async fetchSeriesWorksByQid() { return []; }
        },
        googleBooks: { async lookupByIsbn() { return null; } },
        openLibrary: { async lookupByIsbn() { return null; } }
      };

      const ctx4 = createApp({
        db: db4,
        config: loadServerConfig({ NODE_ENV: 'test', DATA_DIR: tmpDir4, COVERS_DIR: tmpDir4, GEMINI_API_KEY: 'test-key' }),
        connectors: indieConnectors,
        geminiConnector: indieGemini,
        coverFetchImpl: (async () => new Response('', { status: 404 })) as typeof fetch,
        rateLimitEnabled: false
      });

      const reg = await ctx4.app.request('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'IndieFan', email: 'indie@example.com', password: 'Password123!', gdprAccepted: true })
      });
      const cookie = extractCookie(reg);

      const analyze = await ctx4.app.request('/api/jobs/voice/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ transcript: 'J’ai les Chroniques de Zorglubia du 1 au 14.' })
      });
      expect(analyze.status).toBe(201);
      const { job } = (await analyze.json()) as { job: { id: string } };
      await ctx4.worker.processNextJob();

      const jobsBody = (await (await ctx4.app.request('/api/jobs', { headers: { Cookie: cookie } })).json()) as {
        jobs: Array<{ id: string; result: VoiceJobResultPayload }>;
      };
      const doneJob = jobsBody.jobs.find((j) => j.id === job.id)!;
      const item = doneJob.result.items[0] as VoiceResolvedSeriesItem;
      const opt = item.seriesOptions[0];
      expect(opt.volumes).toHaveLength(14);
      // Le hors-sujet Maze Runner ne doit JAMAIS entrer
      expect(opt.volumes.some((v) => v.isbn13 === '9780385738774')).toBe(false);
      // L'ISBN du tome 4 ne doit être affecté qu'UNE seule fois (uniquement au tome 4)
      const isbn4Matches = opt.volumes.filter((v) => v.isbn13 === '9782800100043');
      expect(isbn4Matches.map((v) => v.volumeLabel)).toEqual(['4']);

      ctx4.worker.stop();
    } finally {
      db4.close();
      fs.rmSync(tmpDir4, { recursive: true, force: true });
    }
  });

  it('ne rejette pas une BD jeunesse BnF quand Gemini renvoie mediaHint="Jeunesse" (Mortelle Adèle 1..15 + 20, v1.3.3)', async () => {
    const db5 = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db5, path.resolve(process.cwd(), 'migrations'));
    const tmpDir5 = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-voice-jeunesse-'));
    try {
      const jeunesseGemini: GeminiConnector = {
        isConfigured: () => true,
        async extractBooksFromImage() {
          return [];
        },
        async extractVoiceIntentsFromText() {
          return [
            {
              kind: 'series_range',
              series: 'Mortelle Adèle',
              mediaHint: 'Jeunesse',
              selectionMode: 'include_list',
              includedVolumes: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '20'],
              confidence: 'high'
            }
          ];
        }
      };

      const jeunesseConnectors: BibliographicConnectors = {
        bnf: {
          async lookupByIsbn() { return null; },
          async searchByEnsembleId() { return []; },
          async searchBySeriesName() {
            return {
              discoveredEnsembleIds: [],
              works: Array.from({ length: 20 }, (_, i) => {
                const n = i + 1;
                return {
                  title: `Mortelle Adèle — Album ${n}`,
                  volumeNumber: n,
                  volumeLabel: String(n),
                  authors: ['Mr Tan', 'Diane Le Feyer'],
                  isbn13s: [`9782848018${String(200 + n)}`],
                  publisher: 'Mr Tan & Co',
                  contentKind: 'illustrated' as const,
                  source: 'bnf' as const
                };
              })
            };
          },
          async sampleByCollectionName() { return []; },
          async searchByTitleAndAuthor() { return []; }
        },
        sudoc: { async lookupByIsbn() { return null; } },
        inventaire: { async lookupByIsbn() { return null; }, async fetchSeriesWorks() { return []; } },
        wikidata: {
          async lookupWorkByQid() { return null; },
          async searchSeriesQids() { return ['Q3324557']; },
          async fetchSeriesWorksByQid() {
            // Reproduit Wikidata Q3324557 réel : œuvres sans numéro de tome ni ISBN
            return [
              { title: "L'enfer, c'est les autres", volumeNumber: null, volumeLabel: null, authors: ['Antoine Dole'], isbn13s: [], source: 'wikidata' as const },
              { title: "C'est pas ma faute !", volumeNumber: null, volumeLabel: null, authors: ['Antoine Dole'], isbn13s: [], source: 'wikidata' as const }
            ];
          }
        },
        googleBooks: { async lookupByIsbn() { return null; } },
        openLibrary: { async lookupByIsbn() { return null; } }
      };

      const ctx5 = createApp({
        db: db5,
        config: loadServerConfig({ NODE_ENV: 'test', DATA_DIR: tmpDir5, COVERS_DIR: tmpDir5, GEMINI_API_KEY: 'test-key' }),
        connectors: jeunesseConnectors,
        geminiConnector: jeunesseGemini,
        coverFetchImpl: noopCoverFetch,
        rateLimitEnabled: false
      });

      const reg = await ctx5.app.request('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'JeunesseFan', email: 'jeunesse@example.com', password: 'Password123!', gdprAccepted: true })
      });
      const cookie = extractCookie(reg);

      const analyze = await ctx5.app.request('/api/jobs/voice/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ transcript: 'J’ai les tomes de Mortelle Adèle de 1 à 15 et également le tome 20.' })
      });
      expect(analyze.status).toBe(201);
      const { job } = (await analyze.json()) as { job: { id: string } };
      await ctx5.worker.processNextJob();

      const jobsBody = (await (await ctx5.app.request('/api/jobs', { headers: { Cookie: cookie } })).json()) as {
        jobs: Array<{ id: string; result: VoiceJobResultPayload }>;
      };
      const doneJob = jobsBody.jobs.find((j) => j.id === job.id)!;
      const item = doneJob.result.items[0] as VoiceResolvedSeriesItem;
      const selectedOpt = item.seriesOptions.find((o) => o.id === item.selectedSeriesOptionId)!;
      expect(selectedOpt.source).toBe('bnf');
      expect(selectedOpt.mediaFamily).toBe('graphic');
      expect(item.selectedVolumes).toEqual([
        '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '20'
      ]);
      const chosenIsbns = selectedOpt.volumes
        .filter((v) => item.selectedVolumes.includes(v.volumeLabel))
        .map((v) => v.isbn13)
        .filter(Boolean);
      expect(new Set(chosenIsbns).size).toBe(16);

      ctx5.worker.stop();
    } finally {
      db5.close();
      fs.rmSync(tmpDir5, { recursive: true, force: true });
    }
  });
});

// src/server/routes/collection-import.test.ts
// Tests d'intégration de l'import CSV / JSON / Excel (.xlsx) :
// Règle stricte du pivot ISBN-13 (ISBN direct, résolution titre->BnF->ISBN, zéro création sans ISBN pour les non trouvés).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabaseAdapter } from '../db/sqlite.adapter';
import { applySqlMigrations } from '../db/migrator';
import { loadServerConfig } from '../config';
import { createApp } from '../app';
import { GeminiSearchGroundingUnavailableError } from '../connectors/gemini.connector';
import type { BibliographicConnectors } from '../connectors/types';
import type { CollectionImportResultPayload } from '../services/collection-import.service';

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') || '';
  const m = raw.match(/biblio_session=([^;]+)/);
  if (!m) throw new Error('Cookie manquant');
  return `biblio_session=${m[1]}`;
}

/**
 * Construit un véritable fichier Excel `.xlsx` (archive ZIP STORE conforme OOXML) en mémoire sans dépendance externe.
 */
function buildMinimalXlsxBuffer(rows: Array<Array<string | number>>): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  const escapeXml = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const sheetRowsXml = rows
    .map((cells, rIdx) => {
      const cellsXml = cells
        .map((val, cIdx) => {
          const colLetter = String.fromCharCode(65 + cIdx);
          const ref = `${colLetter}${rIdx + 1}`;
          if (typeof val === 'number') {
            return `<c r="${ref}"><v>${val}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(String(val))}</t></is></c>`;
        })
        .join('');
      return `<row r="${rIdx + 1}">${cellsXml}</row>`;
    })
    .join('');

  const files: Array<{ name: string; content: Buffer }> = [
    {
      name: '[Content_Types].xml',
      content: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
          '</Types>',
        'utf8'
      )
    },
    {
      name: '_rels/.rels',
      content: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
          '</Relationships>',
        'utf8'
      )
    },
    {
      name: 'xl/workbook.xml',
      content: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          '<sheets><sheet name="Collection" sheetId="1" r:id="rId1"/></sheets></workbook>',
        'utf8'
      )
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          '</Relationships>',
        'utf8'
      )
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
          `<sheetData>${sheetRowsXml}</sheetData></worksheet>`,
        'utf8'
      )
    }
  ];

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const data = file.content;
    const crc = crc32(data);

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8); // STORE
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(centralHeader, 46);

    localParts.push(localHeader, data);
    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

describe('POST /api/me/import — Import CSV / JSON / Excel (.xlsx) à pivot ISBN-13 strict', () => {
  let db: SqliteDatabaseAdapter;
  let tmpRootDir: string;
  let tmpCoversDir: string;
  let appCtx: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, path.resolve(process.cwd(), 'migrations'));
    tmpRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-imp-'));
    tmpCoversDir = path.join(tmpRootDir, 'covers');
    fs.mkdirSync(tmpCoversDir, { recursive: true });

    const mockConnectors: BibliographicConnectors = {
      bnf: {
        async lookupByIsbn(isbn13) {
          if (isbn13 === '9782871293019') {
            return {
              source: 'bnf',
              isbn13,
              title: 'La Marque du diable',
              seriesName: 'Le Scorpion',
              seriesLinkKind: 'marc_ensemble_460',
              volumeNumber: '1',
              authors: ['Stephen Desberg', 'Enrico Marini'],
              scriptwriters: ['Stephen Desberg'],
              illustrators: ['Enrico Marini'],
              publisher: 'Dargaud',
              rawSubjects: ['Bandes dessinées']
            };
          }
          if (isbn13 === '9782205051230') {
            return {
              source: 'bnf',
              isbn13,
              title: 'Blacksad : Quelque part entre les ombres',
              seriesName: 'Blacksad',
              seriesLinkKind: 'marc_ensemble_460',
              volumeNumber: '1',
              authors: ['Juan Díaz Canales', 'Juanjo Guarnido'],
              scriptwriters: [],
              illustrators: [],
              publisher: 'Dargaud',
              rawSubjects: ['Bandes dessinées']
            };
          }
          return null;
        },
        async searchByEnsembleId() { return []; },
        async sampleByCollectionName() { return []; },
        async searchByTitleAndAuthor(title) {
          if (title.toLowerCase().includes('blacksad')) {
            return [
              {
                source: 'bnf',
                isbn13: '9782205051230',
                title: 'Blacksad : Quelque part entre les ombres',
                seriesName: 'Blacksad',
                seriesLinkKind: 'marc_ensemble_460',
                volumeNumber: '1',
                authors: ['Juan Díaz Canales', 'Juanjo Guarnido'],
                scriptwriters: [],
                illustrators: [],
                publisher: 'Dargaud',
                rawSubjects: ['Bandes dessinées']
              }
            ];
          }
          return [];
        }
      },
      sudoc: { async lookupByIsbn() { return null; } },
      inventaire: { async lookupByIsbn() { return null; }, async fetchSeriesWorks() { return []; } },
      wikidata: { async lookupWorkByQid() { return null; }, async fetchSeriesWorksByQid() { return []; } },
      googleBooks: { async lookupByIsbn() { return null; } },
      openLibrary: { async lookupByIsbn() { return null; } }
    };

    const config = loadServerConfig({
      NODE_ENV: 'test',
      ADMIN_EMAIL: 'admin@biblio.test',
      COVERS_DIR: tmpCoversDir,
      CRON_ENABLED: 'false'
    });
    appCtx = createApp({
      db,
      config,
      connectors: mockConnectors,
      coverFetchImpl: async () => new Response(null, { status: 404 })
    });
  });

  afterEach(() => {
    appCtx.worker.stop();
    db.close();
    fs.rmSync(tmpRootDir, { recursive: true, force: true });
  });

  async function registerUser(username: string, email: string): Promise<string> {
    const res = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, email, password: 'Password123!', gdprAccepted: true })
    });
    expect(res.status).toBe(201);
    return extractCookie(res);
  }

  it('importe un CSV mixte (ISBN direct + Titre→BnF→ISBN + ligne sans ISBN rejetée sans création manuelle + statut none ignoré)', async () => {
    const cookie = await registerUser('ImportCsvUser', 'csv@biblio.test');

    const csv =
      '\uFEFFISBN;Titre;Auteurs;Statut;Lecture;Note;Notes personnelles\r\n' +
      '9782871293019;La Marque du diable;Marini;owned;read;5;Excellent tome 1\r\n' +
      ';Blacksad;Guarnido;wish;;;\r\n' +
      ';Livre totalement introuvable XYZ;Inconnu;owned;;;\r\n' +
      '9782871293019;Tome ignoré;Marini;none;;;\r\n';

    const importRes = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        filename: 'ma-collection.csv',
        contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
        defaultStatus: 'owned'
      })
    });
    expect(importRes.status).toBe(202);
    const created = (await importRes.json()) as {
      ok: true;
      totalRows: number;
      skippedCount: number;
      job: { id: string; type: string };
    };
    expect(created.job.type).toBe('collection_import');
    expect(created.totalRows).toBe(3); // 1 ligne 'none' filtrée d'emblée
    expect(created.skippedCount).toBe(1);

    while (await appCtx.worker.processNextJob()) {
      // exécute le job collection_import et les expansions éventuelles
    }

    const jobsRes = await appCtx.app.request('/api/jobs', { headers: { cookie } });
    const jobsBody = (await jobsRes.json()) as {
      jobs: Array<{ id: string; status: string; result: CollectionImportResultPayload }>;
    };
    const doneJob = jobsBody.jobs.find((j) => j.id === created.job.id)!;
    expect(doneJob.status).toBe('done');
    expect(doneJob.result.importedCount).toBe(2);
    expect(doneJob.result.resolvedByIsbnCount).toBe(1);
    expect(doneJob.result.resolvedBySearchCount).toBe(1);
    expect(doneJob.result.unmatchedCount).toBe(1);
    expect(doneJob.result.unmatched[0]).toMatchObject({
      title: 'Livre totalement introuvable XYZ',
      reason: 'isbn_not_found'
    });

    // Vérification stricte : exactement 2 livres créés (ZÉRO livre manuel sans ISBN), avec statuts + lecture restaurés !
    const pullRes = await appCtx.app.request('/api/sync/pull', { headers: { cookie } });
    const pullBody = (await pullRes.json()) as {
      books: Array<{
        title: string;
        primaryIsbn13: string | null;
        ownershipStatus: string;
        readingState: { status: string; rating: number; notes: string } | null;
      }>;
    };
    expect(pullBody.books).toHaveLength(2);
    expect(pullBody.books.every((b) => Boolean(b.primaryIsbn13))).toBe(true);

    const scorpion = pullBody.books.find((b) => b.primaryIsbn13 === '9782871293019')!;
    expect(scorpion.ownershipStatus).toBe('owned');
    expect(scorpion.readingState).toMatchObject({ status: 'read', rating: 5, notes: 'Excellent tome 1' });

    const blacksad = pullBody.books.find((b) => b.primaryIsbn13 === '9782205051230')!;
    expect(blacksad.ownershipStatus).toBe('wish');
  });

  it('importe un véritable fichier Excel (.xlsx) avec ISBN numérique et supporte le round-trip JSON export -> import', async () => {
    const cookie1 = await registerUser('ExcelUser', 'excel@biblio.test');

    // 1. Import Excel (.xlsx) réel
    const xlsxBuf = buildMinimalXlsxBuffer([
      ['ISBN', 'Titre', 'Statut'],
      [9782871293019, 'Le Scorpion T1', 'Possédé'],
      ['', 'Blacksad', 'Wishlist']
    ]);

    const xlsxRes = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookie1 },
      body: JSON.stringify({
        filename: 'bibliotheque.xlsx',
        contentBase64: xlsxBuf.toString('base64'),
        defaultStatus: 'owned'
      })
    });
    expect(xlsxRes.status).toBe(202);
    const xlsxJobId = ((await xlsxRes.json()) as { job: { id: string } }).job.id;
    while (await appCtx.worker.processNextJob()) {
      // exécution
    }

    const jobs1 = (await (await appCtx.app.request('/api/jobs', { headers: { cookie: cookie1 } })).json()) as {
      jobs: Array<{ id: string; status: string; result: CollectionImportResultPayload }>;
    };
    const job1 = jobs1.jobs.find((j) => j.id === xlsxJobId)!;
    expect(job1.status).toBe('done');
    expect(job1.result.importedCount).toBe(2);

    // 2. Round-trip Export JSON de user1 -> Import JSON dans le compte user2
    const exportJsonRes = await appCtx.app.request('/api/me/export?format=json', { headers: { cookie: cookie1 } });
    expect(exportJsonRes.status).toBe(200);
    const exportedJsonText = await exportJsonRes.text();

    const cookie2 = await registerUser('JsonRoundTripUser', 'jsonrt@biblio.test');
    const jsonImpRes = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookie2 },
      body: JSON.stringify({
        filename: 'biblio-export.json',
        contentBase64: Buffer.from(exportedJsonText, 'utf8').toString('base64'),
        defaultStatus: 'owned'
      })
    });
    expect(jsonImpRes.status).toBe(202);
    while (await appCtx.worker.processNextJob()) {
      // exécution
    }

    const pull2 = (await (await appCtx.app.request('/api/sync/pull', { headers: { cookie: cookie2 } })).json()) as {
      books: Array<{ primaryIsbn13: string; ownershipStatus: string }>;
    };
    expect(pull2.books).toHaveLength(2);
    expect(pull2.books.find((b) => b.primaryIsbn13 === '9782871293019')?.ownershipStatus).toBe('owned');
    expect(pull2.books.find((b) => b.primaryIsbn13 === '9782205051230')?.ownershipStatus).toBe('wish');
  });

  it('expose la trace ligne par ligne enrichie dans GET /api/admin/import-benchmarks et vide la DB livres via POST /api/admin/reset-book-catalog', async () => {
    const adminCookie = await registerUser('AdminBench', 'admin@biblio.test');
    const userCookie = await registerUser('RegularUser', 'user@biblio.test');

    // CSV avec colonne Catégorie de test, tome volontairement erroné sur la ligne 1, recherche texte ligne 2, échec ligne 3
    const csv =
      'Catégorie;ISBN;Titre;Série;Tome;Auteur\r\n' +
      'BD classique;9782871293019;La Marque du diable;Le Scorpion;9;Marini\r\n' +
      'Sans ISBN;;Blacksad;;1;Guarnido\r\n' +
      'Cas piège;;Ouvrage Fantôme 9999;;;Inconnu\r\n';

    const importRes = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        filename: 'recette-ia.csv',
        contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
        defaultStatus: 'owned'
      })
    });
    expect(importRes.status).toBe(202);
    while (await appCtx.worker.processNextJob()) {
      // exécution
    }

    // 1. Protection stricte Admin (403 pour utilisateur normal)
    const forbiddenBench = await appCtx.app.request('/api/admin/import-benchmarks', {
      headers: { cookie: userCookie }
    });
    expect(forbiddenBench.status).toBe(403);

    const forbiddenReset = await appCtx.app.request('/api/admin/reset-book-catalog', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userCookie },
      body: JSON.stringify({ confirmation: 'VIDER' })
    });
    expect(forbiddenReset.status).toBe(403);

    // 2. Lecture benchmark enrichi côté Admin
    const benchRes = await appCtx.app.request('/api/admin/import-benchmarks', {
      headers: { cookie: adminCookie }
    });
    expect(benchRes.status).toBe(200);
    const benchBody = (await benchRes.json()) as {
      ok: true;
      activeCatalogJobsCount: number;
      jobs: Array<{
        filename: string;
        summary: {
          totalRows: number;
          matchedCount: number;
          warningCount: number;
          unmatchedCount: number;
          missingCoverCount: number;
          resolvedByIsbnCount: number;
          resolvedBySearchCount: number;
        };
        items: Array<{
          rowNumber: number;
          status: string;
          resolutionChannel: string;
          verdict: string;
          warnings: string[];
          input: { testCategory: string | null; inputProfile: string };
          live: { title: string; seriesName: string | null; volumeNumber: number | null } | null;
        }>;
      }>;
    };

    expect(benchBody.jobs).toHaveLength(1);
    const job = benchBody.jobs[0];
    expect(job.filename).toBe('recette-ia.csv');
    expect(job.summary.totalRows).toBe(3);
    expect(job.summary.matchedCount).toBe(2);
    expect(job.summary.unmatchedCount).toBe(1);
    expect(job.summary.resolvedByIsbnCount).toBe(1);
    expect(job.summary.resolvedBySearchCount).toBe(1);
    expect(job.items).toHaveLength(3);

    // Ligne 1 (ISBN direct + tome 9 attendu vs tome 1 trouvé -> volume_mismatch)
    expect(job.items[0].input.testCategory).toBe('BD classique');
    expect(job.items[0].input.inputProfile).toBe('isbn_series_vol');
    expect(job.items[0].resolutionChannel).toBe('isbn_direct');
    expect(job.items[0].verdict).toBe('warning');
    expect(job.items[0].warnings).toContain('volume_mismatch');
    expect(job.items[0].live?.seriesName).toBe('Le Scorpion');

    // Vérification de l'enrichissement LIVE : si la couverture est retirée en base, `missing_cover` remonte immédiatement
    db.run('UPDATE books SET cover_key = NULL');
    const liveBenchRes = await appCtx.app.request('/api/admin/import-benchmarks', {
      headers: { cookie: adminCookie }
    });
    expect(liveBenchRes.status).toBe(200);
    const liveBenchBody = (await liveBenchRes.json()) as typeof benchBody;
    expect(liveBenchBody.jobs[0].items[0].warnings).toEqual(
      expect.arrayContaining(['volume_mismatch', 'missing_cover'])
    );
    expect(liveBenchBody.jobs[0].summary.missingCoverCount).toBe(2);

    // Ligne 2 (Sans ISBN -> recherche BnF -> Blacksad T1 trouvé, titre nettoyé sans faux positif title_mismatch)
    expect(job.items[1].input.testCategory).toBe('Sans ISBN');
    expect(job.items[1].input.inputProfile).toBe('title_vol_author');
    expect(job.items[1].resolutionChannel).toBe('search_to_isbn');
    expect(job.items[1].live?.seriesName).toBe('Blacksad');
    expect(job.items[1].live?.title).toBe('Quelque part entre les ombres');
    expect(job.items[1].warnings).not.toContain('title_mismatch');

    // Ligne 3 (échec)
    expect(job.items[2].status).toBe('unmatched');
    expect(job.items[2].verdict).toBe('failed');

    // 3. Reset DB livres : confirmation invalide refusée (400)
    const badReset = await appCtx.app.request('/api/admin/reset-book-catalog', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ confirmation: 'OUI' })
    });
    expect(badReset.status).toBe(400);

    // Dépose un fichier .webp témoin pour vérifier le nettoyage disque
    fs.writeFileSync(path.join(tmpCoversDir, 'cov_test123456.webp'), Buffer.from('fake-webp'));

    const okReset = await appCtx.app.request('/api/admin/reset-book-catalog', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ confirmation: 'VIDER' })
    });
    expect(okReset.status).toBe(200);
    const resetBody = (await okReset.json()) as {
      ok: true;
      deletedBooks: number;
      deletedSeries: number;
      deletedCoverFiles: number;
      resetAt: string;
    };
    expect(resetBody.deletedBooks).toBe(2);
    expect(resetBody.deletedSeries).toBeGreaterThanOrEqual(2);
    expect(resetBody.deletedCoverFiles).toBeGreaterThanOrEqual(1);
    expect(fs.readdirSync(tmpCoversDir).filter((f) => f.endsWith('.webp'))).toHaveLength(0);

    // Vérifie que les comptes, sessions et foyers sont préservés et que catalog_reset est horodaté
    const overviewRes = await appCtx.app.request('/api/admin/overview', {
      headers: { cookie: adminCookie }
    });
    expect(overviewRes.status).toBe(200);
    const overview = ((await overviewRes.json()) as {
      overview: {
        usersCount: number;
        librariesCount: number;
        booksCount: number;
        seriesCount: number;
        jobsCount: number;
        cronRuns: Array<{ job_name: string; last_run_at: string }>;
      };
    }).overview;
    expect(overview.usersCount).toBe(2);
    expect(overview.librariesCount).toBe(2);
    expect(overview.booksCount).toBe(0);
    expect(overview.seriesCount).toBe(0);
    expect(overview.jobsCount).toBe(0);
    expect(overview.cronRuns.some((r) => r.job_name === 'catalog_reset')).toBe(true);
  });

  it('note automatiquement un import via un CSV de correction, génère le rapport Markdown sur disque + pipeline_logs et le sert sur /report.md', async () => {
    const adminCookie = await registerUser('AdminGrader', 'admin@biblio.test');

    const inputCsv =
      'ISBN;Titre;Serie;Tome;Auteur;Editeur;Statut;Integrale;Tomes inclus;Lecture;Note;Notes\r\n' +
      '9782871293019;La Marque du diable;Le Scorpion;1;Marini;Dargaud;Possédé;;;Lu;5;Super tome\r\n' +
      ';Blacksad;;;Guarnido;;Wishlist;;;;;\r\n' +
      ';Introuvable Total;;;Inconnu;;Possédé;;;;;\r\n';

    const importRes = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        filename: 'test_01.csv',
        contentBase64: Buffer.from(inputCsv, 'utf8').toString('base64'),
        defaultStatus: 'owned'
      })
    });
    expect(importRes.status).toBe(202);
    const { job } = (await importRes.json()) as { job: { id: string } };
    while (await appCtx.worker.processNextJob()) {
      // exécution
    }

    const groundTruthCsv =
      'Ligne;Fichier_origine;Ligne_fichier;Categorie;Profil_entree;Media;ISBN_Verifie;Titre_Attendu;Serie_Attendue;Tome_Attendu;Auteur_Attendu;Editeur_Attendu;Collection_Editoriale;Integrale_Attendue;Tomes_inclus_Attendus;Statut;Lecture;Note;Notes;Regle_Verification\r\n' +
      '1;test_01.csv;1;cat1;isbn_seul;BD;9782871293019;La Marque du diable;Le Scorpion;1;Stephen Desberg, Enrico Marini;Dargaud;;Non;;Possédé;Lu;5;Super tome;BD classique T1\r\n' +
      '2;test_01.csv;2;cat5;titre_auteur;Roman;;Blacksad : Quelque part entre les ombres;Blacksad;1;Juanjo Guarnido;Dargaud;;Non;;Wishlist;;;;Piège média volontaire (attendu Roman vs BD trouvée)\r\n' +
      '3;test_01.csv;3;cat8;titre_seul;Roman;;Introuvable Total;;;Inconnu;;;Non;;Possédé;;;;Cas introuvable\r\n';

    const gradeRes = await appCtx.app.request(`/api/admin/import-benchmarks/${job.id}/grade`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        filename: 'reponses_complet_1080.csv',
        contentBase64: Buffer.from(groundTruthCsv, 'utf8').toString('base64')
      })
    });
    expect(gradeRes.status).toBe(200);
    const graded = (await gradeRes.json()) as {
      ok: true;
      reportFilename: string;
      archiveFilename: string;
      seriesReportFilename: string;
      seriesArchiveFilename: string;
      markdown: string;
      seriesMarkdown: string;
      report: {
        alignmentMode: string;
        totals: { evaluatedRows: number; resolvedRows: number; failedRows: number };
        seriesAudit: Array<{ canonicalName: string; volumes: Array<{ title: string }> }>;
        items: Array<{ dataLineNumber: number; verdict: string; failedFields: string[] }>;
      };
    };

    expect(graded.report.alignmentMode).toBe('fichier_origine');
    expect(graded.report.totals.evaluatedRows).toBe(3);
    expect(graded.report.totals.resolvedRows).toBe(2);
    expect(graded.report.totals.failedRows).toBe(1);
    expect(graded.report.items[1].failedFields).toContain('media');
    expect(graded.report.items[2].verdict).toBe('failed');
    expect(graded.report.seriesAudit.length).toBeGreaterThanOrEqual(2);
    expect(graded.markdown).toContain('# Rapport de Benchmark Automatique — `test_01.csv`');
    expect(graded.markdown).toContain('## 7. Extensions de séries — Inventaire des tomes');
    expect(graded.markdown).toContain('Piège média volontaire');
    expect(graded.seriesMarkdown).toContain('# Audit des Extensions de Séries — `test_01.csv`');
    expect(graded.seriesMarkdown).toContain('La Marque du diable');

    // Vérifie la persistance des rapports Markdown sur disque (principal + séries)
    const reportsDir = path.join(tmpRootDir, 'benchmark-reports');
    expect(fs.existsSync(path.join(reportsDir, graded.reportFilename))).toBe(true);
    expect(fs.existsSync(path.join(reportsDir, graded.archiveFilename))).toBe(true);
    expect(fs.existsSync(path.join(reportsDir, graded.seriesReportFilename))).toBe(true);
    expect(fs.existsSync(path.join(reportsDir, graded.seriesArchiveFilename))).toBe(true);

    // Vérifie l'enregistrement dans pipeline_logs (stage = benchmark_report)
    const logsRes = await appCtx.app.request('/api/admin/logs?stage=benchmark_report', {
      headers: { cookie: adminCookie }
    });
    expect(logsRes.status).toBe(200);
    const logsBody = (await logsRes.json()) as { logs: Array<{ stage: string; summary: string }> };
    expect(logsBody.logs.length).toBeGreaterThanOrEqual(1);
    expect(logsBody.logs[0].summary).toContain('test_01.csv');

    // Vérifie les téléchargements bruts .md (global + séries) et le recalcul /regrade
    const mdRes = await appCtx.app.request(`/api/admin/import-benchmarks/${job.id}/report.md`, {
      headers: { cookie: adminCookie }
    });
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get('content-type')).toContain('text/markdown');
    expect(await mdRes.text()).toContain('## 1. Synthèse globale');

    const seriesMdRes = await appCtx.app.request(`/api/admin/import-benchmarks/${job.id}/series-report.md`, {
      headers: { cookie: adminCookie }
    });
    expect(seriesMdRes.status).toBe(200);
    expect(seriesMdRes.headers.get('content-type')).toContain('text/markdown');
    expect(await seriesMdRes.text()).toContain('Le Scorpion');

    const regradeRes = await appCtx.app.request(`/api/admin/import-benchmarks/${job.id}/regrade`, {
      method: 'POST',
      headers: { cookie: adminCookie }
    });
    expect(regradeRes.status).toBe(200);
  });

  it('persiste un CSV corrigé préchargé côté serveur et déclenche automatiquement la notation dès la fin de l’import + borne external_cache', async () => {
    const adminCookie = await registerUser('AdminAutoGrade', 'admin@biblio.test');

    // 1. Préchargement du CSV de correction sur le SERVEUR avant même de lancer l'import
    const gtCsv =
      'Ligne,Fichier_Origine,Categorie,Profil_Entree,ISBN_Attendu,Titre_Attendu,Serie_Attendue,Tome_Attendu,Auteur_Attendu,Editeur_Attendu,Collection_Editoriale,Annee_Attendue,Media_Attendu,Integrale_Attendue,Tomes_Inclus_Attendus,Statut_Attendu,Lecture_Attendue,Note_Attendue,Notes_Attendues,Regle_Verification\n' +
      '1,auto_test.csv,cat1,isbn_seul,9782871293019,La Marque du diable,Le Scorpion,1,"Stephen Desberg, Enrico Marini",Dargaud,,2000,BD,Non,,owned,read,5,Top,Auto-grade test\n';

    const savePendingRes = await appCtx.app.request('/api/admin/import-benchmarks/pending-ground-truth', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        filename: 'reponses_auto.csv',
        contentBase64: Buffer.from(gtCsv, 'utf8').toString('base64')
      })
    });
    expect(savePendingRes.status).toBe(200);
    const savedMeta = (await savePendingRes.json()) as {
      ok: true;
      pendingGroundTruth: { filename: string; rowCount: number };
    };
    expect(savedMeta.pendingGroundTruth.filename).toBe('reponses_auto.csv');
    expect(savedMeta.pendingGroundTruth.rowCount).toBe(1);

    // 2. Import CSV exécuté par le BackgroundWorker (sans aucun navigateur ouvert)
    const inputCsv =
      'ISBN,Titre,Auteur,Statut,Lecture,Note,Notes\n' +
      '9782871293019,La Marque du diable,Marini,owned,read,5,Top\n';
    const importRes = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        filename: 'auto_test.csv',
        contentBase64: Buffer.from(inputCsv, 'utf8').toString('base64'),
        defaultStatus: 'owned'
      })
    });
    expect(importRes.status).toBe(202);
    const { job } = (await importRes.json()) as { job: { id: string } };

    // Déroule le worker -> le hook afterComplete déclenche autoGradeWithPendingGroundTruth automatiquement !
    while (await appCtx.worker.processNextJob()) {
      // drain
    }

    // 3. Le rapport Markdown a été généré automatiquement et le pendingGroundTruth a été consommé
    const gradeGetRes = await appCtx.app.request(`/api/admin/import-benchmarks/${job.id}/grade`, {
      headers: { cookie: adminCookie }
    });
    expect(gradeGetRes.status).toBe(200);
    const gradeBody = (await gradeGetRes.json()) as {
      ok: true;
      hasGroundTruth: boolean;
      report?: { totals: { evaluatedRows: number; resolvedRows: number } };
    };
    expect(gradeBody.hasGroundTruth).toBe(true);
    expect(gradeBody.report?.totals.evaluatedRows).toBe(1);
    expect(gradeBody.report?.totals.resolvedRows).toBe(1);

    const pendingAfter = (await (
      await appCtx.app.request('/api/admin/import-benchmarks/pending-ground-truth', {
        headers: { cookie: adminCookie }
      })
    ).json()) as { pendingGroundTruth: unknown };
    expect(pendingAfter.pendingGroundTruth).toBeNull();

    // 4. Vérifie le plafonnement pruneExternalCache sur external_cache
    const future = new Date(Date.now() + 86400_000).toISOString();
    const past = new Date(Date.now() - 86400_000).toISOString();
    for (let i = 0; i < 6; i++) {
      appCtx.repos.jobRepo.setExternalCache(`k_${i}`, 'bnf', { text: 'ok' }, i < 2 ? past : future);
    }
    const purged = appCtx.repos.jobRepo.pruneExternalCache(new Date().toISOString(), 2);
    expect(purged).toBe(4); // 2 expirés + 2 excédentaires au-dessus du plafond maxRows=2
  });

  it('prévisualise systématiquement les colonnes CSV / JSON / Excel via POST /api/me/import/preview et applique la bijection validée sur POST /api/me/import', async () => {
    const reg = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'MappingTester',
        email: 'mapping@biblio.test',
        password: 'Password123',
        gdprAccepted: true
      })
    });
    const cookie = extractCookie(reg);

    // 1. Prévisualisation CSV sans ligne d'en-tête -> détecte hasHeaderRow=false et infère les colonnes
    const headerlessCsv = 'Le Scorpion;Enrico Marini;9782871293019\n';
    const csvB64 = Buffer.from(headerlessCsv, 'utf8').toString('base64');
    const prevCsvRes = await appCtx.app.request('/api/me/import/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ filename: 'ma_liste.csv', contentBase64: csvB64 })
    });
    expect(prevCsvRes.status).toBe(200);
    const prevCsvBody = (await prevCsvRes.json()) as {
      ok: true;
      preview: {
        format: string;
        hasHeaderRow: boolean;
        canToggleHeaderRow: boolean;
        totalDataRows: number;
        columns: Array<{ columnKey: string; suggestedField: string | null; sampleValues: string[] }>;
      };
    };
    expect(prevCsvBody.preview.format).toBe('csv');
    expect(prevCsvBody.preview.hasHeaderRow).toBe(false);
    expect(prevCsvBody.preview.canToggleHeaderRow).toBe(true);
    expect(prevCsvBody.preview.totalDataRows).toBe(1);
    expect(prevCsvBody.preview.columns.map((c) => c.suggestedField)).toEqual(['title', 'author', 'isbn']);

    // 2. Prévisualisation JSON avec clés libres -> canToggleHeaderRow=false + inférence ISBN par contenu
    const exoticJson = JSON.stringify([
      { libelle_perso: 'La Marque du diable', auteur_bd: 'Marini', ref_barre: '9782871293019' }
    ]);
    const jsonB64 = Buffer.from(exoticJson, 'utf8').toString('base64');
    const prevJsonRes = await appCtx.app.request('/api/me/import/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ filename: 'export_perso.json', contentBase64: jsonB64 })
    });
    expect(prevJsonRes.status).toBe(200);
    const prevJsonBody = (await prevJsonRes.json()) as {
      preview: {
        format: string;
        canToggleHeaderRow: boolean;
        columns: Array<{ columnKey: string; suggestedField: string | null }>;
      };
    };
    expect(prevJsonBody.preview.format).toBe('json');
    expect(prevJsonBody.preview.canToggleHeaderRow).toBe(false);
    expect(prevJsonBody.preview.columns.find((c) => c.columnKey === 'ref_barre')?.suggestedField).toBe('isbn');

    // 3. Import effectif avec la bijection personnalisée validée par l'utilisateur
    const impRes = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        filename: 'export_perso.json',
        contentBase64: jsonB64,
        defaultStatus: 'owned',
        columnMapping: {
          libelle_perso: 'title',
          auteur_bd: 'author',
          ref_barre: 'isbn'
        }
      })
    });
    expect(impRes.status).toBe(202);
    const impBody = (await impRes.json()) as { job: { id: string }; totalRows: number };
    expect(impBody.totalRows).toBe(1);

    await appCtx.worker.processNextJob();
    const jobRow = appCtx.repos.jobRepo.findJobById(impBody.job.id)!;
    expect(jobRow.status).toBe('done');
    const result = JSON.parse(jobRow.result_json!) as CollectionImportResultPayload;
    expect(result.importedCount).toBe(1);
    expect(result.resolvedByIsbnCount).toBe(1);
  });

  it('applique en Couche 3 Foyer les rôles (Scénariste, Dessinateur, Coloriste), le Genre principal et les Sous-genres importés, et les restitue en export CSV', async () => {
    const cookie = await registerUser('RolesImportUser', 'roles-import@biblio.test');

    const csv =
      '\uFEFFISBN;Titre;Scénariste;Dessinateur;Coloriste;Genre principal;Sous-genres\r\n' +
      '9782871293019;La Marque du diable;Stephen Desberg;Enrico Marini;Enrico Marini;BD;Aventure, Historique\r\n' +
      '9782205051230;Quelque part entre les ombres;Juan Díaz Canales;Juanjo Guarnido;Juanjo Guarnido;Polar / Thriller;\r\n';
    const csvB64 = Buffer.from(csv, 'utf8').toString('base64');

    // 1. Prévisualisation auto-détecte bien les 5 nouvelles colonnes
    const prevRes = await appCtx.app.request('/api/me/import/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ filename: 'bdgest-export.csv', contentBase64: csvB64 })
    });
    expect(prevRes.status).toBe(200);
    const prevBody = (await prevRes.json()) as {
      preview: { columns: Array<{ sourceLabel: string; suggestedField: string | null }> };
    };
    const byHeader = new Map(prevBody.preview.columns.map((c) => [c.sourceLabel, c.suggestedField]));
    expect(byHeader.get('Scénariste')).toBe('scriptwriter');
    expect(byHeader.get('Dessinateur')).toBe('illustrator');
    expect(byHeader.get('Coloriste')).toBe('colorist');
    expect(byHeader.get('Genre principal')).toBe('mainCategory');
    expect(byHeader.get('Sous-genres')).toBe('genres');

    // 2. Import effectif
    const impRes = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        filename: 'bdgest-export.csv',
        contentBase64: csvB64,
        defaultStatus: 'owned'
      })
    });
    expect(impRes.status).toBe(202);
    while (await appCtx.worker.processNextJob()) {
      // exécution
    }

    // 3. Vérifie la vue fusionnée (Couche 3 Foyer prioritaire sans muter le Catalogue Central)
    const pullRes = await appCtx.app.request('/api/sync/pull', { headers: { cookie } });
    expect(pullRes.status).toBe(200);
    const pullBody = (await pullRes.json()) as {
      books: Array<{
        id: string;
        primaryIsbn13: string;
        authors: string[];
        scriptwriters: string[];
        illustrators: string[];
        colorists: string[];
        mainCategory: string;
        genres: string[];
        hasUserOverrides: boolean;
      }>;
    };
    expect(pullBody.books).toHaveLength(2);

    const scorpion = pullBody.books.find((b) => b.primaryIsbn13 === '9782871293019')!;
    expect(scorpion.hasUserOverrides).toBe(true);
    expect(scorpion.scriptwriters).toEqual(['Stephen Desberg']);
    expect(scorpion.illustrators).toEqual(['Enrico Marini']);
    expect(scorpion.colorists).toEqual(['Enrico Marini']);
    expect(scorpion.authors).toEqual(['Stephen Desberg', 'Enrico Marini']);
    expect(scorpion.mainCategory).toBe('BD');
    expect(scorpion.genres).toEqual(expect.arrayContaining(['Aventure', 'Historique']));

    // Ligne 2 : "Polar / Thriller" dans Genre principal -> ne détruit pas mainCategory='BD' BnF, mais ajoute les sous-genres !
    const blacksad = pullBody.books.find((b) => b.primaryIsbn13 === '9782205051230')!;
    expect(blacksad.scriptwriters).toEqual(['Juan Díaz Canales']);
    expect(blacksad.illustrators).toEqual(['Juanjo Guarnido']);
    expect(blacksad.colorists).toEqual(['Juanjo Guarnido']);
    expect(blacksad.mainCategory).toBe('BD');
    expect(blacksad.genres).toEqual(expect.arrayContaining(['Polar', 'Thriller']));

    // Catalogue Central (table books) inchangé pour colorists_json (Couche 1 reste intacte)
    const centralScorpion = db.get<{ colorists_json: string }>('SELECT colorists_json FROM books WHERE id = ?', [
      scorpion.id
    ]);
    expect(JSON.parse(centralScorpion?.colorists_json ?? '[]')).toEqual([]);

    // 4. Vérifie les colonnes Scénaristes / Dessinateurs / Coloristes dans l'export CSV
    const csvExportRes = await appCtx.app.request('/api/me/export?format=csv', { headers: { cookie } });
    expect(csvExportRes.status).toBe(200);
    const csvExportText = await csvExportRes.text();
    const headerLine = csvExportText.replace(/^\uFEFF/, '').split(/\r?\n/)[0];
    expect(headerLine).toContain('Scénaristes;Dessinateurs;Coloristes');
    expect(csvExportText).toContain('Stephen Desberg;Enrico Marini;Enrico Marini');
  });

  it('reprend automatiquement au point d’arrêt (checkpoint) après un redémarrage sans repartir de zéro', async () => {
    const cookie = await registerUser('ResumeImportUser', 'resume@biblio.test');
    const csv =
      'ISBN;Titre\r\n' +
      '9782871293019;La Marque du diable\r\n' +
      '9782205051230;Quelque part entre les ombres\r\n';

    const impRes = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        filename: 'reprise.csv',
        contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
        defaultStatus: 'owned'
      })
    });
    expect(impRes.status).toBe(202);
    const { job } = (await impRes.json()) as { job: { id: string } };

    // Simule un arrêt brutal après le traitement de la 1re ligne (1 item déjà persisté dans result_json)
    const partialResult: CollectionImportResultPayload = {
      filename: 'reprise.csv',
      totalRows: 2,
      importedCount: 1,
      resolvedByIsbnCount: 1,
      resolvedBySearchCount: 0,
      skippedCount: 0,
      unmatchedCount: 0,
      unmatched: [],
      items: [
        {
          rowNumber: 2,
          input: {
            isbn: '9782871293019',
            title: 'La Marque du diable',
            series: null,
            volumeNumber: null,
            author: null,
            publisher: null,
            isIntegral: null,
            includedVolumes: [],
            testCategory: null,
            notes: null,
            inputProfile: 'isbn_title'
          },
          status: 'matched',
          resolutionChannel: 'isbn_direct',
          unmatchedReason: null,
          durationMs: 12,
          resolvedBookId: 'bk_already_done',
          resolvedIsbn13: '9782871293019',
          snapshot: null
        }
      ]
    };
    db.run('UPDATE background_jobs SET progress_done = 1, result_json = ? WHERE id = ?', [
      JSON.stringify(partialResult),
      job.id
    ]);

    // Exécute le worker : doit reprendre uniquement à la ligne 2 (index 1) et ne PAS ré-importer la ligne 1 !
    while (await appCtx.worker.processNextJob()) {
      // exécution
    }

    const finalJob = appCtx.repos.jobRepo.findJobById(job.id)!;
    expect(finalJob.status).toBe('done');
    expect(finalJob.progress_done).toBe(2);
    const finalResult = JSON.parse(finalJob.result_json!) as CollectionImportResultPayload;
    expect(finalResult.importedCount).toBe(2);
    expect(finalResult.items).toHaveLength(2);
    expect(finalResult.items?.[0].resolvedBookId).toBe('bk_already_done');
    expect(finalResult.items?.[1].resolvedIsbn13).toBe('9782205051230');

    // Seule la ligne 2 a été ingérée lors de la reprise (ligne 1 sautée grâce au checkpoint)
    const pullRes = await appCtx.app.request('/api/sync/pull', { headers: { cookie } });
    const pullBody = (await pullRes.json()) as { books: Array<{ primaryIsbn13: string }> };
    expect(pullBody.books.map((b) => b.primaryIsbn13)).toEqual(['9782205051230']);
  });

  it('expose le rapport d’import utilisateur (Succès certains / Doutes / Échecs), la validation de ligne, l’export CSV et l’isolation foyer', async () => {
    const cookie = await registerUser('ReportOwner', 'report-owner@biblio.test');
    const otherCookie = await registerUser('OtherUser', 'other-report@biblio.test');

    const csv =
      'ISBN;Titre;Série;Tome;Auteur\r\n' +
      '9782871293019;La Marque du diable;Le Scorpion;1;Enrico Marini\r\n' +
      '9782871293019;La Marque du diable;Le Scorpion;9;Enrico Marini\r\n' +
      ';Ouvrage Introuvable Total;;1;Inconnu\r\n';

    const impRes = await appCtx.app.request('/api/me/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        filename: 'mon-rapport.csv',
        contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
        defaultStatus: 'owned'
      })
    });
    expect(impRes.status).toBe(202);
    const { job } = (await impRes.json()) as { job: { id: string } };
    while (await appCtx.worker.processNextJob()) {
      // exécution complète
    }

    // 1. Isolation stricte : un autre utilisateur ne peut pas lire le rapport
    const forbidden = await appCtx.app.request(`/api/me/imports/${job.id}/report`, {
      headers: { cookie: otherCookie }
    });
    expect(forbidden.status).toBe(404);

    // 2. Liste des imports + rapport filtré
    const listRes = await appCtx.app.request('/api/me/imports', { headers: { cookie } });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      imports: Array<{ jobId: string; summary: { certainCount: number; doubtCount: number; failedCount: number } }>;
    };
    expect(listBody.imports[0].jobId).toBe(job.id);
    expect(listBody.imports[0].summary).toMatchObject({ certainCount: 1, doubtCount: 1, failedCount: 1 });

    const doubtRes = await appCtx.app.request(`/api/me/imports/${job.id}/report?bucket=doubt`, {
      headers: { cookie }
    });
    expect(doubtRes.status).toBe(200);
    const doubtBody = (await doubtRes.json()) as {
      report: { items: Array<{ rowNumber: number; bucket: string; doubtReasons: string[] }> };
    };
    expect(doubtBody.report.items).toHaveLength(1);
    expect(doubtBody.report.items[0].doubtReasons).toContain('volume_mismatch');

    // 3. Action "Marquer vérifié" sur la ligne en doute -> bascule en Succès certain
    const verifyRes = await appCtx.app.request(`/api/me/imports/${job.id}/report/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ rowNumber: doubtBody.report.items[0].rowNumber, action: 'verify' })
    });
    expect(verifyRes.status).toBe(200);
    const verifyBody = (await verifyRes.json()) as {
      summary: { certainCount: number; doubtCount: number; failedCount: number; verifiedCount: number };
    };
    expect(verifyBody.summary).toMatchObject({ certainCount: 2, doubtCount: 0, failedCount: 1, verifiedCount: 1 });

    // 4. Export CSV doutes & échecs : ne contient plus que l'échec (UTF-8 BOM)
    const csvRes = await appCtx.app.request(`/api/me/imports/${job.id}/report.csv?scope=issues`, {
      headers: { cookie }
    });
    expect(csvRes.status).toBe(200);
    const csvBytes = new Uint8Array(await csvRes.arrayBuffer());
    expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const csvText = new TextDecoder('utf-8').decode(csvBytes);
    expect(csvText).toContain('Ouvrage Introuvable Total');
    expect(csvText).not.toContain('La Marque du diable');
  });

  it('v2.19.0 — POST /api/books/lookup interroge toutes les sources sur ISBN (Google Books/Inventaire si absent BnF), rejette les hallucinations d’import, privilégie FR-first et rattache les notices préliminaires (Alix T.45) en Couche 3 jusque dans getBookDetail', async () => {
    const db2 = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db2, path.resolve(process.cwd(), 'migrations'));
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-v219-'));
    const covers2 = path.join(tmp2, 'covers');
    fs.mkdirSync(covers2, { recursive: true });

    try {
      const gbIsbnSpy = { calls: 0 };
      const mock2: BibliographicConnectors = {
        bnf: {
          async lookupByIsbn(isbn13) {
            // Alix T.44 (notice complète BnF créant la série Alix — clé ISBN-13 valide)
            if (isbn13 === '9782203251236') {
              return {
                source: 'bnf',
                isbn13,
                title: 'Le royaume interdit',
                seriesName: 'Alix',
                seriesLinkKind: 'marc_ensemble_460',
                volumeNumber: '44',
                authors: ['Roger Seiter', 'Marc Jailloux'],
                scriptwriters: [],
                illustrators: [],
                publisher: 'Casterman',
                language: 'fre',
                rawSubjects: ['Bandes dessinées']
              };
            }
            // Alix T.45 (notice préliminaire 2026 938$n=COM : AUCUNE série ni tome !)
            if (isbn13 === '9782203292970') {
              return {
                source: 'bnf',
                isbn13,
                title: 'Le secret de César',
                authors: ['Marc Jailloux', 'Roger Seiter'],
                scriptwriters: [],
                illustrators: [],
                publisher: 'Casterman',
                publishYear: '2026',
                language: 'fre',
                rawSubjects: []
              };
            }
            // Châteaux Bordeaux T.2 sans ligature (L'oenologue vs L'œnologue)
            if (isbn13 === '9782723484541') {
              return {
                source: 'bnf',
                isbn13,
                title: "L'oenologue",
                seriesName: 'Châteaux Bordeaux',
                seriesLinkKind: 'marc_ensemble_460',
                volumeNumber: '2',
                authors: ['Éric Corbeyran', 'Espé'],
                scriptwriters: [],
                illustrators: [],
                publisher: 'Glénat',
                language: 'fre',
                rawSubjects: ['Bandes dessinées']
              };
            }
            return null;
          },
          async searchByTitleAndAuthor(title) {
            const q = title.toLowerCase();
            if (q.includes('ailleurs')) {
              return [
                {
                  source: 'bnf',
                  isbn13: '9782487369979',
                  title: "Une fleur venue d'ailleurs",
                  authors: ['Syuu', 'Mahoro Nishino'],
                  scriptwriters: [],
                  illustrators: [],
                  publisher: 'Mahô éditions',
                  language: 'fre',
                  rawSubjects: ['Manga']
                }
              ];
            }
            if (q.includes('ange') || q.includes('pierre')) {
              return [
                {
                  source: 'bnf',
                  isbn13: '9788408081180',
                  title: 'El juego del ángel',
                  seriesName: 'Le Cimetière des livres oubliés',
                  volumeNumber: '2',
                  authors: ['Carlos Ruiz Zafón'],
                  scriptwriters: [],
                  illustrators: [],
                  publisher: 'Planeta',
                  language: 'es',
                  rawSubjects: ['Roman']
                }
              ];
            }
            if (q.includes('bernard prince') || q.includes('frontiere')) {
              return [
                {
                  source: 'bnf',
                  isbn13: '9782205012620',
                  title: 'Le Port des fous',
                  seriesName: 'Bernard Prince',
                  seriesLinkKind: 'marc_ensemble_460',
                  volumeNumber: '3',
                  authors: ['Greg', 'Hermann'],
                  scriptwriters: [],
                  illustrators: [],
                  publisher: 'Dargaud',
                  language: 'fre',
                  rawSubjects: ['Bandes dessinées']
                }
              ];
            }
            if (q.includes('secret de c') || q.includes('alix')) {
              return [
                {
                  source: 'bnf',
                  isbn13: '9782203292970',
                  title: 'Le secret de César',
                  authors: ['Marc Jailloux', 'Roger Seiter'],
                  scriptwriters: [],
                  illustrators: [],
                  publisher: 'Casterman',
                  publishYear: '2026',
                  language: 'fre',
                  rawSubjects: []
                }
              ];
            }
            if (q.includes('chateaux bordeaux') || q.includes('oenologue') || q.includes('œnologue')) {
              return [
                {
                  source: 'bnf',
                  isbn13: '9782723484541',
                  title: "L'oenologue",
                  seriesName: 'Châteaux Bordeaux',
                  seriesLinkKind: 'marc_ensemble_460',
                  volumeNumber: '2',
                  authors: ['Éric Corbeyran', 'Espé'],
                  scriptwriters: [],
                  illustrators: [],
                  publisher: 'Glénat',
                  language: 'fre',
                  rawSubjects: ['Bandes dessinées']
                }
              ];
            }
            return [];
          },
          async searchByEnsembleId() { return []; },
          async sampleByCollectionName() { return []; }
        },
        sudoc: { async lookupByIsbn() { return null; } },
        inventaire: { async lookupByIsbn() { return null; }, async fetchSeriesWorks() { return []; } },
        wikidata: { async lookupWorkByQid() { return null; }, async fetchSeriesWorksByQid() { return []; } },
        googleBooks: {
          async lookupByIsbn(isbn13) {
            gbIsbnSpy.calls++;
            // ISBN absent de la BnF (ex. nouveauté Delcourt 9782413093336) mais connu de Google Books
            if (isbn13 === '9782413093336') {
              return {
                source: 'google_books',
                isbn13,
                title: 'Ailleurs - Tome 1',
                authors: ['Léo', 'Rodolphe', 'Louis Alloing'],
                scriptwriters: [],
                illustrators: [],
                publisher: 'Delcourt',
                publishYear: '2026',
                language: 'fr',
                rawSubjects: ['Bandes dessinées']
              };
            }
            return null;
          }
        },
        openLibrary: { async lookupByIsbn() { return null; } }
      };

      const ctx2 = createApp({
        db: db2,
        config: loadServerConfig({
          NODE_ENV: 'test',
          DATA_DIR: tmp2,
          COVERS_DIR: covers2,
          CRON_ENABLED: 'false'
        }),
        connectors: mock2,
        coverFetchImpl: async () => new Response(null, { status: 404 })
      });

      const reg = await ctx2.app.request('/api/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'V219Tester',
          email: 'v219@biblio.test',
          password: 'Password123!',
          gdprAccepted: true
        })
      });
      expect(reg.status).toBe(201);
      const cookie = extractCookie(reg);

      // 1. POST /api/books/lookup par ISBN absent de BnF -> doit trouver via Google Books (dernier recours)
      const lookupRes = await ctx2.app.request('/api/books/lookup', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ isbn: '9782413093336' })
      });
      expect(lookupRes.status).toBe(200);
      const lookupBody = (await lookupRes.json()) as { options: Array<{ isbn13: string; title: string; source: string }> };
      expect(lookupBody.options).toHaveLength(1);
      expect(lookupBody.options[0].isbn13).toBe('9782413093336');
      expect(lookupBody.options[0].title).toBe('Ailleurs - Tome 1');
      expect(gbIsbnSpy.calls).toBe(1);

      // 1b. Quota Google Books préservé : un ISBN trouvé par BnF ne consomme 0 requête Google Books !
      const bnfLookupRes = await ctx2.app.request('/api/books/lookup', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ isbn: '9782203251236' })
      });
      expect(bnfLookupRes.status).toBe(200);
      expect(gbIsbnSpy.calls).toBe(1);

      // 2. FR-first local : livre avec édition anglaise + édition française -> POST /api/books/lookup renvoie l'ISBN FR
      const nowIso = new Date().toISOString();
      const bouncerBook = ctx2.repos.catalogRepo.upsertBookAutomatic({
        id: 'bk_bouncer_t2',
        workCanonicalId: 'wd:Q999992',
        seriesId: null,
        title: 'La Pitié des bourreaux',
        normalizedTitle: 'la pitie des bourreaux',
        volumeNumber: 2,
        volumeLabel: '2',
        sortOrder: 2,
        isHorsSerie: false,
        isIntegral: false,
        includedVolumes: [],
        authors: ['Alejandro Jodorowsky', 'François Boucq'],
        scriptwriters: [],
        illustrators: [],
        publisher: 'Les Humanoïdes Associés',
        collectionName: null,
        publishYear: '2002',
        pageCount: 56,
        description: null,
        language: 'fr',
        mainCategory: 'BD',
        subgenres: [],
        coverKey: null,
        wikidataQid: null,
        inventaireUri: null,
        sourceOrigin: 'auto',
        now: nowIso
      });
      ctx2.repos.catalogRepo.upsertBookEdition({
        isbn13: '9781401203887',
        bookId: bouncerBook.id,
        publisher: 'DC Comics',
        collectionName: null,
        publishYear: '2003',
        pageCount: 56,
        coverKey: null,
        source: 'inventaire',
        now: nowIso
      });
      ctx2.repos.catalogRepo.upsertBookEdition({
        isbn13: '9782731661439',
        bookId: bouncerBook.id,
        publisher: 'Les Humanoïdes Associés',
        collectionName: null,
        publishYear: '2002',
        pageCount: 56,
        coverKey: null,
        source: 'bnf',
        now: nowIso
      });
      const frLookupRes = await ctx2.app.request('/api/books/lookup', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ title: 'La Pitié des bourreaux', author: 'Boucq' })
      });
      expect(frLookupRes.status).toBe(200);
      const frLookupBody = (await frLookupRes.json()) as { options: Array<{ isbn13: string }> };
      expect(frLookupBody.options[0]?.isbn13).toBe('9782731661439');

      // 3. Import combiné : Alix T.44 + Alix T.45 (notice préliminaire) + Châteaux Bordeaux T.2 (œ vs oe) + 3 hallucinations à rejeter
      const csv =
        'ISBN;Titre;Série;Tome;Auteur;Éditeur\r\n' +
        '9782203251236;Le royaume interdit;Alix;44;Seiter, Jailloux;Casterman\r\n' +
        ';Le secret de César;Alix;45;Seiter, Jailloux;Casterman\r\n' +
        ';L’œnologue;Chateaux Bordeaux;2;Corbeyran, Espé;Glénat\r\n' +
        ';Tome 1;Ailleurs;1;Léo, Allong;Delcourt\r\n' +
        ';Pierre-levée;Ange d’Yeu (L’);2;Davoz, Bègue;Paquet\r\n' +
        ';La frontière de l’enfer;Bernard Prince;3;Greg, Hermann;Lombard\r\n';

      const impRes = await ctx2.app.request('/api/me/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          filename: 'v219-guards.csv',
          contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
          defaultStatus: 'owned'
        })
      });
      expect(impRes.status).toBe(202);
      const { job } = (await impRes.json()) as { job: { id: string } };
      while (await ctx2.worker.processNextJob()) {
        // exécution
      }

      const reportRes = await ctx2.app.request(`/api/me/imports/${job.id}/report?bucket=certain`, {
        headers: { cookie }
      });
      expect(reportRes.status).toBe(200);
      const reportBody = (await reportRes.json()) as {
        report: {
          summary: { certainCount: number; doubtCount: number; failedCount: number };
          items: Array<{ rowNumber: number; resolvedBookId: string | null; matched: { seriesName: string | null; volumeNumber: number | null } | null }>;
        };
      };

      // Les 3 bons livres (Alix T.44, Alix T.45 préliminaire hérité Couche 3, Châteaux Bordeaux T.2 œ->oe) = 3 Succès certains, 0 Doute !
      // Les 3 hallucinations (Ailleurs -> Une fleur venue d'ailleurs, Ange d'Yeu -> El juego del ángel ES, Bernard Prince -> Le Port des fous) = 3 Échecs propres !
      const doubtCheckRes = await ctx2.app.request(`/api/me/imports/${job.id}/report?bucket=doubt`, {
        headers: { cookie }
      });
      const doubtCheckBody = (await doubtCheckRes.json()) as {
        report: { items: Array<{ rowNumber: number; doubtReasons: string[]; input: unknown; matched: unknown }> };
      };
      expect(doubtCheckBody.report.items).toEqual([]);
      expect(reportBody.report.summary).toMatchObject({ certainCount: 3, doubtCount: 0, failedCount: 3 });

      const alix45Item = reportBody.report.items.find((it) => it.rowNumber === 3)!;
      expect(alix45Item.matched?.seriesName).toBe('Alix');
      expect(alix45Item.matched?.volumeNumber).toBe(45);

      // 4. GET /api/books/:bookId sur Alix T.45 inclut bien T.45 dans seriesContext (ownedCount === 2, prevBookId = T.44)
      const detailRes = await ctx2.app.request(`/api/books/${alix45Item.resolvedBookId}`, {
        headers: { cookie }
      });
      expect(detailRes.status).toBe(200);
      const detailBody = (await detailRes.json()) as {
        book: { seriesId: string | null; volumeNumber: number | null };
        seriesContext: { seriesName: string; ownedCount: number; totalVolumes: number; prevBookId: string | null } | null;
      };
      expect(detailBody.book.seriesId).toBeTruthy();
      expect(detailBody.book.volumeNumber).toBe(45);
      expect(detailBody.seriesContext?.seriesName).toBe('Alix');
      expect(detailBody.seriesContext?.ownedCount).toBe(2);
      expect(detailBody.seriesContext?.prevBookId).toBeTruthy();
      // Les 3 ouvrages importés (trouvés par BnF) n'ont consommé AUCUN appel supplémentaire Google Books !
      expect(gbIsbnSpy.calls).toBe(1);
      ctx2.worker.stop();
    } finally {
      db2.close();
      fs.rmSync(tmp2, { recursive: true, force: true });
    }
  });

  it('rattrape les échecs d import via Gemini Search Grounding avec triple verrou serveur et quota IA journalier (v1.4.0-dev.1)', async () => {
    const db3 = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db3, path.resolve(process.cwd(), 'migrations'));
    const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-import-ai-rescue-'));
    try {
      const connectors: BibliographicConnectors = {
        bnf: {
          async lookupByIsbn(isbn) {
            if (isbn === '9782878811728') {
              return {
                source: 'bnf',
                isbn13: '9782878811728',
                title: 'Mais est donc Astérix ?',
                seriesName: 'Astérix',
                authors: ['Albert Uderzo'],
                scriptwriters: [],
                illustrators: ['Albert Uderzo'],
                publisher: 'Les Livres du dragon d’or',
                publishYear: '1998',
                rawSubjects: ['Bandes dessinées']
              };
            }
            if (isbn === '9782205051230') {
              return {
                source: 'bnf',
                isbn13: '9782205051230',
                title: 'Quelque part entre les ombres',
                seriesName: 'Blacksad',
                volumeNumber: '1',
                authors: ['Juan Díaz Canales', 'Juanjo Guarnido'],
                scriptwriters: ['Juan Díaz Canales'],
                illustrators: ['Juanjo Guarnido'],
                publisher: 'Dargaud',
                rawSubjects: ['Bandes dessinées']
              };
            }
            return null;
          },
          async searchByEnsembleId() { return []; },
          async searchBySeriesName() { return { discoveredEnsembleIds: [], works: [] }; },
          async sampleByCollectionName() { return []; },
          async searchByTitleAndAuthor() { return []; }
        },
        sudoc: { async lookupByIsbn() { return null; } },
        inventaire: { async lookupByIsbn() { return null; }, async fetchSeriesWorks() { return []; } },
        wikidata: { async lookupWorkByQid() { return null; }, async fetchSeriesWorksByQid() { return []; } },
        googleBooks: { async lookupByIsbn() { return null; } },
        openLibrary: { async lookupByIsbn() { return null; } }
      };

      const mockGemini = {
        isConfigured: () => true,
        async extractBooksFromImage() { return []; },
        async lookupMissingIsbnsWithWebSearch(input: { items: Array<{ rowNumber: number }> }) {
          return input.items.map((it) => {
            if (it.rowNumber === 2) {
              // Bon ISBN réel vérifiable
              return { rowNumber: 2, isbn13: '9782878811728', foundTitle: 'Mais où est donc Astérix ?', confidence: 'high' as const };
            }
            if (it.rowNumber === 3) {
              // ISBN valide mais livre totalement incohérent (Blacksad au lieu de B. Clavel) -> doit être rejeté par Verrou 3 !
              return { rowNumber: 3, isbn13: '9782205051230', foundTitle: 'Blacksad', confidence: 'medium' as const };
            }
            if (it.rowNumber === 4) {
              // Clé EAN-13 invalide -> rejeté par Verrou 1 !
              return { rowNumber: 4, isbn13: '9782800000000', confidence: 'low' as const };
            }
            return { rowNumber: it.rowNumber, isbn13: null, confidence: 'low' as const };
          });
        }
      };

      const ctx3 = createApp({
        db: db3,
        config: loadServerConfig({
          NODE_ENV: 'test',
          DATA_DIR: tmp3,
          COVERS_DIR: tmp3,
          ADMIN_EMAIL: 'admin@biblio.test',
          GEMINI_API_KEY: 'test-gemini-key',
          DAILY_AI_QUOTA: '1'
        }),
        connectors,
        geminiConnector: mockGemini,
        coverFetchImpl: (async () => new Response('', { status: 404 })) as typeof fetch
      });

      // Inscrit d'abord un admin pour que notre testeur soit un utilisateur standard soumis au quota journalier 1/jour
      await ctx3.app.request('/api/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'AdminChef',
          email: 'admin@biblio.test',
          password: 'Password123',
          gdprAccepted: true
        })
      });

      const reg = await ctx3.app.request('/api/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'RolandTest',
          email: 'roland-ai@biblio.test',
          password: 'Password123',
          gdprAccepted: true
        })
      });
      const cookie = extractCookie(reg);

      const csv = [
        'Série;Titre;Auteur',
        'Astérix;Mais où est donc Astérix?;Uderzo',
        'B.Clavel;La lumière du lac;Malik',
        'Godefroy de Bouillon;Le 7ème éclair;Rappé, Cayman',
        'Costa;Tusk connection;Jarry'
      ].join('\n');

      const impRes = await ctx3.app.request('/api/me/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          filename: 'roland-4-echecs.csv',
          contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
          defaultStatus: 'owned'
        })
      });
      expect(impRes.status).toBe(202);
      const { job: importJob } = (await impRes.json()) as { job: { id: string } };
      while (await ctx3.worker.processNextJob()) {
        // import initial -> 4 échecs
      }

      const beforeReport = (await (
        await ctx3.app.request(`/api/me/imports/${importJob.id}/report?bucket=failed`, { headers: { cookie } })
      ).json()) as {
        report: {
          summary: { failedCount: number };
          aiRescue?: { configured: boolean; eligibleCount: number; batchSize: number };
        };
      };
      expect(beforeReport.report.summary.failedCount).toBe(4);
      expect(beforeReport.report.aiRescue).toMatchObject({ configured: true, eligibleCount: 4, batchSize: 5 });

      // Lancement du rattrapage IA Web (1 paquet de 4 livres -> consomme 1 crédit journalier sur 1)
      const rescueStartRes = await ctx3.app.request(`/api/me/imports/${importJob.id}/ai-rescue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({})
      });
      expect(rescueStartRes.status).toBe(201);
      const { job: rescueJob } = (await rescueStartRes.json()) as { job: { id: string } };

      while (await ctx3.worker.processNextJob()) {
        // exécute collection_import_ai_rescue + éventuel series_expand
      }

      // Vérifie le rapport mis à jour : 1 seul livre rattrapé (Mais est donc Astérix ?), 3 restés en échec (Blacksad rejeté + EAN invalide + null)
      const afterReport = (await (
        await ctx3.app.request(`/api/me/imports/${importJob.id}/report?bucket=all`, { headers: { cookie } })
      ).json()) as {
        report: {
          summary: { certainCount: number; doubtCount: number; failedCount: number };
          aiRescue?: { eligibleCount: number; triedCount: number };
        };
      };
      expect(afterReport.report.summary.certainCount + afterReport.report.summary.doubtCount).toBe(1);
      expect(afterReport.report.summary.failedCount).toBe(3);
      expect(afterReport.report.aiRescue).toMatchObject({ eligibleCount: 0, triedCount: 3 });

      // Vérifie la bibliothèque : Astérix ajouté, Blacksad JAMAIS ajouté !
      const pullBody = (await (
        await ctx3.app.request('/api/sync/pull', { headers: { cookie } })
      ).json()) as { books: Array<{ title: string; ownershipStatus: string }> };
      const ownedTitles = pullBody.books.filter((b) => b.ownershipStatus === 'owned').map((b) => b.title);
      expect(ownedTitles).toContain('Mais est donc Astérix ?');
      expect(ownedTitles).not.toContain('Quelque part entre les ombres');

      // Vérifie le quota IA journalier épuisé (1/1 utilisé -> 0 restant -> 429 si on relance)
      const meBody = (await (await ctx3.app.request('/api/me', { headers: { cookie } })).json()) as {
        profile: { aiQuota: { used: number; limit: number; remaining: number; dayKey?: string } };
      };
      expect(meBody.profile.aiQuota).toMatchObject({ used: 1, limit: 1, remaining: 0 });
      expect(meBody.profile.aiQuota.dayKey).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      const secondRescueRes = await ctx3.app.request(`/api/me/imports/${importJob.id}/ai-rescue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ retryAlreadyTried: true })
      });
      expect(secondRescueRes.status).toBe(429);

      // Vérifie le log pipeline_logs du rattrapage IA Web
      const rescueLogs = db3.all<{ step: string; status: string }>(
        `SELECT step, status FROM pipeline_logs WHERE stage = 'import_ai_rescue' AND trace_id = ?`,
        [rescueJob.id]
      );
      expect(rescueLogs.some((l) => l.step === 'gemini_search_batch' && l.status === 'ok')).toBe(true);
      expect(rescueLogs.some((l) => l.step === 'verify_coherence' && l.status === 'warn')).toBe(true);

      ctx3.worker.stop();
    } finally {
      db3.close();
      fs.rmSync(tmp3, { recursive: true, force: true });
    }
  });

  it('exécute le rattrapage IA en 2 temps (Passe 1 faute corrigée sur catalogues gratuits sans Search -> Passe 2 Google Search uniquement sur irréductibles) et respecte les coupe-circuits globaux', async () => {
    const db4 = new SqliteDatabaseAdapter(':memory:');
    const tmp4 = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-ai-2pass-test-'));
    try {
      applySqlMigrations(db4, path.resolve(process.cwd(), 'migrations'));

      const connectors: BibliographicConnectors = {
        bnf: {
          async lookupByIsbn(isbn) {
            if (isbn === '9791034770540') {
              return {
                source: 'bnf',
                isbn13: '9791034770540',
                title: "Le Centile d'or",
                seriesName: 'Largo Winch',
                volumeNumber: '24',
                authors: ['Philippe Francq', 'Éric Giacometti'],
                scriptwriters: ['Éric Giacometti'],
                illustrators: ['Philippe Francq'],
                publisher: 'Dupuis',
                publishYear: '2023',
                rawSubjects: ['Bandes dessinées']
              };
            }
            if (isbn === '9782203001053') {
              return {
                source: 'bnf',
                isbn13: '9782203001053',
                title: 'Le rayon de la mort',
                seriesName: 'Lefranc',
                volumeNumber: '37',
                authors: ['Roger Seiter', 'Régric'],
                scriptwriters: ['Roger Seiter'],
                illustrators: ['Régric'],
                publisher: 'Casterman',
                publishYear: '2026',
                rawSubjects: ['Bandes dessinées']
              };
            }
            return null;
          },
          async searchByEnsembleId() { return []; },
          async searchBySeriesName() { return { discoveredEnsembleIds: [], works: [] }; },
          async sampleByCollectionName() { return []; },
          async searchByTitleAndAuthor(titleQuery) {
            // La BnF ne connaît que la bonne orthographe "Centile", PAS la faute Excel "centille" !
            if (/centile/i.test(titleQuery) && !/centille/i.test(titleQuery)) {
              return [
                {
                  source: 'bnf',
                  isbn13: '9791034770540',
                  title: "Le Centile d'or",
                  seriesName: 'Largo Winch',
                  volumeNumber: '24',
                  authors: ['Philippe Francq', 'Éric Giacometti'],
                  scriptwriters: ['Éric Giacometti'],
                  illustrators: ['Philippe Francq'],
                  publisher: 'Dupuis',
                  publishYear: '2023',
                  rawSubjects: ['Bandes dessinées']
                }
              ];
            }
            return [];
          }
        },
        sudoc: { async lookupByIsbn() { return null; } },
        inventaire: { async lookupByIsbn() { return null; }, async fetchSeriesWorks() { return []; } },
        wikidata: { async lookupWorkByQid() { return null; }, async fetchSeriesWorksByQid() { return []; } },
        googleBooks: { async lookupByIsbn() { return null; } },
        openLibrary: { async lookupByIsbn() { return null; } }
      };

      const pass2ReceivedRowNumbers: number[] = [];
      let simulateFreeTierBlock = false;

      const mockGemini = {
        isConfigured: () => true,
        async extractBooksFromImage() { return []; },
        async rewriteMissingBooksForCatalogSearch(input: { items: Array<{ rowNumber: number }> }) {
          return input.items.map((it) => {
            if (it.rowNumber === 2) {
              return {
                rowNumber: 2,
                cleanSeries: 'Largo Winch',
                cleanVolumeNumber: '24',
                cleanTitle: "Le Centile d'or",
                cleanAuthor: 'Philippe Francq',
                cleanPublisher: 'Dupuis',
                searchQueries: ["Largo Winch Le Centile d'or"],
                reason: 'Correction centille -> Centile'
              };
            }
            return {
              rowNumber: it.rowNumber,
              cleanSeries: 'Lefranc',
              cleanVolumeNumber: '37',
              cleanTitle: 'Le rayon de la mort',
              cleanAuthor: 'Seiter',
              cleanPublisher: 'Casterman',
              searchQueries: ['Lefranc Le rayon de la mort'],
              reason: null
            };
          });
        },
        async lookupMissingIsbnsWithWebSearch(input: {
          items: Array<{ rowNumber: number }>;
          onDiagnostics?: (diag: {
            modelUsed: string | null;
            durationMs: number;
            webSearchQueries: string[];
            groundingUrls: string[];
            rawOutput: string;
            attempts: Array<{ modelId: string; enhanced: boolean; status: number; durationMs: number; error?: string }>;
          }) => void;
        }) {
          pass2ReceivedRowNumbers.push(...input.items.map((x) => x.rowNumber));
          if (simulateFreeTierBlock) {
            throw new GeminiSearchGroundingUnavailableError('429 Free Tier', [
              { modelId: 'gemini-3.5-flash-lite', enhanced: true, status: 429, durationMs: 120, error: 'RESOURCE_EXHAUSTED' }
            ]);
          }
          input.onDiagnostics?.({
            modelUsed: 'gemini-3.5-flash-lite',
            durationMs: 420,
            webSearchQueries: ['Lefranc 37 Le rayon de la mort ISBN', 'Casterman Lefranc 37'],
            groundingUrls: ['https://www.bedetheque.com/lefranc-37'],
            rawOutput: '[]',
            attempts: [{ modelId: 'gemini-3.5-flash-lite', enhanced: true, status: 200, durationMs: 420 }]
          });
          return input.items.map((it) => ({
            rowNumber: it.rowNumber,
            isbn13: it.rowNumber === 3 ? '9782203001053' : null,
            foundTitle: 'Le rayon de la mort',
            confidence: 'high' as const
          }));
        }
      };

      const ctx4 = createApp({
        db: db4,
        config: loadServerConfig({
          NODE_ENV: 'test',
          DATA_DIR: tmp4,
          COVERS_DIR: tmp4,
          ADMIN_EMAIL: 'admin@biblio.test',
          GEMINI_API_KEY: 'test-gemini-key',
          DAILY_AI_QUOTA: '5',
          MONTHLY_GLOBAL_AI_CAP: '2',
          MONTHLY_GLOBAL_SEARCH_CAP: '2'
        }),
        connectors,
        geminiConnector: mockGemini,
        coverFetchImpl: (async () => new Response('', { status: 404 })) as typeof fetch
      });

      const adminReg = await ctx4.app.request('/api/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: 'AdminBudget',
          email: 'admin@biblio.test',
          password: 'Password123',
          gdprAccepted: true
        })
      });
      const adminCookie = extractCookie(adminReg);

      // 1. Import avec 2 échecs : ligne 2 faute d'orthographe ("centille"), ligne 3 irréductible (absent recherche texte BnF)
      const csv = [
        'Série;Tome;Titre;Auteur',
        "Largo Winch;24;Le centille d'or;Francq",
        'Lefranc;37;Le rayon de la mort;Seiter'
      ].join('\n');

      const impRes = await ctx4.app.request('/api/me/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({
          filename: 'roland-2-pass.csv',
          contentBase64: Buffer.from(csv, 'utf8').toString('base64'),
          defaultStatus: 'owned'
        })
      });
      expect(impRes.status).toBe(202);
      const { job: importJob } = (await impRes.json()) as { job: { id: string } };
      while (await ctx4.worker.processNextJob()) {
        // import initial -> 2 échecs
      }

      // 2. Lance le rattrapage IA : ligne 2 doit être sauvée en Passe 1 (0 Search), SEULE ligne 3 va en Passe 2 (2 req. Search)
      const rescueRes = await ctx4.app.request(`/api/me/imports/${importJob.id}/ai-rescue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({})
      });
      expect(rescueRes.status).toBe(201);
      const { job: rescueJob } = (await rescueRes.json()) as { job: { id: string } };
      while (await ctx4.worker.processNextJob()) {
        // rattrapage 2 passes
      }

      // Seule la ligne 3 irréductible a été envoyée à Google Search Grounding (économie de quota Search !)
      expect(pass2ReceivedRowNumbers).toEqual([3]);

      const rescueRow = ctx4.repos.jobRepo.findJobById(rescueJob.id)!;
      const rescuePayload = JSON.parse(rescueRow.result_json!) as {
        rescuedCount: number;
        pass1RescuedCount: number;
        pass2RescuedCount: number;
        certainRescuedCount: number;
        doubtRescuedCount: number;
        searchQueriesUsed: number;
      };
      expect(rescuePayload).toMatchObject({
        rescuedCount: 2,
        pass1RescuedCount: 1,
        pass2RescuedCount: 1,
        certainRescuedCount: 0,
        doubtRescuedCount: 2,
        searchQueriesUsed: 2
      });

      // Tous les livres retrouvés par IA basculent dans « Doutes à vérifier » avec le badge `ai_rescued`
      const doubtRep = (await (
        await ctx4.app.request(`/api/me/imports/${importJob.id}/report?bucket=doubt`, { headers: { cookie: adminCookie } })
      ).json()) as {
        report: { summary: { certainCount: number; doubtCount: number; failedCount: number }; items: Array<{ doubtReasons: string[] }> };
      };
      expect(doubtRep.report.summary).toMatchObject({ certainCount: 0, doubtCount: 2, failedCount: 0 });
      expect(doubtRep.report.items.every((it) => it.doubtReasons.includes('ai_rescued'))).toBe(true);

      // Vérifie la remontée du budget global mensuel dans GET /api/admin/overview (1/2 appels IA, 2/2 req. Search)
      const ovRes = await ctx4.app.request('/api/admin/overview', { headers: { cookie: adminCookie } });
      expect(ovRes.status).toBe(200);
      const ovBody = (await ovRes.json()) as {
        overview: {
          aiGlobalBudget?: { aiCallsUsed: number; aiCallsCap: number; searchQueriesUsed: number; searchQueriesCap: number };
        };
      };
      expect(ovBody.overview.aiGlobalBudget).toMatchObject({
        aiCallsUsed: 1,
        aiCallsCap: 2,
        searchQueriesUsed: 2,
        searchQueriesCap: 2
      });

      // 3. Nouvel import d'1 livre irréductible : MONTHLY_GLOBAL_SEARCH_CAP (2/2) est atteint -> Passe 2 sautée proprement
      //    (consomme le 2e appel IA global sur 2), puis une 3e tentative est bloquée en 429 AI_GLOBAL_BUDGET_EXCEEDED même pour l'admin !
      const csv2 = ['Série;Tome;Titre;Auteur', 'Inconnue;9;Introuvable;Anonyme'].join('\n');
      const imp2Res = await ctx4.app.request('/api/me/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({
          filename: 'cap-test.csv',
          contentBase64: Buffer.from(csv2, 'utf8').toString('base64'),
          defaultStatus: 'owned'
        })
      });
      const { job: importJob2 } = (await imp2Res.json()) as { job: { id: string } };
      while (await ctx4.worker.processNextJob()) {
        // import 2
      }

      const rescue2Res = await ctx4.app.request(`/api/me/imports/${importJob2.id}/ai-rescue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({})
      });
      expect(rescue2Res.status).toBe(201);
      const { job: rescueJob2 } = (await rescue2Res.json()) as { job: { id: string } };
      while (await ctx4.worker.processNextJob()) {
        // passe 1 tourne, passe 2 coupée par MONTHLY_GLOBAL_SEARCH_CAP
      }
      const rescue2Payload = JSON.parse(ctx4.repos.jobRepo.findJobById(rescueJob2.id)!.result_json!) as {
        searchGroundingSkippedReason: string | null;
      };
      expect(rescue2Payload.searchGroundingSkippedReason).toBe('global_cap_reached');
      // Google Search n'a PAS été appelé une 2e fois !
      expect(pass2ReceivedRowNumbers).toEqual([3]);

      // Plafond global IA (2/2) atteint -> HTTP 429 même pour un admin !
      const blockedRes = await ctx4.app.request(`/api/me/imports/${importJob2.id}/ai-rescue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ retryAlreadyTried: true })
      });
      expect(blockedRes.status).toBe(429);

      // 4. Vérifie aussi la bascule gracieuse Free Tier (Passe 2 renvoie GeminiSearchGroundingUnavailableError -> Passe 1 sauve sans planter)
      db4.run('UPDATE ai_global_monthly_usage SET ai_calls_used = 0, search_queries_used = 0');
      simulateFreeTierBlock = true;
      const rescue3Res = await ctx4.app.request(`/api/me/imports/${importJob2.id}/ai-rescue`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ retryAlreadyTried: true })
      });
      expect(rescue3Res.status).toBe(201);
      const { job: rescueJob3 } = (await rescue3Res.json()) as { job: { id: string } };
      while (await ctx4.worker.processNextJob()) {
        // exécute avec bascule gracieuse Free Tier
      }
      const rescue3Row = ctx4.repos.jobRepo.findJobById(rescueJob3.id)!;
      expect(rescue3Row.status).toBe('done');
      const rescue3Payload = JSON.parse(rescue3Row.result_json!) as {
        searchGroundingSkippedReason: string | null;
        errorMessage: string | null;
      };
      expect(rescue3Payload.searchGroundingSkippedReason).toBe('provider_quota_or_free_tier');
      expect(rescue3Payload.errorMessage).toBeNull();

      ctx4.worker.stop();
    } finally {
      db4.close();
      fs.rmSync(tmp4, { recursive: true, force: true });
    }
  });
});

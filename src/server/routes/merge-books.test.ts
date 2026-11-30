// src/server/routes/merge-books.test.ts
// Tests d'intégration : fusion de 2 tomes / livres en un seul (POST /api/library/books/merge) en Couche 3 Foyer.

import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabaseAdapter } from '../db/sqlite.adapter';
import { applySqlMigrations } from '../db/migrator';
import { loadServerConfig } from '../config';
import { createApp } from '../app';

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') || '';
  const m = raw.match(/biblio_session=([^;]+)/);
  if (!m) throw new Error('Cookie biblio_session absent');
  return `biblio_session=${m[1]}`;
}

describe('Fusion de 2 tomes en un seul (POST /api/library/books/merge)', () => {
  let db: SqliteDatabaseAdapter;
  let appCtx: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, path.resolve(process.cwd(), 'migrations'));
    const config = loadServerConfig({ NODE_ENV: 'test' });
    appCtx = createApp({ db, config });
  });

  afterEach(() => {
    appCtx.worker.stop();
    db.close();
  });

  it('consolide statut, prêts, réservations cadeau, lectures multi-membres, applique les choix Couche 3 et masque le doublon dans la série sans toucher les autres foyers', async () => {
    const now = '2026-05-01T10:00:00.000Z';

    // 1. Seed couvertures + série + 2 éditions distinctes représentant le même tome 1 dans le Catalogue Central
    db.run(
      `INSERT INTO covers (cover_key, file_path, created_at, last_referenced_at)
       VALUES
         ('cov_old', 'cov_old.webp', ?, ?),
         ('cov_new', 'cov_new.webp', ?, ?)`,
      [now, now, now, now]
    );
    db.run(
      `INSERT INTO franchises (id, canonical_name, normalized_key, created_at, updated_at)
       VALUES ('fr_1', 'Astérix', 'asterix', ?, ?)`,
      [now, now]
    );
    db.run(
      `INSERT INTO series (id, franchise_id, canonical_name, normalized_key, is_complete_expanded, created_at, updated_at)
       VALUES ('ser_1', 'fr_1', 'Astérix', 'asterix', 1, ?, ?)`,
      [now, now]
    );
    db.run(
      `INSERT INTO books (id, work_canonical_id, series_id, volume_number, volume_label, sort_order, title, normalized_title, authors_json, publisher, publish_year, main_category, subgenres_json, cover_key, created_at, updated_at)
       VALUES
         ('bk_old', 'work_old', 'ser_1', '1', '1', 1, 'Astérix le Gaulois (ancienne édition)', 'asterix le gaulois ancienne edition', '["René Goscinny","Albert Uderzo"]', 'Dargaud', 1961, 'BD', '["Humour"]', 'cov_old', ?, ?),
         ('bk_new', 'work_new', 'ser_1', '1', '1', 1, 'Astérix le Gaulois', 'asterix le gaulois', '["René Goscinny","Albert Uderzo"]', 'Hachette', 2004, 'BD', '["Humour","Aventure"]', 'cov_new', ?, ?)`,
      [now, now, now, now]
    );

    // 2. Foyer 1 (Membre A + Membre B) et Foyer 2 indépendant (Membre C)
    const regA = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'MembreA',
        email: 'a@merge.test',
        password: 'Password123',
        gdprAccepted: true
      })
    });
    const cookieA = extractCookie(regA);
    const dataA = (await regA.json()) as {
      profile: { userId: string; library: { id: string; familyInviteCode: string } };
    };

    const regB = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'MembreB',
        email: 'b@merge.test',
        password: 'Password123',
        gdprAccepted: true,
        inviteCode: dataA.profile.library.familyInviteCode
      })
    });
    const cookieB = extractCookie(regB);
    const dataB = (await regB.json()) as { profile: { userId: string } };

    const regC = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'MembreC',
        email: 'c@merge.test',
        password: 'Password123',
        gdprAccepted: true
      })
    });
    const cookieC = extractCookie(regC);

    // Foyer 1 : bk_new en wishlist, bk_old possédé + prêté à Paul + lu par Membre B ; Membre A a noté bk_new
    const wishRes = await appCtx.app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieA },
      body: JSON.stringify({ bookIds: ['bk_new'], status: 'wish' })
    });
    expect(wishRes.status).toBe(200);

    const ownedRes = await appCtx.app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieA },
      body: JSON.stringify({ bookIds: ['bk_old'], status: 'owned' })
    });
    expect(ownedRes.status).toBe(200);

    const lendRes = await appCtx.app.request('/api/loans', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieA },
      body: JSON.stringify({ bookIds: ['bk_old'], borrowerName: 'Paul', notes: 'Prêt vacances' })
    });
    expect(lendRes.status).toBe(201);

    const readARes = await appCtx.app.request('/api/reading/bk_new', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: cookieA },
      body: JSON.stringify({ status: 'reading', rating: 4, notes: 'Note A' })
    });
    expect(readARes.status).toBe(200);

    const readBRes = await appCtx.app.request('/api/reading/bk_old', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: cookieB },
      body: JSON.stringify({ status: 'read', rating: 5, notes: 'Chef-d-oeuvre (B)' })
    });
    expect(readBRes.status).toBe(200);

    // Foyer 2 possède bk_old (doit rester totalement intact)
    const ownedCRes = await appCtx.app.request('/api/library/books/batch-status', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieC },
      body: JSON.stringify({ bookIds: ['bk_old'], status: 'owned' })
    });
    expect(ownedCRes.status).toBe(200);

    // 3. Fusion dans Foyer 1 : on garde bk_new comme fiche principale mais on choisit l'éditeur & couverture de bk_old
    const mergeRes = await appCtx.app.request('/api/library/books/merge', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieA },
      body: JSON.stringify({
        keepBookId: 'bk_new',
        dropBookId: 'bk_old',
        overrides: {
          publisher: 'Dargaud',
          publishYear: '1961',
          coverKey: 'cov_old'
        }
      })
    });
    expect(mergeRes.status).toBe(200);
    const mergeData = (await mergeRes.json()) as {
      ok: boolean;
      keepBookId: string;
      dropBookId: string;
      book: {
        id: string;
        ownershipStatus: string;
        publisher: string | null;
        publishYear: string | null;
        coverKey: string | null;
        activeLoan: { borrowerName: string } | null;
      };
    };

    expect(mergeData.ok).toBe(true);
    expect(mergeData.keepBookId).toBe('bk_new');
    expect(mergeData.dropBookId).toBe('bk_old');
    // Statut consolidé owned > wish
    expect(mergeData.book.ownershipStatus).toBe('owned');
    // Prêt actif transféré sur bk_new
    expect(mergeData.book.activeLoan?.borrowerName).toBe('Paul');
    // Surcharges Couche 3 appliquées
    expect(mergeData.book.publisher).toBe('Dargaud');
    expect(mergeData.book.publishYear).toBe('1961');
    expect(mergeData.book.coverKey).toBe('cov_old');

    // 4. Vérification des lectures multi-membres : Membre A garde ses notes, Membre B récupère sa lecture sur bk_new
    const detailA = await appCtx.app.request('/api/books/bk_new', {
      headers: { cookie: cookieA }
    });
    const detailAData = (await detailA.json()) as {
      book: { readingState: { status: string; rating: number | null; notes: string | null } | null };
    };
    expect(detailAData.book.readingState).toMatchObject({ status: 'reading', rating: 4, notes: 'Note A' });

    const detailB = await appCtx.app.request('/api/books/bk_new', {
      headers: { cookie: cookieB }
    });
    const detailBData = (await detailB.json()) as {
      book: { readingState: { status: string; rating: number | null; notes: string | null } | null };
    };
    expect(detailBData.book.readingState).toMatchObject({ status: 'read', rating: 5, notes: 'Chef-d-oeuvre (B)' });

    // 5. Dans la fiche série du Foyer 1, bk_old a totalement disparu (masqué en Couche 3 via hiddenSeriesIds)
    const ser1Res = await appCtx.app.request('/api/series/ser_1', {
      headers: { cookie: cookieA }
    });
    const ser1Data = (await ser1Res.json()) as { books: Array<{ id: string }> };
    expect(ser1Data.books.map((b) => b.id)).toEqual(['bk_new']);

    // 6. Dans le Foyer 2, bk_old est toujours présent dans la série et dans le Catalogue Central !
    const ser2Res = await appCtx.app.request('/api/series/ser_1', {
      headers: { cookie: cookieC }
    });
    const ser2Data = (await ser2Res.json()) as { books: Array<{ id: string }> };
    expect(ser2Data.books.map((b) => b.id).sort()).toEqual(['bk_new', 'bk_old']);

    // Vérifie que user_reading_states de Membre B n'est plus sur bk_old
    const orphanRead = db.get<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM user_reading_states WHERE user_id = ? AND book_id = ?',
      [dataB.profile.userId, 'bk_old']
    );
    expect(orphanRead?.cnt).toBe(0);
  });

  it('supprime proprement une fiche manuelle privée orpheline lors de la fusion et rejette keepBookId === dropBookId', async () => {
    const reg = await appCtx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'Solo',
        email: 'solo@merge.test',
        password: 'Password123',
        gdprAccepted: true
      })
    });
    const cookie = extractCookie(reg);

    // Crée 2 fiches manuelles privées
    const create1 = await appCtx.app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        title: 'Animal Jack T.7 officiel',
        authors: ['Kid Toussaint'],
        ownershipStatus: 'owned'
      })
    });
    const b1 = ((await create1.json()) as { book: { id: string } }).book;

    const create2 = await appCtx.app.request('/api/books/manual', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        title: 'Animal Jack T.7 brouillon',
        authors: ['Kid Toussaint'],
        ownershipStatus: 'owned'
      })
    });
    const b2 = ((await create2.json()) as { book: { id: string } }).book;

    // Erreur 400 si identique
    const sameRes = await appCtx.app.request('/api/library/books/merge', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ keepBookId: b1.id, dropBookId: b1.id })
    });
    expect(sameRes.status).toBe(400);

    // Fusion valide -> supprime b2 (manuel privé orphelin)
    const okRes = await appCtx.app.request('/api/library/books/merge', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ keepBookId: b1.id, dropBookId: b2.id })
    });
    expect(okRes.status).toBe(200);

    const droppedRow = db.get<{ id: string }>('SELECT id FROM books WHERE id = ?', [b2.id]);
    expect(droppedRow).toBeNull();
  });
});

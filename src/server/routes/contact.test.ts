// src/server/routes/contact.test.ts
// Tests d'intégration du formulaire de contact (/api/contact) et du connecteur mail unifié (SMTP / Resend / fallback).

import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabaseAdapter } from '../db/sqlite.adapter';
import { applySqlMigrations } from '../db/migrator';
import { loadServerConfig } from '../config';
import { createApp } from '../app';
import { createMailConnector } from '../connectors/mail.connector';
import type { MailMessage, MailSender } from '../connectors/resend.connector';

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

describe('POST /api/contact & connecteur mail unifié (v2.8.0)', () => {
  let db: SqliteDatabaseAdapter;
  let sentEmails: MailMessage[];
  let ctx: ReturnType<typeof createApp>;

  beforeEach(() => {
    db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, path.resolve(process.cwd(), 'migrations'));
    sentEmails = [];
    const mockMailSender: MailSender = {
      async sendEmail(msg) {
        sentEmails.push(msg);
        return { sent: true, providerId: `mock_${sentEmails.length}` };
      }
    };
    const config = loadServerConfig({
      NODE_ENV: 'test',
      ADMIN_EMAIL: 'admin@mabibliocloud.fr',
      CONTACT_EMAIL: 'contact@mabibliocloud.fr',
      JWT_SECRET: 'test-secret-contact',
      CRON_ENABLED: 'false'
    });
    ctx = createApp({ db, config, mailSender: mockMailSender });
  });

  afterEach(() => {
    db.close();
  });

  it('transmet un message anonyme depuis /login avec replyTo et échappement HTML anti-XSS', async () => {
    const res = await ctx.app.request('/api/contact', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': '203.0.113.10'
      },
      body: JSON.stringify({
        email: 'proche@exemple.fr',
        senderName: 'Marc <script>',
        category: 'bug',
        subject: 'Impossible de me connecter',
        message: 'Bonjour, j’ai une erreur <img src=x onerror=alert(1)> sur mon téléphone.',
        pageUrl: '/login'
      })
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      delivered: boolean;
      threadId: string | null;
      publicToken: string | null;
    };
    expect(json.ok).toBe(true);
    expect(json.delivered).toBe(true);
    expect(json.threadId).toMatch(/^cth_[a-f0-9]+$/);
    expect(json.publicToken).toMatch(/^[a-f0-9]{32}$/);
    expect(sentEmails).toHaveLength(1);

    const mail = sentEmails[0];
    expect(mail.to).toBe('contact@mabibliocloud.fr');
    expect(mail.replyTo).toBe('proche@exemple.fr');
    expect(mail.subject).toContain('Signalement de bug');
    expect(mail.subject).toContain('Impossible de me connecter');
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).not.toContain('<img src=x');
    expect(mail.html).toContain('&lt;script&gt;');
    expect(mail.html).toContain('/login');
    expect(mail.html).toContain(`https://mabibliocloud.fr/admin?tab=messages&amp;thread=${json.threadId}`);
    expect(mail.text).toContain(`https://mabibliocloud.fr/admin?tab=messages&thread=${json.threadId}`);
  });

  it('enrichit automatiquement le contexte avec le compte connecté', async () => {
    const regRes = await ctx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'roland',
        email: 'roland@exemple.fr',
        password: 'Password123!',
        gdprAccepted: true
      })
    });
    expect(regRes.status).toBe(201);
    const cookie = extractCookie(regRes);

    const res = await ctx.app.request('/api/contact', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        email: 'roland@exemple.fr',
        category: 'suggestion',
        message: 'Super application, une idée pour la page de collection !',
        pageUrl: '/profile'
      })
    });
    expect(res.status).toBe(200);
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0].html).toContain('roland');
    expect(sentEmails[0].html).toContain('Connecté');
    expect(sentEmails[0].replyTo).toBe('roland@exemple.fr');
  });

  it('ignore silencieusement les soumissions honeypot sans envoyer d’e-mail et applique le rate-limit (429)', async () => {
    // 1. Honeypot rempli -> 200 silencieux, 0 mail envoyé
    const spamRes = await ctx.app.request('/api/contact', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.7' },
      body: JSON.stringify({
        email: 'bot@spam.test',
        category: 'other',
        message: 'Achetez mes produits pas chers ici maintenant !',
        website: 'https://spam.example'
      })
    });
    expect(spamRes.status).toBe(200);
    expect(sentEmails).toHaveLength(0);

    // 2. Rate-limit : 3 envois autorisés puis 429 au 4e dans la fenêtre
    for (let i = 1; i <= 3; i++) {
      const okRes = await ctx.app.request('/api/contact', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.99' },
        body: JSON.stringify({
          email: 'user@exemple.fr',
          category: 'question',
          message: `Message légitime numéro ${i} suffisamment long.`
        })
      });
      expect(okRes.status).toBe(200);
    }
    expect(sentEmails).toHaveLength(3);

    const limitedRes = await ctx.app.request('/api/contact', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.99' },
      body: JSON.stringify({
        email: 'user@exemple.fr',
        category: 'question',
        message: 'Quatrième message trop rapproché qui doit être limité.'
      })
    });
    expect(limitedRes.status).toBe(429);
    expect(sentEmails).toHaveLength(3);
  });

  it('sélectionne correctement le mode de repli console quand ni SMTP ni Resend ne sont configurés', async () => {
    const emptyCfg = loadServerConfig({ NODE_ENV: 'test' });
    const sender = createMailConnector(emptyCfg);
    const result = await sender.sendEmail({
      to: 'test@exemple.fr',
      subject: 'Test fallback',
      html: '<p>Test</p>'
    });
    expect(result.sent).toBe(false);
  });

  it('gère le cycle complet bidirectionnel Admin <-> Utilisateur (fil, réponse SMTP, /support/:token, compose, statut, suppression)', async () => {
    // 1. Inscription admin + utilisateur standard
    const adminReg = await ctx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'mathieu',
        email: 'admin@mabibliocloud.fr',
        password: 'Password123!',
        gdprAccepted: true
      })
    });
    expect(adminReg.status).toBe(201);
    const adminCookie = extractCookie(adminReg);

    const userReg = await ctx.app.request('/api/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'alice',
        email: 'alice@exemple.fr',
        password: 'Password123!',
        gdprAccepted: true
      })
    });
    expect(userReg.status).toBe(201);
    const userCookie = extractCookie(userReg);

    // 2. Utilisateur envoie un message de contact
    const sendRes = await ctx.app.request('/api/contact', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userCookie },
      body: JSON.stringify({
        email: 'alice@exemple.fr',
        category: 'question',
        subject: 'Question import Excel',
        message: 'Bonjour, comment importer mon fichier Excel avec mes notes ?',
        pageUrl: '/scan?tab=import'
      })
    });
    expect(sendRes.status).toBe(200);
    const sentPayload = (await sendRes.json()) as {
      ok: boolean;
      delivered: boolean;
      threadId: string;
      publicToken: string;
    };
    expect(sentPayload.threadId).toMatch(/^cth_/);
    expect(sentPayload.publicToken).toMatch(/^[a-f0-9]{32}$/);

    // 3. Un utilisateur non-admin est bloqué (403) sur /api/admin/messages
    const forbiddenRes = await ctx.app.request('/api/admin/messages', {
      headers: { cookie: userCookie }
    });
    expect(forbiddenRes.status).toBe(403);

    // 4. L'admin voit le compteur non lu dans /overview et la conversation dans /messages
    const overviewRes = await ctx.app.request('/api/admin/overview', {
      headers: { cookie: adminCookie }
    });
    expect(overviewRes.status).toBe(200);
    const overviewJson = (await overviewRes.json()) as {
      overview: { openMessagesCount: number; unreadMessagesCount: number };
    };
    expect(overviewJson.overview.openMessagesCount).toBe(1);
    expect(overviewJson.overview.unreadMessagesCount).toBe(1);

    const listRes = await ctx.app.request('/api/admin/messages?status=open', {
      headers: { cookie: adminCookie }
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      threads: Array<{ id: string; unreadByAdmin: boolean; username: string | null }>;
      counts: { openCount: number; unreadCount: number; totalCount: number };
    };
    expect(listJson.threads).toHaveLength(1);
    expect(listJson.threads[0].id).toBe(sentPayload.threadId);
    expect(listJson.threads[0].unreadByAdmin).toBe(true);
    expect(listJson.threads[0].username).toBe('alice');

    // 5. Ouverture du fil par l'admin -> passe unreadByAdmin à false
    const detailRes = await ctx.app.request(`/api/admin/messages/${sentPayload.threadId}`, {
      headers: { cookie: adminCookie }
    });
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      thread: { id: string; unreadByAdmin: boolean; messages: Array<{ body: string }> };
    };
    expect(detailJson.thread.unreadByAdmin).toBe(false);
    expect(detailJson.thread.messages).toHaveLength(1);

    // 6. L'admin répond -> e-mail envoyé à alice@exemple.fr avec le lien /support/:token
    const replyRes = await ctx.app.request(`/api/admin/messages/${sentPayload.threadId}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        message: 'Bonjour Alice, allez dans Ajouter → Importer un fichier puis sélectionnez votre .xlsx !'
      })
    });
    expect(replyRes.status).toBe(200);
    const replyJson = (await replyRes.json()) as {
      delivered: boolean;
      thread: { status: string; unreadByUser: boolean; messages: Array<{ authorRole: string; emailSent: boolean }> };
    };
    expect(replyJson.delivered).toBe(true);
    expect(replyJson.thread.status).toBe('replied');
    expect(replyJson.thread.unreadByUser).toBe(true);
    expect(replyJson.thread.messages).toHaveLength(2);
    expect(replyJson.thread.messages[1].authorRole).toBe('admin');
    expect(replyJson.thread.messages[1].emailSent).toBe(true);

    expect(sentEmails).toHaveLength(2);
    const replyMail = sentEmails[1];
    expect(replyMail.to).toBe('alice@exemple.fr');
    expect(replyMail.replyTo).toBe('contact@mabibliocloud.fr');
    expect(replyMail.subject).toContain('Re: [Ma Bibliothèque Cloud]');
    expect(replyMail.html).toContain(`https://mabibliocloud.fr/support/${sentPayload.publicToken}`);
    expect(replyMail.text).toContain(`https://mabibliocloud.fr/support/${sentPayload.publicToken}`);

    // 7. L'utilisateur voit le fil avec badge non lu dans /api/contact/my-threads
    const myThreadsRes = await ctx.app.request('/api/contact/my-threads', {
      headers: { cookie: userCookie }
    });
    expect(myThreadsRes.status).toBe(200);
    const myThreadsJson = (await myThreadsRes.json()) as {
      threads: Array<{ id: string; unreadByUser: boolean; messageCount: number }>;
    };
    expect(myThreadsJson.threads).toHaveLength(1);
    expect(myThreadsJson.threads[0].unreadByUser).toBe(true);
    expect(myThreadsJson.threads[0].messageCount).toBe(2);

    // 8. L'utilisateur ouvre le lien public /api/contact/threads/:token (sans cookie) -> pas de fuite d'e-mail & marque lu
    const publicRes = await ctx.app.request(`/api/contact/threads/${sentPayload.publicToken}`);
    expect(publicRes.status).toBe(200);
    const publicJson = (await publicRes.json()) as {
      thread: Record<string, unknown> & { messages: Array<{ body: string }> };
    };
    expect(publicJson.thread.messages).toHaveLength(2);
    expect('senderEmail' in publicJson.thread).toBe(false);

    // 9. L'admin clôture puis l'utilisateur répond via /support/:token -> rouvre le fil & renvoie un e-mail admin
    const closeRes = await ctx.app.request(`/api/admin/messages/${sentPayload.threadId}/status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ status: 'closed' })
    });
    expect(closeRes.status).toBe(200);

    const userFollowupRes = await ctx.app.request(
      `/api/contact/threads/${sentPayload.publicToken}/reply`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.55' },
        body: JSON.stringify({ message: 'Merci beaucoup, tout a bien fonctionné !' })
      }
    );
    expect(userFollowupRes.status).toBe(200);
    const followupJson = (await userFollowupRes.json()) as {
      delivered: boolean;
      thread: { status: string; messages: Array<{ body: string }> };
    };
    expect(followupJson.delivered).toBe(true);
    expect(followupJson.thread.status).toBe('open');
    expect(followupJson.thread.messages).toHaveLength(3);
    expect(sentEmails).toHaveLength(3);
    expect(sentEmails[2].to).toBe('contact@mabibliocloud.fr');
    expect(sentEmails[2].html).toContain(
      `https://mabibliocloud.fr/admin?tab=messages&amp;thread=${sentPayload.threadId}`
    );

    // 10. Un 2e envoi via POST /api/contact par la même utilisatrice s'ajoute dans la MÊME conversation unique
    const secondContactRes = await ctx.app.request('/api/contact', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: userCookie, 'cf-connecting-ip': '203.0.113.56' },
      body: JSON.stringify({
        email: 'alice@exemple.fr',
        category: 'suggestion',
        subject: 'Nouvelle idée filtre',
        message: 'Et aussi une autre idée pour filtrer par éditeur !',
        pageUrl: '/collection'
      })
    });
    expect(secondContactRes.status).toBe(200);
    const secondPayload = (await secondContactRes.json()) as {
      threadId: string;
      publicToken: string;
    };
    expect(secondPayload.threadId).toBe(sentPayload.threadId);
    expect(secondPayload.publicToken).toBe(sentPayload.publicToken);

    const mySingleRes = await ctx.app.request('/api/contact/my-thread?markRead=1', {
      headers: { cookie: userCookie }
    });
    expect(mySingleRes.status).toBe(200);
    const mySingleJson = (await mySingleRes.json()) as {
      thread: { id: string; messages: Array<{ body: string }> };
    };
    expect(mySingleJson.thread.id).toBe(sentPayload.threadId);
    expect(mySingleJson.thread.messages).toHaveLength(4);
    expect(mySingleJson.thread.messages[3].body).toContain('Nouvelle idée filtre');

    // 11. L'admin compose vers Alice -> reste dans sa conversation unique ; vers un externe -> crée un fil séparé
    const composeSameRes = await ctx.app.request('/api/admin/messages/compose', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        recipientEmail: 'alice@exemple.fr',
        subject: 'Information importante',
        message: 'Bonjour Alice, nous avons bien noté votre suggestion !'
      })
    });
    expect(composeSameRes.status).toBe(201);
    const composeSameJson = (await composeSameRes.json()) as {
      delivered: boolean;
      thread: { id: string; publicToken: string; username: string | null; messages: Array<{ body: string }> };
    };
    expect(composeSameJson.delivered).toBe(true);
    expect(composeSameJson.thread.id).toBe(sentPayload.threadId);
    expect(composeSameJson.thread.publicToken).toBe(sentPayload.publicToken);
    expect(composeSameJson.thread.messages).toHaveLength(5);

    const composeOtherRes = await ctx.app.request('/api/admin/messages/compose', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        recipientEmail: 'externe@exemple.fr',
        recipientName: 'Paul',
        subject: 'Bienvenue',
        message: 'Bonjour Paul, ravi de vous aider.'
      })
    });
    expect(composeOtherRes.status).toBe(201);
    const composeOtherJson = (await composeOtherRes.json()) as {
      thread: { id: string; publicToken: string };
    };
    expect(composeOtherJson.thread.id).not.toBe(sentPayload.threadId);

    const delRes = await ctx.app.request(`/api/admin/messages/${sentPayload.threadId}`, {
      method: 'DELETE',
      headers: { cookie: adminCookie }
    });
    expect(delRes.status).toBe(200);

    const afterDelPublicRes = await ctx.app.request(`/api/contact/threads/${sentPayload.publicToken}`);
    expect(afterDelPublicRes.status).toBe(404);
  });
});

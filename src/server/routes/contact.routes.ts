// src/server/routes/contact.routes.ts
// Routes publiques et authentifiées de messagerie support (/api/contact/*).

import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { zValidator } from '@hono/zod-validator';
import { contactMessageSchema, contactThreadReplySchema } from '../../shared/schemas';
import { SESSION_COOKIE_NAME } from '../middleware/auth.middleware';
import { AppError } from '../middleware/error.middleware';
import { normalizeRateLimitIp } from '../middleware/rate-limit.middleware';
import type { AuthService } from '../services/auth.service';
import type { ContactService } from '../services/contact.service';
import type { SecurityMonitorService } from '../services/security-monitor.service';
import { extractClientIp } from '../utils/ssrf-guard.util';

const PUBLIC_TOKEN_RE = /^[a-f0-9]{24,64}$/;

export function createContactRoutes(deps: {
  contactService: ContactService;
  authService: AuthService;
  securityMonitor?: SecurityMonitorService;
}) {
  const router = new Hono();

  router.post('/', zValidator('json', contactMessageSchema), async (c) => {
    const body = c.req.valid('json');
    const rawSession = getCookie(c, SESSION_COOKIE_NAME);
    const viewerAuth = rawSession ? deps.authService.resolveSessionByRawToken(rawSession) : null;

    const rawIp = extractClientIp((name) => c.req.header(name));
    const ipKey = `ip:${normalizeRateLimitIp(rawIp)}`;
    const userKey = viewerAuth ? `user:${viewerAuth.userId}` : undefined;

    // BB-07 : rate-limit appliqué sur l'IP ET sur le compte (déconnexion ne double plus le quota)
    const res = await deps.contactService.sendContactMessage({
      input: body,
      clientKey: ipKey,
      secondaryRateKey: userKey,
      viewerAuth,
      onRateLimited: () => {
        deps.securityMonitor?.recordEvent({
          eventType: 'CONTACT_RATE_LIMITED',
          severity: 'medium',
          clientIp: rawIp,
          userId: viewerAuth?.userId ?? null,
          route: '/api/contact'
        });
      }
    });

    return c.json({
      ok: true,
      delivered: res.delivered,
      threadId: res.threadId,
      publicToken: res.publicToken
    });
  });

  // Liste des échanges de l'utilisateur connecté (conservation rétrocompatible + compteur non-lu léger)
  router.get('/my-threads', (c) => {
    const rawSession = getCookie(c, SESSION_COOKIE_NAME);
    const viewerAuth = rawSession ? deps.authService.resolveSessionByRawToken(rawSession) : null;
    if (!viewerAuth) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Connexion requise pour consulter vos échanges.');
    }
    c.header('Cache-Control', 'no-store');
    const threads = deps.contactService.listThreadsForUser(viewerAuth);
    return c.json({ ok: true, threads });
  });

  // Fil de conversation unique complet de l'utilisateur connecté (affiché directement dans Mon Profil -> Aide & Contact)
  router.get('/my-thread', (c) => {
    const rawSession = getCookie(c, SESSION_COOKIE_NAME);
    const viewerAuth = rawSession ? deps.authService.resolveSessionByRawToken(rawSession) : null;
    if (!viewerAuth) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Connexion requise pour consulter votre conversation.');
    }
    const markRead = c.req.query('markRead') === '1' || c.req.query('markRead') === 'true';
    c.header('Cache-Control', 'no-store');
    const thread = deps.contactService.getThreadForUser(viewerAuth, { markRead });
    return c.json({ ok: true, thread });
  });

  // Consultation d'un fil dédié par jeton secret 128 bits (lien "Répondre à ce message" dans l'e-mail)
  router.get('/threads/:token', (c) => {
    const token = c.req.param('token').trim();
    if (!PUBLIC_TOKEN_RE.test(token)) {
      throw new AppError(404, 'CONTACT_THREAD_NOT_FOUND', 'Conversation introuvable ou supprimée.');
    }
    c.header('Cache-Control', 'no-store');
    const thread = deps.contactService.getPublicThreadByToken(token);
    return c.json({ ok: true, thread });
  });

  // Réponse utilisateur sur son fil dédié (/support/:token)
  router.post('/threads/:token/reply', zValidator('json', contactThreadReplySchema), async (c) => {
    const token = c.req.param('token').trim();
    if (!PUBLIC_TOKEN_RE.test(token)) {
      throw new AppError(404, 'CONTACT_THREAD_NOT_FOUND', 'Conversation introuvable ou supprimée.');
    }
    const body = c.req.valid('json');
    const rawSession = getCookie(c, SESSION_COOKIE_NAME);
    const viewerAuth = rawSession ? deps.authService.resolveSessionByRawToken(rawSession) : null;
    const rawIp = extractClientIp((name) => c.req.header(name));
    const ipKey = `ip:${normalizeRateLimitIp(rawIp)}`;

    const res = await deps.contactService.replyToPublicThread({
      publicToken: token,
      input: body,
      clientKey: ipKey,
      viewerAuth,
      onRateLimited: () => {
        deps.securityMonitor?.recordEvent({
          eventType: 'CONTACT_RATE_LIMITED',
          severity: 'medium',
          clientIp: rawIp,
          userId: viewerAuth?.userId ?? null,
          route: '/api/contact/threads/:token/reply'
        });
      }
    });

    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, thread: res.thread, delivered: res.delivered });
  });

  return router;
}

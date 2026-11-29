// src/server/routes/contact.routes.ts
// Route publique/authentifiée POST /api/contact (accessible même depuis /login).

import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { zValidator } from '@hono/zod-validator';
import { contactMessageSchema } from '../../shared/schemas';
import { SESSION_COOKIE_NAME } from '../middleware/auth.middleware';
import { normalizeRateLimitIp } from '../middleware/rate-limit.middleware';
import type { AuthService } from '../services/auth.service';
import type { ContactService } from '../services/contact.service';
import type { SecurityMonitorService } from '../services/security-monitor.service';
import { extractClientIp } from '../utils/ssrf-guard.util';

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

    return c.json({ ok: true, delivered: res.delivered });
  });

  return router;
}

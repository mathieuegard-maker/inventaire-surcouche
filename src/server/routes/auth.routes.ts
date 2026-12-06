// src/server/routes/auth.routes.ts
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  forgotPasswordSchema,
  loginSchema,
  registerSchema,
  resetPasswordSchema
} from '../../shared/schemas/auth.schema';
import type { AuthService } from '../services/auth.service';
import type { ServerConfig } from '../config';
import {
  clearSessionCookie,
  createRequireAuthMiddleware,
  setSessionCookie,
  type AppVariables
} from '../middleware/auth.middleware';
import { createRateLimitMiddleware } from '../middleware/rate-limit.middleware';
import type { SecurityMonitorService } from '../services/security-monitor.service';
import { extractClientIp } from '../utils/ssrf-guard.util';

export function createAuthRoutes(
  authService: AuthService,
  config: ServerConfig,
  securityOpts?: { rateLimitEnabled?: boolean; securityMonitor?: SecurityMonitorService }
) {
  const router = new Hono<{ Variables: AppVariables }>();
  const requireAuth = createRequireAuthMiddleware(authService);
  const isProd = config.nodeEnv === 'production';
  const rlEnabled = securityOpts?.rateLimitEnabled ?? config.nodeEnv !== 'test';
  const onBlocked = (info: { clientIp: string; route: string; scope: string; count: number }) => {
    securityOpts?.securityMonitor?.recordEvent({
      eventType: 'AUTH_RATE_LIMITED',
      severity: 'high',
      clientIp: info.clientIp,
      route: info.route,
      details: { scope: info.scope, count: info.count }
    });
  };

  const registerLimiter = createRateLimitMiddleware({
    scope: 'auth_register',
    maxRequests: 3,
    windowMs: 60 * 60 * 1000,
    enabled: rlEnabled,
    onBlocked
  });
  const loginLimiter = createRateLimitMiddleware({
    scope: 'auth_login',
    maxRequests: 10,
    windowMs: 15 * 60 * 1000,
    enabled: rlEnabled,
    onBlocked
  });
  const forgotLimiter = createRateLimitMiddleware({
    scope: 'auth_forgot',
    maxRequests: 5,
    windowMs: 15 * 60 * 1000,
    enabled: rlEnabled,
    onBlocked
  });
  const resetLimiter = createRateLimitMiddleware({
    scope: 'auth_reset',
    maxRequests: 10,
    windowMs: 15 * 60 * 1000,
    enabled: rlEnabled,
    onBlocked
  });

  router.post('/register', registerLimiter, zValidator('json', registerSchema), (c) => {
    const body = c.req.valid('json');
    const result = authService.register(body);
    setSessionCookie(c, result.sessionToken, isProd);
    return c.json({ ok: true, profile: result.profile }, 201);
  });

  router.post('/login', loginLimiter, zValidator('json', loginSchema), (c) => {
    const body = c.req.valid('json');
    const result = authService.login(body);
    setSessionCookie(c, result.sessionToken, isProd);
    return c.json({ ok: true, profile: result.profile });
  });

  router.post('/logout', requireAuth, (c) => {
    const auth = c.get('auth')!;
    authService.logout(auth.sessionTokenHash, auth.userId);
    clearSessionCookie(c);
    return c.json({ ok: true });
  });

  router.post('/forgot-password', forgotLimiter, zValidator('json', forgotPasswordSchema), async (c) => {
    const { identifier } = c.req.valid('json');
    const res = await authService.requestPasswordReset(identifier);
    return c.json({ ok: true, ...res });
  });

  router.post('/reset-password', resetLimiter, zValidator('json', resetPasswordSchema), (c) => {
    const body = c.req.valid('json');
    const clientIp = extractClientIp((name) => c.req.header(name));
    authService.resetPassword({ ...body, clientIp });
    clearSessionCookie(c);
    return c.json({ ok: true });
  });

  return router;
}

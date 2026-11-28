// src/server/middleware/rate-limit.middleware.ts
// Middleware Hono de limitation de débit (fenêtre glissante mémoire bornée, IP Cloudflare prioritaire).

import type { Context, MiddlewareHandler } from 'hono';
import { AppError } from './error.middleware';
import { extractClientIp } from '../utils/ssrf-guard.util';

export interface RateLimitRuleOptions {
  /** Préfixe logique unique de la règle (ex: 'auth_login', 'auth_register'). */
  scope: string;
  /** Nombre maximal de requêtes autorisées dans la fenêtre. */
  maxRequests: number;
  /** Durée de la fenêtre glissante en millisecondes. */
  windowMs: number;
  /** Désactive la limite (ex. par défaut dans les suites Vitest existantes). */
  enabled?: boolean;
  /** Message utilisateur retourné en HTTP 429. */
  message?: string;
  /** Callback défensif appelé à chaque blocage 429 (ex. alerte SecurityMonitorService). */
  onBlocked?: (info: { clientIp: string; route: string; scope: string; count: number; c: Context }) => void;
}

export function createRateLimitMiddleware(options: RateLimitRuleOptions): MiddlewareHandler {
  const hitsByKey = new Map<string, number[]>();
  const enabled = options.enabled ?? true;

  return async (c, next) => {
    if (!enabled) {
      await next();
      return;
    }

    const nowMs = Date.now();
    const cutoff = nowMs - options.windowMs;
    const clientIp = extractClientIp((name) => c.req.header(name));
    const key = `${options.scope}:${clientIp}`;

    const recent = (hitsByKey.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= options.maxRequests) {
      hitsByKey.set(key, recent);
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + options.windowMs - nowMs) / 1000));
      c.header('Retry-After', String(retryAfterSec));
      options.onBlocked?.({
        clientIp,
        route: c.req.path,
        scope: options.scope,
        count: recent.length + 1,
        c
      });
      throw new AppError(
        429,
        'RATE_LIMITED',
        options.message ?? 'Trop de tentatives. Veuillez patienter quelques minutes avant de réessayer.'
      );
    }

    recent.push(nowMs);
    hitsByKey.set(key, recent);

    // Bornage mémoire strict anti-DoS par rotation d'IP
    if (hitsByKey.size > 5000) {
      for (const [k, list] of hitsByKey) {
        const fresh = list.filter((ts) => ts > cutoff);
        if (fresh.length === 0) hitsByKey.delete(k);
        else hitsByKey.set(k, fresh);
      }
      if (hitsByKey.size > 5000) {
        hitsByKey.clear();
      }
    }

    await next();
  };
}

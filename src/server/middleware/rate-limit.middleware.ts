// src/server/middleware/rate-limit.middleware.ts
// Middleware Hono de limitation de débit (fenêtre glissante mémoire bornée, IP Cloudflare prioritaire,
// regroupement IPv6 /64 et éviction FIFO partielle sans reset global — BB-05).

import net from 'node:net';
import type { Context, MiddlewareHandler } from 'hono';
import { AppError } from './error.middleware';
import { extractClientIp } from '../utils/ssrf-guard.util';

const MAX_TRACKED_KEYS = 5000;

/**
 * Normalise une adresse IP pour le rate-limiting :
 * - IPv4 : inchangée (ou IPv4 extraite si `::ffff:x.x.x.x`)
 * - IPv6 : normalisée sur son préfixe `/64` (empêche le contournement par rotation au sein d'un même bloc résidentiel `/64`).
 */
export function normalizeRateLimitIp(rawIp: string): string {
  const clean = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!clean) return 'local';
  const ver = net.isIP(clean);
  if (ver === 4) return clean;
  if (ver !== 6) return clean;

  if (clean.startsWith('::ffff:')) {
    const v4 = clean.slice('::ffff:'.length);
    if (net.isIP(v4) === 4) return v4;
  }

  // Déploie le raccourci `::` en 8 hextets pour extraire les 4 premiers (/64)
  const parts = clean.split('::');
  if (parts.length > 2) return clean;
  const left = parts[0] ? parts[0].split(':').filter(Boolean) : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':').filter(Boolean) : [];
  const missing = Math.max(0, 8 - left.length - right.length);
  const full = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (full.length < 4) return clean;
  const prefix = full
    .slice(0, 4)
    .map((h) => h.padStart(4, '0'))
    .join(':');
  return `${prefix}::/64`;
}

export interface RateLimitRuleOptions {
  /** Préfixe logique unique de la règle (ex: 'auth_login', 'auth_register'). */
  scope: string;
  /** Nombre maximal de requêtes autorisées dans la fenêtre. */
  maxRequests: number;
  /** Durée de la fenêtre glissante en millisecondes. */
  windowMs: number;
  /** Désactive la limite (ex. par défaut dans les suites Vitest existantes). */
  enabled?: boolean;
  /** Clé personnalisée (ex. combinaison userId + IP) ; par défaut IP normalisée (/64 en IPv6). */
  keyResolver?: (c: Context) => string;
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
    const rawIp = extractClientIp((name) => c.req.header(name));
    const normIp = normalizeRateLimitIp(rawIp);
    const keyPart = options.keyResolver ? options.keyResolver(c) : normIp;
    const key = `${options.scope}:${keyPart}`;

    const recent = (hitsByKey.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= options.maxRequests) {
      // Réinsère en fin de Map (LRU) afin que les clés activement bloquées ne soient jamais évincées
      hitsByKey.delete(key);
      hitsByKey.set(key, recent);
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + options.windowMs - nowMs) / 1000));
      c.header('Retry-After', String(retryAfterSec));
      options.onBlocked?.({
        clientIp: rawIp,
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
    hitsByKey.delete(key);
    hitsByKey.set(key, recent);

    // Bornage mémoire strict anti-DoS : purge d'abord les expirées, puis évince seulement les 20 % plus anciennes (jamais de clear() global)
    if (hitsByKey.size > MAX_TRACKED_KEYS) {
      for (const [k, list] of hitsByKey) {
        const fresh = list.filter((ts) => ts > cutoff);
        if (fresh.length === 0) hitsByKey.delete(k);
        else hitsByKey.set(k, fresh);
      }
      if (hitsByKey.size > MAX_TRACKED_KEYS) {
        const toEvict = Math.max(1, Math.floor(hitsByKey.size * 0.2));
        let evicted = 0;
        for (const k of hitsByKey.keys()) {
          hitsByKey.delete(k);
          evicted++;
          if (evicted >= toEvict) break;
        }
      }
    }

    await next();
  };
}

export interface UserRateLimitOptions {
  scope: string;
  maxRequests: number;
  windowMs: number;
  enabled?: boolean;
  message?: string;
  securityMonitor?: {
    recordEvent: (event: {
      eventType: 'RESOURCE_RATE_LIMITED';
      severity: 'medium';
      clientIp: string;
      route: string;
      details: { scope: string; count: number };
    }) => void;
  };
}

/**
 * Fabrique mutualisée pour limiter le débit par utilisateur authentifié (`u:<userId>`, repli IP normalisée)
 * avec journalisation optionnelle vers SecurityMonitorService.
 */
export function createUserRateLimitMiddleware(options: UserRateLimitOptions): MiddlewareHandler {
  return createRateLimitMiddleware({
    scope: options.scope,
    maxRequests: options.maxRequests,
    windowMs: options.windowMs,
    enabled: options.enabled ?? false,
    message: options.message,
    keyResolver: (c) => {
      const auth = (c.get as (k: string) => { userId?: string } | undefined)('auth');
      return auth?.userId ? `u:${auth.userId}` : extractClientIp((n) => c.req.header(n));
    },
    onBlocked: options.securityMonitor
      ? (info) => {
          options.securityMonitor?.recordEvent({
            eventType: 'RESOURCE_RATE_LIMITED',
            severity: 'medium',
            clientIp: info.clientIp,
            route: info.route,
            details: { scope: info.scope, count: info.count }
          });
        }
      : undefined
  });
}

// src/server/middleware/csrf-origin.middleware.ts
// Défense CSRF en profondeur (SEC-11) : vérifie Origin / Referer / Sec-Fetch-Site sur toute mutation /api/*
// pour bloquer les requêtes cross-origin et inter-sous-domaines (ex. autre *.mabibliocloud.fr).

import type { MiddlewareHandler } from 'hono';
import { extractClientIp } from '../utils/ssrf-guard.util';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LOCAL_DEV_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface CsrfOriginOptions {
  nodeEnv: 'development' | 'production' | 'test';
  onBlocked?: (info: {
    clientIp: string;
    route: string;
    origin: string | null;
    referer: string | null;
    secFetchSite: string | null;
    expectedHost: string;
    reason: string;
  }) => void;
}

function parseHostFromUrl(raw: string): { host: string; hostname: string } | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return {
      host: parsed.host.toLowerCase(),
      hostname: parsed.hostname.toLowerCase()
    };
  } catch {
    return null;
  }
}

function extractExpectedHost(getHeader: (name: string) => string | undefined, requestUrl: string): string {
  // Priorité stricte à l'en-tête Host canonique (BB-07 : évite de faire primer un X-Forwarded-Host non maîtrisé)
  const hostHeader = getHeader('host')?.split(',')[0]?.trim();
  if (hostHeader) return hostHeader.toLowerCase();
  const fwdHost = getHeader('x-forwarded-host')?.split(',')[0]?.trim();
  if (fwdHost) return fwdHost.toLowerCase();
  try {
    return new URL(requestUrl).host.toLowerCase();
  } catch {
    return '';
  }
}

export function createCsrfOriginMiddleware(options: CsrfOriginOptions): MiddlewareHandler {
  return async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (!MUTATING_METHODS.has(method)) {
      return next();
    }

    const getHeader = (name: string) => c.req.header(name);
    const origin = getHeader('origin')?.trim() || null;
    const referer = getHeader('referer')?.trim() || null;
    const secFetchSite = getHeader('sec-fetch-site')?.trim().toLowerCase() || null;
    const expectedHost = extractExpectedHost(getHeader, c.req.url);

    const reject = (reason: string) => {
      options.onBlocked?.({
        clientIp: extractClientIp(getHeader),
        route: c.req.path,
        origin,
        referer,
        secFetchSite,
        expectedHost,
        reason
      });
      return c.json(
        {
          error: {
            code: 'CSRF_ORIGIN_FORBIDDEN',
            message: 'Origine de requête non autorisée.'
          }
        },
        403
      );
    };

    const isAllowedOrigin = (rawUrl: string): boolean => {
      const parsed = parseHostFromUrl(rawUrl);
      if (!parsed) return false;
      if (expectedHost && parsed.host === expectedHost) return true;
      // En développement local (proxy Vite localhost:5173 -> localhost:3000)
      if (options.nodeEnv === 'development' && LOCAL_DEV_HOSTS.has(parsed.hostname)) {
        return true;
      }
      return false;
    };

    // 1. Si Origin est présent (toujours envoyé par les navigateurs sur POST/PUT/PATCH/DELETE)
    if (origin !== null) {
      if (origin.toLowerCase() === 'null' || !isAllowedOrigin(origin)) {
        return reject('origin_mismatch');
      }
      if (secFetchSite === 'cross-site') {
        return reject('sec_fetch_cross_site');
      }
      return next();
    }

    // 2. Sans Origin, si Sec-Fetch-Site signale un contexte cross-site ou inter-sous-domaine (same-site)
    if (secFetchSite === 'cross-site' || secFetchSite === 'same-site') {
      return reject(`sec_fetch_${secFetchSite}`);
    }

    // 3. Sans Origin, si Referer est présent, vérifie son hôte exact
    if (referer !== null && !isAllowedOrigin(referer)) {
      return reject('referer_mismatch');
    }

    return next();
  };
}

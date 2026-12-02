// src/server/utils/ssrf-guard.util.ts
// Garde SSRF défensive : validation de schéma, résolution DNS + blocage strict des IP privées/locales/réservées,
// liste blanche Web Push et lecture streaming bornée anti-OOM.

import dns from 'node:dns/promises';
import net from 'node:net';
import { AppError } from '../middleware/error.middleware';

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export const ALLOWED_WEBPUSH_HOST_SUFFIXES: readonly string[] = [
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'push.services.mozilla.com',
  '.push.services.mozilla.com',
  'web.push.apple.com',
  '.push.apple.com',
  '.notify.windows.com'
];

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
  'host.docker.internal',
  'gateway.docker.internal'
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    acc = (acc << 8) | n;
  }
  return acc >>> 0;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const num = ipv4ToInt(ip);
  if (num === null) return true;
  const a = (num >>> 24) & 0xff;
  const b = (num >>> 16) & 0xff;
  const c = (num >>> 8) & 0xff;

  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918 / Docker bridge)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918 / LAN domestique)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmark)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + 255.255.255.255
  return false;
}

/**
 * Détermine si une adresse IP (IPv4 ou IPv6, y compris IPv4-mapped `::ffff:x.x.x.x`) est privée, locale ou réservée.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const ver = net.isIP(ip);
  if (ver === 4) return isPrivateOrReservedIpv4(ip);
  if (ver !== 6) return true;

  if (ip === '::' || ip === '::1') return true;

  // IPv4-mapped IPv6 : ::ffff:127.0.0.1 ou ::ffff:7f00:1
  if (ip.startsWith('::ffff:')) {
    const rest = ip.slice('::ffff:'.length);
    if (net.isIP(rest) === 4) {
      return isPrivateOrReservedIpv4(rest);
    }
    const hexMatch = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateOrReservedIpv4(v4);
    }
    return true;
  }

  // Extrait le premier hextet IPv6 pour vérifier ULA (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
  const firstGroup = ip.split(':')[0];
  if (firstGroup) {
    const first = parseInt(firstGroup, 16);
    if (!Number.isNaN(first)) {
      if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 (Unique Local Address)
      if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 (Link-Local)
      if ((first & 0xff00) === 0xff00) return true; // ff00::/8 (Multicast)
      if (first === 0x0100) return true; // Discard-only
      if (first === 0x2001 && ip.startsWith('2001:db8:')) return true; // Documentation
    }
  }

  return false;
}

function matchesHostAllowlist(hostname: string, allowlist: readonly string[]): boolean {
  const lower = hostname.toLowerCase();
  return allowlist.some((rule) => {
    const cleanRule = rule.toLowerCase();
    if (cleanRule.startsWith('.')) {
      return lower.endsWith(cleanRule) && lower.length > cleanRule.length;
    }
    return lower === cleanRule;
  });
}

function isBlockedHostnameLiteral(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  if (!lower) return true;
  if (BLOCKED_HOSTNAMES.has(lower)) return true;
  if (
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.home.arpa') ||
    lower.endsWith('.lan')
  ) {
    return true;
  }
  return false;
}

export interface SafeUrlValidationOptions {
  allowHttp?: boolean;
  allowedHostSuffixes?: readonly string[];
  skipDnsLookup?: boolean;
  dnsLookup?: DnsLookupFn;
}

const DNS_LOOKUP_TIMEOUT_MS = 3000;

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const results = await Promise.race([
      dns.lookup(hostname, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS lookup timeout')), DNS_LOOKUP_TIMEOUT_MS);
      })
    ]);
    return results.map((r) => ({ address: r.address, family: r.family }));
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/**
 * Valide qu'une URL pointe exclusivement vers une cible HTTP(S) publique légitime (anti-SSRF).
 * Bloque les schémas exotiques, identifiants dans l'URL, noms locaux, IP privées/réservées et résolutions DNS privées.
 */
export async function assertSafePublicUrl(
  rawUrl: string,
  options: SafeUrlValidationOptions = {}
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new AppError(400, 'SSRF_BLOCKED_URL', 'URL invalide ou non autorisée.');
  }

  const allowHttp = options.allowHttp ?? false;
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new AppError(400, 'SSRF_BLOCKED_URL', 'Seules les URLs HTTPS publiques sont autorisées.');
  }

  if (parsed.username || parsed.password) {
    throw new AppError(400, 'SSRF_BLOCKED_URL', 'URL avec identifiants intégrés interdite.');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname || isBlockedHostnameLiteral(hostname)) {
    throw new AppError(400, 'SSRF_BLOCKED_URL', 'Destination réseau locale ou interdite.');
  }

  if (options.allowedHostSuffixes && !matchesHostAllowlist(hostname, options.allowedHostSuffixes)) {
    throw new AppError(400, 'SSRF_BLOCKED_URL', 'Domaine de destination non autorisé.');
  }

  const ipVersion = net.isIP(hostname);
  if (ipVersion !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new AppError(400, 'SSRF_BLOCKED_URL', 'Adresse IP privée ou réservée interdite.');
    }
    return parsed;
  }

  // Rejette les encodages IP numériques/octaux (ex. http://2130706433 ou http://0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(hostname)) {
    throw new AppError(400, 'SSRF_BLOCKED_URL', 'Adresse IP encodée interdite.');
  }

  if (!options.skipDnsLookup) {
    const lookupFn = options.dnsLookup ?? defaultDnsLookup;
    let addresses: Array<{ address: string; family: number }>;
    try {
      addresses = await lookupFn(hostname);
    } catch {
      throw new AppError(400, 'SSRF_BLOCKED_URL', 'Impossible de résoudre ce domaine externe.');
    }
    if (!addresses || addresses.length === 0) {
      throw new AppError(400, 'SSRF_BLOCKED_URL', 'Aucune adresse IP publique résolue pour ce domaine.');
    }
    for (const entry of addresses) {
      if (isPrivateOrReservedIp(entry.address)) {
        throw new AppError(400, 'SSRF_BLOCKED_URL', 'Destination résolue vers une adresse privée interdite.');
      }
    }
  }

  return parsed;
}

export async function assertSafeWebPushEndpoint(
  rawUrl: string,
  options?: { skipDnsLookup?: boolean; dnsLookup?: DnsLookupFn }
): Promise<URL> {
  return assertSafePublicUrl(rawUrl, {
    allowHttp: false,
    allowedHostSuffixes: ALLOWED_WEBPUSH_HOST_SUFFIXES,
    skipDnsLookup: options?.skipDnsLookup,
    dnsLookup: options?.dnsLookup
  });
}

/**
 * Lit une réponse Fetch en streaming avec coupure immédiate si la taille dépasse `maxBytes` (anti-OOM).
 */
export async function readResponseWithByteLimit(res: Response, maxBytes: number): Promise<Buffer | null> {
  const declaredLen = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    return null;
  }

  if (!res.body) {
    const ab = await res.arrayBuffer();
    return ab.byteLength <= maxBytes ? Buffer.from(ab) : null;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }

  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
}

export function extractClientIp(getHeader: (name: string) => string | undefined): string {
  const cfIp = getHeader('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;
  const xff = getHeader('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  const realIp = getHeader('x-real-ip')?.trim();
  if (realIp) return realIp;
  return 'local';
}

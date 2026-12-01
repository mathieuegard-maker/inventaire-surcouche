// src/server/connectors/webpush.connector.ts
// Connecteur Web Push VAPID (ES256 JWT) isolé et 100 % mockable.

import crypto from 'node:crypto';
import { assertSafeWebPushEndpoint } from '../utils/ssrf-guard.util';

export interface WebPushSubscriptionTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface WebPushMessage {
  title: string;
  body: string;
  url?: string;
}

export interface WebPushSender {
  isConfigured(): boolean;
  sendNotification(
    target: WebPushSubscriptionTarget,
    message: WebPushMessage
  ): Promise<{ sent: boolean; gone?: boolean }>;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function decodeBase64Url(input: string): Buffer {
  const normalized = input.trim().replace(/-/g, '+').replace(/_/g, '/');
  const padding = '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(normalized + padding, 'base64');
}

/**
 * Chiffre un payload JSON Web Push selon RFC 8291 + RFC 8188 (`Content-Encoding: aes128gcm`)
 * en pur `node:crypto` (zéro dépendance externe) afin que le Service Worker reçoive
 * le vrai `{ title, body, url }` sur Chrome, Android, Firefox et Safari.
 */
export function encryptWebPushPayload(
  p256dh: string,
  auth: string,
  plaintext: string
): Buffer | null {
  try {
    const uaPublicRaw = decodeBase64Url(p256dh);
    const authSecret = decodeBase64Url(auth);
    if (uaPublicRaw.length !== 65 || uaPublicRaw[0] !== 0x04 || authSecret.length !== 16) {
      return null;
    }

    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    const asPublicRaw = ecdh.getPublicKey();
    const sharedSecret = ecdh.computeSecret(uaPublicRaw);
    const salt = crypto.randomBytes(16);

    const ikmInfo = Buffer.concat([Buffer.from('WebPush: info\x00', 'utf8'), uaPublicRaw, asPublicRaw]);
    const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, ikmInfo, 32));

    const cek = Buffer.from(
      crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\x00', 'utf8'), 16)
    );
    const nonce = Buffer.from(
      crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\x00', 'utf8'), 12)
    );

    const paddedPlaintext = Buffer.concat([Buffer.from(plaintext, 'utf8'), Buffer.from([0x02])]);
    const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
    const encrypted = Buffer.concat([cipher.update(paddedPlaintext), cipher.final(), cipher.getAuthTag()]);

    const recordSizeBuf = Buffer.alloc(4);
    recordSizeBuf.writeUInt32BE(4096, 0);

    return Buffer.concat([salt, recordSizeBuf, Buffer.from([asPublicRaw.length]), asPublicRaw, encrypted]);
  } catch {
    return null;
  }
}

function buildVapidAuthHeader(
  endpoint: string,
  vapidSubject: string,
  vapidPublicKey: string,
  vapidPrivateJwk: string
): string | null {
  try {
    const origin = new URL(endpoint).origin;
    const jwk = JSON.parse(vapidPrivateJwk) as crypto.JsonWebKeyInput['key'];
    const privateKey = crypto.createPrivateKey({ key: jwk, format: 'jwk' });

    const header = base64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
    const payload = base64url(
      JSON.stringify({
        aud: origin,
        exp: Math.floor(Date.now() / 1000) + 12 * 3600,
        sub: vapidSubject
      })
    );
    const unsigned = `${header}.${payload}`;
    const signature = crypto.sign('sha256', Buffer.from(unsigned), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363'
    });
    return `vapid t=${unsigned}.${base64url(signature)}, k=${vapidPublicKey}`;
  } catch {
    return null;
  }
}

export function createWebPushConnector(options: {
  vapidPublicKey: string;
  vapidPrivateJwk: string;
  vapidSubject: string;
  fetchImpl?: typeof fetch;
}): WebPushSender {
  const fetchImpl = options.fetchImpl ?? fetch;
  const configured = Boolean(options.vapidPublicKey && options.vapidPrivateJwk);

  return {
    isConfigured: () => configured,

    async sendNotification(target, message): Promise<{ sent: boolean; gone?: boolean }> {
      if (!configured) {
        return { sent: false };
      }

      // Défense en profondeur SSRF : vérifie l'endpoint même s'il provient d'une ancienne ligne en base
      try {
        await assertSafeWebPushEndpoint(target.endpoint, {
          skipDnsLookup: Boolean(options.fetchImpl)
        });
      } catch {
        return { sent: false, gone: true };
      }

      const authHeader = buildVapidAuthHeader(
        target.endpoint,
        options.vapidSubject,
        options.vapidPublicKey,
        options.vapidPrivateJwk
      );
      if (!authHeader) return { sent: false };

      try {
        const encryptedBody =
          target.p256dh && target.auth
            ? encryptWebPushPayload(target.p256dh, target.auth, JSON.stringify(message))
            : null;

        const headers: Record<string, string> = {
          Authorization: authHeader,
          TTL: '86400',
          Urgency: 'normal'
        };
        if (encryptedBody) {
          headers['Content-Encoding'] = 'aes128gcm';
          headers['Content-Type'] = 'application/octet-stream';
          headers['Content-Length'] = String(encryptedBody.length);
        }

        const res = await fetchImpl(target.endpoint, {
          method: 'POST',
          headers,
          body: encryptedBody ? new Uint8Array(encryptedBody) : undefined,
          signal: AbortSignal.timeout(8000)
        });

        if (res.status === 404 || res.status === 410) {
          return { sent: false, gone: true };
        }
        return { sent: res.ok };
      } catch {
        return { sent: false };
      }
    }
  };
}

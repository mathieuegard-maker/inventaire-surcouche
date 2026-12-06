// src/server/test-helpers.ts
// Socle mutualisé pour les tests serveur (SQLite :memory:, migrations, mock fetch couvertures sans fuite réseau, helpers HTTP auth).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from './app';

export type TestAppContext = ReturnType<typeof createApp>;
import { loadServerConfig, type ServerConfig } from './config';
import { applySqlMigrations } from './db/migrator';
import { SqliteDatabaseAdapter } from './db/sqlite.adapter';
import type { BibliographicConnectors } from './connectors/types';
import type { GeminiConnector } from './connectors/gemini.connector';
import type { MailSender } from './connectors/resend.connector';

/** Fetch mock de couverture neutre (404 immédiat) empêchant toute fuite HTTP Internet pendant Vitest. */
export const noopCoverFetch: typeof fetch = (async () => new Response('', { status: 404 })) as typeof fetch;

export function createInMemoryTestDb(): SqliteDatabaseAdapter {
  const db = new SqliteDatabaseAdapter(':memory:');
  applySqlMigrations(db, path.resolve(process.cwd(), 'migrations'));
  return db;
}

export function createTestAppContext(options?: {
  envOverrides?: Record<string, string | undefined>;
  connectors?: BibliographicConnectors;
  geminiConnector?: GeminiConnector;
  mailSender?: MailSender;
  coverFetchImpl?: typeof fetch;
  rateLimitEnabled?: boolean;
}): {
  db: SqliteDatabaseAdapter;
  tmpDir: string;
  config: ServerConfig;
  appCtx: TestAppContext;
  cleanup: () => void;
} {
  const db = createInMemoryTestDb();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-test-'));
  const config = loadServerConfig({
    NODE_ENV: 'test',
    DATA_DIR: tmpDir,
    COVERS_DIR: path.join(tmpDir, 'covers'),
    ...options?.envOverrides
  });
  const appCtx = createApp({
    db,
    config,
    connectors: options?.connectors,
    geminiConnector: options?.geminiConnector,
    mailSender: options?.mailSender,
    coverFetchImpl: options?.coverFetchImpl ?? noopCoverFetch,
    rateLimitEnabled: options?.rateLimitEnabled ?? false
  });

  return {
    db,
    tmpDir,
    config,
    appCtx,
    cleanup: () => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };
}

export function extractSessionCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  const match = raw.match(/biblio_session=[^;]+/);
  return match ? match[0] : '';
}

export async function registerTestUser(
  app: TestAppContext['app'],
  input: { username: string; email: string; password?: string }
): Promise<{ cookie: string; userId: string; libraryId: string; status: number }> {
  const res = await app.request('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: input.username,
      email: input.email,
      password: input.password ?? 'Password123!',
      gdprAccepted: true
    })
  });
  const body = (await res.json()) as {
    profile?: {
      user?: { id: string };
      library?: { id: string };
    };
    user?: { id: string };
    library?: { id: string };
  };
  return {
    status: res.status,
    cookie: extractSessionCookie(res),
    userId: body.profile?.user?.id ?? body.user?.id ?? '',
    libraryId: body.profile?.library?.id ?? body.library?.id ?? ''
  };
}

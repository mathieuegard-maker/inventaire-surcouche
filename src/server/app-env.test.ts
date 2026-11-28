// src/server/app-env.test.ts
// Vérifie la séparation production vs dev (APP_ENV, en-tête X-Robots-Tag, /robots.txt et /api/health).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteDatabaseAdapter } from './db/sqlite.adapter';
import { applySqlMigrations } from './db/migrator';
import { loadServerConfig } from './config';
import { createApp } from './app';

describe('Environnements APP_ENV (production vs dev)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function buildApp(appEnv?: 'production' | 'dev') {
    const db = new SqliteDatabaseAdapter(':memory:');
    applySqlMigrations(db, path.resolve(process.cwd(), 'migrations'));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'biblio-env-'));
    const config = loadServerConfig({
      NODE_ENV: 'test',
      APP_ENV: appEnv,
      COVERS_DIR: path.join(tmpDir, 'covers'),
      CRON_ENABLED: 'false'
    });
    const ctx = createApp({ db, config });
    cleanups.push(() => {
      ctx.worker.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return ctx;
  }

  it('expose env="production" par défaut sans X-Robots-Tag noindex', async () => {
    const ctx = buildApp();
    const res = await ctx.app.request('/api/health');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-robots-tag')).toBeNull();
    const body = (await res.json()) as { ok: boolean; env: string };
    expect(body.ok).toBe(true);
    expect(body.env).toBe('production');
  });

  it('active X-Robots-Tag noindex, /robots.txt bloquant et env="dev" quand APP_ENV=dev', async () => {
    const ctx = buildApp('dev');

    const healthRes = await ctx.app.request('/api/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
    const body = (await healthRes.json()) as { ok: boolean; env: string };
    expect(body.env).toBe('dev');

    const rootHealthRes = await ctx.app.request('/health');
    expect(rootHealthRes.status).toBe(200);
    expect(((await rootHealthRes.json()) as { env: string }).env).toBe('dev');

    const robotsRes = await ctx.app.request('/robots.txt');
    expect(robotsRes.status).toBe(200);
    expect(robotsRes.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive');
    expect(await robotsRes.text()).toContain('Disallow: /');
  });
});

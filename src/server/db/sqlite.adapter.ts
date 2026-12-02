// src/server/db/sqlite.adapter.ts
// Implémentation SQLite WAL (better-sqlite3) de l'interface DatabaseAdapter.

import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseAdapter, RunResult, SqlParam } from './database.adapter';

function normalizeParams(params?: SqlParam[]): unknown[] {
  if (!params || params.length === 0) return [];
  return params.map((p) => (typeof p === 'boolean' ? (p ? 1 : 0) : p));
}

const MAX_PREPARED_STATEMENTS = 300;
const MAX_CACHEABLE_SQL_PLACEHOLDERS = 25;

function shouldCacheSql(sql: string): boolean {
  let placeholders = 0;
  for (let i = 0; i < sql.length; i++) {
    if (sql.charCodeAt(i) === 63 /* '?' */) {
      placeholders++;
      if (placeholders > MAX_CACHEABLE_SQL_PLACEHOLDERS) return false;
    }
  }
  return true;
}

export class SqliteDatabaseAdapter implements DatabaseAdapter {
  private readonly db: Database.Database;
  private readonly stmtCache = new Map<string, Database.Statement>();

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new Database(dbPath);
    if (dbPath !== ':memory:') {
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = NORMAL');
      this.db.pragma('wal_autocheckpoint = 1000');
    }
    this.db.pragma('cache_size = -16000'); // Plafonne le cache de pages SQLite à 16 Mo
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
  }

  private prepare(sql: string): Database.Statement {
    if (!shouldCacheSql(sql)) {
      return this.db.prepare(sql);
    }
    const existing = this.stmtCache.get(sql);
    if (existing) {
      // Déplace en fin de Map pour un comportement LRU O(1)
      this.stmtCache.delete(sql);
      this.stmtCache.set(sql, existing);
      return existing;
    }
    const stmt = this.db.prepare(sql);
    if (this.stmtCache.size >= MAX_PREPARED_STATEMENTS) {
      const oldestKey = this.stmtCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.stmtCache.delete(oldestKey);
      }
    }
    this.stmtCache.set(sql, stmt);
    return stmt;
  }

  get<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): T | null {
    const row = this.prepare(sql).get(...normalizeParams(params));
    return (row as T | undefined) ?? null;
  }

  all<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): T[] {
    return this.prepare(sql).all(...normalizeParams(params)) as T[];
  }

  run(sql: string, params?: SqlParam[]): RunResult {
    const info = this.prepare(sql).run(...normalizeParams(params));
    return {
      changes: info.changes,
      lastInsertRowid: info.lastInsertRowid
    };
  }

  exec(sql: string): void {
    this.stmtCache.clear();
    this.db.exec(sql);
  }

  transaction<T>(fn: () => T): T {
    const wrapped = this.db.transaction(fn);
    return wrapped();
  }

  close(): void {
    this.stmtCache.clear();
    this.db.close();
  }
}

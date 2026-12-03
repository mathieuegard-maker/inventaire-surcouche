// src/server/config.ts
// Validation stricte des variables d'environnement serveur (zéro secret dans Git).

import path from 'node:path';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  APP_ENV: z.enum(['production', 'dev']).default('production'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATA_DIR: z.string().default('./data'),
  SQLITE_DB_PATH: z.string().optional(),
  COVERS_DIR: z.string().optional(),
  STATIC_DIR: z.string().default('./dist'),
  MIGRATIONS_DIR: z.string().default('./migrations'),
  ADMIN_EMAIL: z.string().trim().email().or(z.literal('')).default(''),
  GEMINI_API_KEY: z.string().default(''),
  GOOGLE_BOOKS_API_KEY: z.string().trim().default(''),
  RESEND_API_KEY: z.string().default(''),
  SMTP_HOST: z.string().trim().default(''),
  SMTP_PORT: z.coerce.number().int().positive().default(465),
  SMTP_SECURE: z.string().default('true'),
  SMTP_USER: z.string().trim().default(''),
  SMTP_PASS: z.string().default(''),
  CONTACT_EMAIL: z.string().trim().email().or(z.literal('')).default(''),
  MAIL_FROM: z.string().default('Ma Bibliothèque Cloud <contact@mabibliocloud.fr>'),
  PUBLIC_BASE_URL: z.string().trim().default(''),
  VAPID_PUBLIC_KEY: z.string().default(''),
  VAPID_PRIVATE_JWK: z.string().default(''),
  VAPID_SUBJECT: z.string().default('mailto:contact@mabibliocloud.fr'),
  CRON_ENABLED: z.string().default('true'),
  CRON_NIGHTLY_HOUR: z.coerce.number().int().min(0).max(23).default(2),
  DAILY_AI_QUOTA: z.coerce.number().int().positive().optional(),
  MONTHLY_AI_QUOTA: z.coerce.number().int().positive().optional(),
  MONTHLY_GLOBAL_AI_CAP: z.coerce.number().int().min(0).optional(),
  MONTHLY_GLOBAL_SEARCH_CAP: z.coerce.number().int().min(0).optional()
});

export interface ServerConfig {
  nodeEnv: 'development' | 'production' | 'test';
  appEnv: 'production' | 'dev';
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  coversDir: string;
  staticDir: string;
  migrationsDir: string;
  adminEmail: string;
  geminiApiKey: string;
  googleBooksApiKey: string;
  resendApiKey: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  smtpPass: string;
  contactEmail: string;
  mailFrom: string;
  publicBaseUrl: string;
  vapidPublicKey: string;
  vapidPrivateJwk: string;
  vapidSubject: string;
  cronEnabled: boolean;
  cronNightlyHour: number;
  dailyAiQuota: number;
  monthlyAiQuota: number;
  /** Plafond mensuel global d'appels IA Gemini sur le serveur (0 = illimité). */
  monthlyGlobalAiCap: number;
  /** Plafond mensuel global de requêtes Google Search Grounding (défaut 4500, sous le seuil gratuit Tier 1 de 5000 ; 0 = désactivé). */
  monthlyGlobalSearchCap: number;
}

export function loadServerConfig(rawEnv: Record<string, string | undefined> = process.env): ServerConfig {
  const parsed = envSchema.parse(rawEnv);
  const dataDir = path.resolve(parsed.DATA_DIR);
  const dailyAiQuota = parsed.DAILY_AI_QUOTA ?? parsed.MONTHLY_AI_QUOTA ?? 5;
  const monthlyAiQuota = parsed.MONTHLY_AI_QUOTA ?? 30;
  const monthlyGlobalAiCap = parsed.MONTHLY_GLOBAL_AI_CAP ?? 1500;
  const monthlyGlobalSearchCap = parsed.MONTHLY_GLOBAL_SEARCH_CAP ?? 4500;
  const defaultPublicBaseUrl =
    parsed.APP_ENV === 'dev' ? 'https://dev.mabibliocloud.fr' : 'https://mabibliocloud.fr';
  const publicBaseUrl = (parsed.PUBLIC_BASE_URL || defaultPublicBaseUrl).replace(/\/+$/, '');
  return {
    nodeEnv: parsed.NODE_ENV,
    appEnv: parsed.APP_ENV,
    host: parsed.HOST,
    port: parsed.PORT,
    dataDir,
    dbPath: path.resolve(parsed.SQLITE_DB_PATH || path.join(dataDir, 'biblio.sqlite')),
    coversDir: path.resolve(parsed.COVERS_DIR || path.join(dataDir, 'covers')),
    staticDir: path.resolve(parsed.STATIC_DIR),
    migrationsDir: path.resolve(parsed.MIGRATIONS_DIR),
    adminEmail: parsed.ADMIN_EMAIL.toLowerCase(),
    geminiApiKey: parsed.GEMINI_API_KEY,
    googleBooksApiKey: parsed.GOOGLE_BOOKS_API_KEY,
    resendApiKey: parsed.RESEND_API_KEY,
    smtpHost: parsed.SMTP_HOST,
    smtpPort: parsed.SMTP_PORT,
    smtpSecure: parsed.SMTP_SECURE !== 'false',
    smtpUser: parsed.SMTP_USER,
    smtpPass: parsed.SMTP_PASS,
    contactEmail: parsed.CONTACT_EMAIL.toLowerCase(),
    mailFrom: parsed.MAIL_FROM,
    publicBaseUrl,
    vapidPublicKey: parsed.VAPID_PUBLIC_KEY,
    vapidPrivateJwk: parsed.VAPID_PRIVATE_JWK,
    vapidSubject: parsed.VAPID_SUBJECT,
    cronEnabled: parsed.CRON_ENABLED !== 'false',
    cronNightlyHour: parsed.CRON_NIGHTLY_HOUR,
    dailyAiQuota,
    monthlyAiQuota,
    monthlyGlobalAiCap,
    monthlyGlobalSearchCap
  };
}

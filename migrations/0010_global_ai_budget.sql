-- Migration 0010 : Compteur mensuel global des appels IA et requêtes Google Search Grounding (coupe-circuit FinOps serveur).

CREATE TABLE IF NOT EXISTS ai_global_monthly_usage (
  month_key TEXT PRIMARY KEY,
  ai_calls_used INTEGER NOT NULL DEFAULT 0,
  search_queries_used INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

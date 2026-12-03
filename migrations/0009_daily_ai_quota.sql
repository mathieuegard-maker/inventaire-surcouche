-- 0009_daily_ai_quota.sql
-- Ajoute le compteur journalier du quota IA sur `user_ai_usage` (tout en conservant le suivi mensuel et total historique).

ALTER TABLE user_ai_usage ADD COLUMN day_key TEXT;
ALTER TABLE user_ai_usage ADD COLUMN day_used INTEGER NOT NULL DEFAULT 0;

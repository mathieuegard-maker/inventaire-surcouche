-- 0014_user_tutorial_seen.sql
-- Ajoute le marqueur `tutorial_seen` sur les comptes utilisateurs (0 par défaut)
-- pour déclencher une fois le guide de prise en main à la première ouverture
-- (toujours revoyable ensuite dans Mon Profil -> Aide & Contact).

ALTER TABLE users ADD COLUMN tutorial_seen INTEGER NOT NULL DEFAULT 0;

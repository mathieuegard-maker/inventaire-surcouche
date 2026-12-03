-- migrations/0013_dedupe_main_category_subgenres.sql
-- Séparation stricte Genre principal (format) != Genres secondaires (thèmes).
-- Retire les 9 libellés exclusifs au Genre principal des listes de genres secondaires par défaut.
-- `Jeunesse` est volontairement conservé (utilisable à la fois comme Genre principal et comme thème secondaire, ex. BD + Jeunesse).

DELETE FROM app_default_genres
WHERE LOWER(TRIM(genre_label)) IN (
  'bd',
  'manga',
  'comics',
  'roman',
  'essai',
  'poésie / théâtre',
  'pratique',
  'art / beau livre',
  'autre'
);

DELETE FROM user_default_genres
WHERE LOWER(TRIM(genre_label)) IN (
  'bd',
  'manga',
  'comics',
  'roman',
  'essai',
  'poésie / théâtre',
  'pratique',
  'art / beau livre',
  'autre'
);

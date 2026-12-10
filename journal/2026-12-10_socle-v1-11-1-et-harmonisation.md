---
date: 2026-12-10
id: DEC-2026-12-10-socle-v1-11-1
titre: Socle v1.11.1 (activité foyer, étanchéité multi-comptes, historique complet) et harmonisation gouvernance
statut: actif
remplace: []
supprime: []
---

# DEC-2026-12-10-socle-v1-11-1 — Socle v1.11.1 & Harmonisation gouvernance

## Contexte
- L'historique détaillé des arbitrages d'architecture V2 jusqu'à la version `v1.9.1-dev.1` (migrations `0001` à `0015`) est consigné dans [`documentation/v2/02_PRINCIPES_ARCHITECTURE_V2.md`](../documentation/v2/02_PRINCIPES_ARCHITECTURE_V2.md) (conservé intact comme référence architecturale V2).
- Entre `v1.10.0` et `v1.11.1`, plusieurs évolutions structurantes (audit KISS/SOLID/DRY, journal d'activité du foyer, durcissement complet de l'étanchéité multi-comptes/foyers et historique complet des recherches/scans) ont été déployées en production sans encore disposer d'un journal `append-only` dédié ni d'un index actif daté léger.
- Suite à l'audit transversal `poste-et-agents` du 2026-12-10, la gouvernance du dépôt est alignée sur le standard à 4 sections (`AGENTS.md`), mémoire en 2 couches et script unique de clôture (`scripts/check-projet.py`).

## Décisions structurantes retenues

1. **Audit KISS/SOLID/DRY — Vagues P0 et P1 (`v1.10.0` → `v1.10.2`, `0016_indexes_and_integrity.sql`) :**
   - Ajout d'index de performance et d'intégrité (`0016`), sécurisation de la synchronisation offline et mutualisation DRY client/serveur (`sync-engine`, `text-normalize`, `getErrorMessage`, `date-format`, `subscribeBrowserWebPush`, `useClientPagination`, `useSortableGenres`, `useBookBatchActions`, `BookBatchModals`).
   - Les chantiers P2 (refactoring profond non critique à risque non nul) restent volontairement différés.

2. **Journal d'activité du foyer (`v1.11.0`, `0017_household_activity.sql`) :**
   - Création de `library_activity_events` et de `GET /api/me/activity` (`Cache-Control: no-store`, filtrable par membre et catégorie, pagination, rétention nocturne CRON 90 jours / 300 événements par foyer).
   - Enrichissement des événements avec `details.items` (jusqu'à 12 puces cliquables vers `/book/:id` ou `/series/:id`), champs modifiés, genres, éditions et canal d'ajout.
   - **Invariant de confidentialité absolu :** aucun événement n'est jamais enregistré pour `wishlist_reservations` (anti-spoiler cadeau) ni pour `user_reading_states` (statuts/notes de lecture strictement personnels).

3. **Étanchéité complète inter-comptes et inter-foyers (`v1.11.0`, `0018_series_private_library.sql`) :**
   - Client : historique récent scopé par compte + foyer (`biblio_recent_search_history_v2:${userId}:${libraryId}` avec purge automatique de la clé globale legacy `v1`), bandeau import scopé par `userId`, purge `pending_offline_scans` au changement de compte ou foyer, `resetState()` global sur tous les stores Pinia dans `App.vue`.
   - Serveur : isolation stricte des jobs personnels (`user_id` + `library_id` y compris SSE et annulation), déconnexion SSE forcée sur `logout`/changement mot de passe/suppression compte/changement foyer, isolation `/api/contact` par `user_id`, révocation atomique des connexions entrantes `friend_connections` à la régénération de `PUB-...`, et isolation des séries privées via `series.private_library_id` (en gardant `edition_signature = ''` intact pour le graphe de séries et en scopant `normalized_key = 'priv:' + libraryId + ':' + normKey`).

4. **Historique complet de toutes les recherches et scans (`v1.11.1`) :**
   - Tout scan (Scan simple, Mode Rafale, Vérification rapide) et toute recherche textuelle sont enregistrés immédiatement dans l'historique personnel (`consulted` / `not_found`), avec déduplication sur 30 minutes si une action *Collection* / *Wishlist* ou création manuelle suit, et relance en 1 clic des recherches textuelles mémorisées.

5. **Gouvernance harmonisée, mémoire 2 couches & `scripts/check-projet.py` (`v1.11.2-dev.1`) :**
   - Refonte d'`AGENTS.md` sur le squelette uniforme en 4 sections (correction des dérives `mem_limit: 1024m` et quota IA journalier `0009`/`0010`), suppression du doublon `.agents/skills/language_rules.md`.
   - Mémoire en 2 couches : index daté actif dans `documentation/v2/ETAT_ACTUEL.md` (bloc déterministe `BEGIN_INDEX_ACTIF` / `END_INDEX_ACTIF`) + journal strictement `append-only` à 1 fichier daté par entrée dans `journal/YYYY-MM-DD_<slug>.md`.
   - Point d'entrée unique de clôture `python3 scripts/check-projet.py` (syntaxe Python sans `__pycache__`, cohérence SemVer + index actif, contrôle `append-only` sur `migrations/` et `journal/`, hygiène anti-secrets + `gitleaks` avec `.gitleaksignore` borné aux 3 faux positifs de tests unitaires, garde-fou `docker-compose.tunnel.yml`, typechecks + Vitest, rappel `_inbox/` non bloquant).

## Alternatives écartées
- **Continuer d'empiler la chronologie dans `02_PRINCIPES_ARCHITECTURE_V2.md` :** écarté car le fichier atteint déjà 167 Ko et mélange principes durables et journal chronologique, rendant le contrôle `append-only` peu lisible.
- **Un fichier unique `journal/DECISIONS.md` :** écarté au profit d'un fichier par entrée (`journal/YYYY-MM-DD_<slug>.md`) avec frontmatter YAML standardisé, permettant un contrôle `append-only` Git strict par statut (`A` uniquement, identique à `migrations/`) et une génération déterministe de l'index actif.
- **Scoper les séries privées via `series.edition_signature` :** écarté car `series-graph.service.ts` interprète une `edition_signature` non vide comme un découpage éditorial secondaire ; le préfixage de `normalized_key` préserve le graphe de séries sans collision `UNIQUE`.

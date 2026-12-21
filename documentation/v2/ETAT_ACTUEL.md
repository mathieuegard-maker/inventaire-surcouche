# État Actuel & Index Actif — `biblio-collection` (`inventaire-surcouche`)

**Dernière mise à jour :** 2026-12-21  
**Version PROD (`main`) :** `v1.13.0` (tag `v1.13.0`, déploiement en cours via `serveur`)  
**Version DEV (`dev`) :** `v1.13.0` (réalignée sur PROD)  
**Schéma SQLite :** 19 migrations incrémentales appliquées (`migrations/0001_v2_initial.sql` → `migrations/0019_shelves.sql`)

---

## 1. Environnements actifs

| Environnement | Branche | URL | Dossier serveur | Conteneur & Port tunnel |
| --- | --- | --- | --- | --- |
| **Production** | `main` | `https://mabibliocloud.fr` | `/srv/docker/inventaire-surcouche` | `biblio-collection-app` → `127.0.0.1:8082` |
| **Pré-production (DEV)** | `dev` | `https://dev.mabibliocloud.fr` (Cloudflare Access) | `/srv/docker/inventaire-surcouche-dev` | `biblio-collection-dev` → `127.0.0.1:8083` (`CRON_ENABLED=false`) |

---

## 2. Points & décisions en vigueur (Index actif)

> Ce bloc est maintenu de manière déterministe depuis les fichiers `journal/YYYY-MM-DD_<slug>.md` (`statut: actif` non remplacés ni supprimés) et contrôlé automatiquement par `python3 scripts/check-projet.py`.

<!-- BEGIN_INDEX_ACTIF -->
| Date | ID | Décision en vigueur | Entrée |
| --- | --- | --- | --- |
| 2026-12-21 | `DEC-2026-12-21-scan-ami-v1-13-0` | Vérification rapide par scan ISBN-13 chez un ami (v1.13.0) | [`2026-12-21_scan-isbn-chez-ami-v1-13-0.md`](../../journal/2026-12-21_scan-isbn-chez-ami-v1-13-0.md) |
| 2026-12-19 | `DEC-2026-12-19-etageres-v1-12-0` | Système d’étagères hiérarchiques foyer (1–3 niveaux, v1.12.0) | [`2026-12-19_systeme-etageres-foyer-v1-12-0.md`](../../journal/2026-12-19_systeme-etageres-foyer-v1-12-0.md) |
| 2026-12-10 | `DEC-2026-12-10-socle-v1-11-1` | Socle v1.11.1 (activité foyer, étanchéité multi-comptes, historique complet) et harmonisation gouvernance | [`2026-12-10_socle-v1-11-1-et-harmonisation.md`](../../journal/2026-12-10_socle-v1-11-1-et-harmonisation.md) |
<!-- END_INDEX_ACTIF -->

---

## 3. État technique synthétique

- **Socle V2 Clean Room complet** (Jalons 0 → 7 livrés) : séparation étanche `src/shared/`, `src/server/` (Hono + `DatabaseAdapter` / `better-sqlite3` WAL), `src/client/` (Vue 3 + Pinia + Vue Router + PWA Workbox inline).
- **Dernières capacités livrées en production (`v1.10.0` → `v1.13.0`) :**
  - Audit KISS/SOLID/DRY P0 + P1 + index SQL (`0016`).
  - Journal d'activité du foyer détaillé dans *Mon Profil* (`0017`, `GET /api/me/activity`, puces cliquables `details.items`, purge CRON 90j / 300 événements, zéro fuite lecture/cadeau).
  - Étanchéité stricte multi-comptes et inter-foyers (`0018` `series.private_library_id`, isolation `localStorage` par `userId:libraryId`, jobs/SSE/contact/révocation `PUB-...` durcis).
  - Historique complet de toutes les recherches et scans (Scan simple, Mode Rafale, Recherche textuelle, Vérification rapide) avec déduplication 30 min et relance en 1 clic.
  - Système d'étagères hiérarchiques foyer (`0019`, 1–3 niveaux configurables, API `/api/library/shelves/*`, bloc personnel + propagation série entière, 4e onglet *Étagères* dans Collection, synchro offline LWW `SET_SHELF`, export CSV/JSON, strictement privé).
  - Scan ISBN-13 rapide chez un ami (`GET /api/social/share/:token/check-isbn/:isbn`, boutons dans *Mes amis* et liste partagée, réservation cadeau anti-spoiler, lecture seule stricte).
- **Suite de validation active :** `python3 scripts/check-projet.py` (typecheck client + serveur, 61 fichiers Vitest / 341 tests, cohérence SemVer + index actif, contrôle `append-only` sur `migrations/` et `journal/`, scan `gitleaks`, garde-fou `docker-compose.tunnel.yml`, rappel `_inbox/`).

---

## 4. Dettes connues & Pistes d'évolution (Backlog)

### Dettes techniques en réserve
- **Vague P2 (audit KISS/SOLID/DRY `v1.10.0`) :** refactorings structurels non critiques à risque non nul volontairement mis en réserve pour ne pas déstabiliser le socle en production.

### Pistes d'évolution produit (note du 2026-12-06, rapatriées depuis `second-cerveau`)
- **Détection des nouveautés :** trouver une nouvelle façon de détecter / trouver les nouveautés ; suivi des nouveautés par auteur.
- **Import & onboarding :** revoir l'onboarding d'import ; import direct pré-mappé depuis **Bubble**, **BDGest**, **Babelio** et **Goodreads**.
- **Organisation & gestion de collection :** **Listes / Étagères libres** (multi-appartenance thématique — *Emplacement physique* livré en `v1.12.0`), champ **État** (*Neuf / Très bon / Bon / Usé*), vue transversale dédiée **« Tomes manquants »** listant tous les trous dans toutes les séries en cours, et **Pile à lire** dédiée.
- **Prêts :** suivi des prêts plus proactif.

---

## 5. Références documentaires associées

- Architecture & spécifications fondatrices V2 (`≤ v1.9.1`) : [`02_PRINCIPES_ARCHITECTURE_V2.md`](./02_PRINCIPES_ARCHITECTURE_V2.md), [`04_ARCHITECTURE_TECHNIQUE_V2.md`](./04_ARCHITECTURE_TECHNIQUE_V2.md), [`03_MATRICE_BIJECTION_V1_V2.md`](./03_MATRICE_BIJECTION_V1_V2.md).
- Exploitation & sécurité : [`../DEPLOIEMENT_SERVEUR_DEBIAN.md`](../DEPLOIEMENT_SERVEUR_DEBIAN.md), [`../GUIDE_URGENCE_SECURITE.md`](../GUIDE_URGENCE_SECURITE.md).

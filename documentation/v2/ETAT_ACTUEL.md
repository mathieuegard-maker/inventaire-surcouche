# État Actuel & Index Actif — `biblio-collection` (`inventaire-surcouche`)

**Dernière mise à jour :** 2026-12-10  
**Version PROD (`main`) :** `v1.11.1` (commit `dc6b5e2`, tag `v1.11.1`)  
**Version DEV (`dev`) :** `v1.11.2-dev.1` (chantier harmonisation gouvernance & outillage)  
**Schéma SQLite :** 18 migrations incrémentales appliquées (`migrations/0001_v2_initial.sql` → `migrations/0018_series_private_library.sql`)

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
| 2026-12-10 | `DEC-2026-12-10-socle-v1-11-1` | Socle v1.11.1 (activité foyer, étanchéité multi-comptes, historique complet) et harmonisation gouvernance | [`2026-12-10_socle-v1-11-1-et-harmonisation.md`](../../journal/2026-12-10_socle-v1-11-1-et-harmonisation.md) |
<!-- END_INDEX_ACTIF -->

---

## 3. État technique synthétique

- **Socle V2 Clean Room complet** (Jalons 0 → 7 livrés) : séparation étanche `src/shared/`, `src/server/` (Hono + `DatabaseAdapter` / `better-sqlite3` WAL), `src/client/` (Vue 3 + Pinia + Vue Router + PWA Workbox inline).
- **Dernières capacités livrées en production (`v1.10.0` → `v1.11.1`) :**
  - Audit KISS/SOLID/DRY P0 + P1 + index SQL (`0016`).
  - Journal d'activité du foyer détaillé dans *Mon Profil* (`0017`, `GET /api/me/activity`, puces cliquables `details.items`, purge CRON 90j / 300 événements, zéro fuite lecture/cadeau).
  - Étanchéité stricte multi-comptes et inter-foyers (`0018` `series.private_library_id`, isolation `localStorage` par `userId:libraryId`, jobs/SSE/contact/révocation `PUB-...` durcis).
  - Historique complet de toutes les recherches et scans (Scan simple, Mode Rafale, Recherche textuelle, Vérification rapide) avec déduplication 30 min et relance en 1 clic.
- **Suite de validation active :** `python3 scripts/check-projet.py` (typecheck client + serveur, 58 fichiers Vitest / 334 tests, cohérence SemVer + index actif, contrôle `append-only` sur `migrations/` et `journal/`, scan `gitleaks`, garde-fou `docker-compose.tunnel.yml`, rappel `_inbox/`).

---

## 4. Dettes connues & Pistes d'évolution (Backlog)

### Dettes techniques en réserve
- **Vague P2 (audit KISS/SOLID/DRY `v1.10.0`) :** refactorings structurels non critiques à risque non nul volontairement mis en réserve pour ne pas déstabiliser le socle en production.

### Pistes d'évolution produit (note du 2026-12-06, rapatriées depuis `second-cerveau`)
- **Détection des nouveautés :** trouver une nouvelle façon de détecter / trouver les nouveautés ; suivi des nouveautés par auteur.
- **Import & onboarding :** revoir l'onboarding d'import ; import direct pré-mappé depuis **Bubble**, **BDGest**, **Babelio** et **Goodreads**.
- **Organisation & gestion de collection :** organisation personnalisée (**Emplacement physique** & **Listes / Étagères libres**), champ **État** (*Neuf / Très bon / Bon / Usé*), vue transversale dédiée **« Tomes manquants »** listant tous les trous dans toutes les séries en cours, et **Pile à lire** dédiée.
- **Prêts :** suivi des prêts plus proactif.

---

## 5. Références documentaires associées

- Architecture & spécifications fondatrices V2 (`≤ v1.9.1`) : [`02_PRINCIPES_ARCHITECTURE_V2.md`](./02_PRINCIPES_ARCHITECTURE_V2.md), [`04_ARCHITECTURE_TECHNIQUE_V2.md`](./04_ARCHITECTURE_TECHNIQUE_V2.md), [`03_MATRICE_BIJECTION_V1_V2.md`](./03_MATRICE_BIJECTION_V1_V2.md).
- Exploitation & sécurité : [`../DEPLOIEMENT_SERVEUR_DEBIAN.md`](../DEPLOIEMENT_SERVEUR_DEBIAN.md), [`../GUIDE_URGENCE_SECURITE.md`](../GUIDE_URGENCE_SECURITE.md).

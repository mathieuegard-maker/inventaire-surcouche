# Index de la Documentation Projet (`biblio-collection`)

La documentation est strictement segmentée par version et organisée selon une **mémoire en 2 couches** :

## 1. Mémoire active en 2 couches (À lire en premier)
* **Couche État actuel & Index actif :** [`v2/ETAT_ACTUEL.md`](./v2/ETAT_ACTUEL.md) — État synthétique daté (versions PROD/DEV, migrations, invariants actifs générés depuis `journal/`, dettes en réserve).
* **Couche Historique immuable (`append-only`) :** [`../journal/`](../journal/) — 1 fichier daté par décision structurante (`YYYY-MM-DD_<slug>.md`), prenant le relais chronologique de `v2/02_PRINCIPES_ARCHITECTURE_V2.md` à partir de `v1.10.x`.

## 2. Spécifications & Référence Architecture V2 — `documentation/v2/`
* [`v2/01_CARTOGRAPHIE_V1.md`](./v2/01_CARTOGRAPHIE_V1.md) — Cartographie exhaustive de la V1 (workflows UX, routes, tables SQLite, doublons et dettes à ne pas reproduire).
* [`v2/02_PRINCIPES_ARCHITECTURE_V2.md`](./v2/02_PRINCIPES_ARCHITECTURE_V2.md) — Principes d'architecture Clean Room V2, pipeline 3 étages, algorithmes anti-collections poche et séries à redécoupage, primauté utilisateur et historique des arbitrages `≤ v1.9.1`.
* [`v2/03_MATRICE_BIJECTION_V1_V2.md`](./v2/03_MATRICE_BIJECTION_V1_V2.md) — Matrice exhaustive des 52 fonctionnalités UX et portées de données (`Local`, `Utilisateur`, `Foyer`, `Catalogue Central`) servant de checklist de bijection V1 → V2.
* [`v2/04_ARCHITECTURE_TECHNIQUE_V2.md`](./v2/04_ARCHITECTURE_TECHNIQUE_V2.md) — Blueprint technique complet : arborescence étanche `shared`/`server`/`client`, règles de dépendance, schéma SQLite V2 (25 tables initiales), contrat API unique `/api/*` et 4 moteurs clés.
* [`v2/05_PLAN_EXECUTION_V2.md`](./v2/05_PLAN_EXECUTION_V2.md) — Feuille de route Clean Room V2 en 8 jalons incrémentaux et testables (Jalon 0 → Jalon 7) avec preuve de couverture 52/52.

## 3. Exploitation & Sécurité (Commun V1 & V2)
* [`DEPLOIEMENT_SERVEUR_DEBIAN.md`](./DEPLOIEMENT_SERVEUR_DEBIAN.md) — Procédures d'exploitation applicative (Docker + Cloudflare Tunnel, sauvegardes, déploiement).
* [`GUIDE_URGENCE_SECURITE.md`](./GUIDE_URGENCE_SECURITE.md) — Procédures d'urgence et rotation des secrets en cas d'incident.

## 4. Archive Historique — `documentation/v1/` (Lecture historique uniquement)
Contient l'historique complet de la V1 (tag Git `v1.0-archive`, commit `9234b8a`) : cahier des charges initial, spécifications V3/V4, journal `ETAT_PROJET.md` et archives `historique/`. **Ne pas utiliser comme spécification pour les développements V2.**

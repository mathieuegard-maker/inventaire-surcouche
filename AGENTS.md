# Règles Projet & Constitution Architecture V2 — `biblio-collection`

Ce document complète la Charte Globale pour le dépôt `inventaire-surcouche` (`biblio-collection` V2) et prévaut sur les conventions locales du projet.

**Profil de droits :** Profil 2 — Dev applicatif (cf. `MATRICE_DROITS_AGENTS.md`).

---

## 1. Contexte & Mémoire de référence

* **Objet du dépôt :** application web/PWA de gestion de bibliothèque personnelle et de foyer adossée à un Catalogue Central collaboratif (architecture Clean Room V2, `src/shared/`, `src/server/`, `src/client/`).
* **Mémoire projet en 2 couches :**
  * **État actuel & Index actif daté :** [`documentation/v2/ETAT_ACTUEL.md`](./documentation/v2/ETAT_ACTUEL.md) (à lire en priorité ; son bloc `<!-- BEGIN_INDEX_ACTIF --> ... <!-- END_INDEX_ACTIF -->` recense les décisions en vigueur issues de `journal/`).
  * **Historique immuable (`append-only`) :** dossier [`journal/`](./journal/) — **1 fichier daté par entrée** (`journal/YYYY-MM-DD_<slug>.md` avec frontmatter YAML `date`, `id`, `titre`, `statut: actif|cloture`, `remplace: [...]`, `supprime: [...]`) prenant le relais chronologique de `02_PRINCIPES_ARCHITECTURE_V2.md` à partir de `v1.10.x`.
* **Segmentation stricte de `documentation/` :**
  * `documentation/v2/` = **référence active V2** :
    * [`01_CARTOGRAPHIE_V1.md`](./documentation/v2/01_CARTOGRAPHIE_V1.md) — État des lieux V1, doublons et couplages à éliminer.
    * [`02_PRINCIPES_ARCHITECTURE_V2.md`](./documentation/v2/02_PRINCIPES_ARCHITECTURE_V2.md) — Principes d'architecture, algorithmes et historique des arbitrages `≤ v1.9.1`.
    * [`03_MATRICE_BIJECTION_V1_V2.md`](./documentation/v2/03_MATRICE_BIJECTION_V1_V2.md) — Inventaire des 52 fonctionnalités et portées de données à garantir (cocher `☑` dès qu'une fonctionnalité est implémentée et testée).
    * [`04_ARCHITECTURE_TECHNIQUE_V2.md`](./documentation/v2/04_ARCHITECTURE_TECHNIQUE_V2.md) — Blueprint technique (`shared`/`server`/`client`, schéma SQLite V2, contrat API unique `/api/*`).
    * [`05_PLAN_EXECUTION_V2.md`](./documentation/v2/05_PLAN_EXECUTION_V2.md) — Feuille de route et jalons V2 (Jalon 0 → Jalon 7).
  * `documentation/v1/` = **archive historique V1** (tag Git `v1.0-archive` ; ne pas réimporter ses patterns legacy).
  * [`documentation/DEPLOIEMENT_SERVEUR_DEBIAN.md`](./documentation/DEPLOIEMENT_SERVEUR_DEBIAN.md) et [`documentation/GUIDE_URGENCE_SECURITE.md`](./documentation/GUIDE_URGENCE_SECURITE.md) = exploitation applicative et sécurité.

---

## 2. Invariants & Règles locales

### 2.1 Architecture Clean Room en 3 couches étanches
* **Clean Room :** reprendre uniquement des algorithmes purs validés (parseur MARC, normalisation ISBN, calcul intégrales), jamais d'orchestrateurs ou routes legacy V1.
* **`src/shared/` :** types, schémas **Zod**, dictionnaire `i18n` (`src/shared/locales/fr.ts`), utilitaires purs et parseurs bibliographiques — **zéro import Vue, Node.js, SQL ou réseau**.
* **`src/server/` :** serveur **Hono** + **un seul routeur API typé (`/api/*`)** + services métier + **Repositories SQL standard** au-dessus d'un adaptateur DB (`DatabaseAdapter`, implémenté sur `better-sqlite3` WAL et remplaçable par PostgreSQL sans toucher au métier).
* **`src/client/` :** **client mince Vue 3 + Pinia + Vue Router + PWA** (affichage, cache de lecture, file d'actions offline uniquement).

### 2.2 Les 3 espaces de données, synchronisation & étanchéité
* **Vocabulaire officiel (1 fichier SQLite WAL serveur, 2 espaces serveur + 1 cache appareil) :**
  1. **Catalogue Central (Serveur — Commun)** : source de vérité bibliographique partagée (œuvres, éditions, ISBN, franchises, découpages séries, tomes connus même non possédés).
  2. **Espace Foyer & Compte (Serveur — Privé)** :
     * *Foyer (`library_id`)* : possessions, wishlist, prêts, alertes nouveautés, journal d'activité foyer (`library_activity_events`), surcharges privées, livres et séries privés (`private_library_id`).
     * *Compte (`user_id`)* : identifiants, **statut de lecture, note, notes perso** (strictement individuels), genres par défaut, amis suivis, thème, préférences notifications, quota IA, jobs personnels (Photo/Dictée/Import).
  3. **Cache Local (Appareil — Hors-ligne)** : miroir IndexedDB + Cache API PWA + une unique file d'envoi offline datée (`outbox`) + historique local de recherches/scans strictement scopé par `userId:libraryId`.
* **Synchronisation hors-ligne (`PUSH d'abord, PULL ensuite`) :** toute action hors-ligne est appliquée localement et empilée dans l'`outbox`. Au retour réseau, le client **PUSH d'abord** toute son `outbox` avant de **PULL** les changements distants ; en cas de conflit simultané sur un même champ, le timestamp le plus récent gagne (*Last-Write-Wins*).
* **Étanchéité stricte multi-comptes / inter-foyers :** les livres/séries privés (`private_library_id`), jobs/SSE personnels (`user_id` + `library_id`), fils `/api/contact`, historiques `localStorage` et stores Pinia (`resetState()` au changement de compte/foyer) ne doivent jamais fuiter entre comptes ni entre foyers. Pour les séries privées, conserver `edition_signature = ''` intact et scoper `normalized_key = 'priv:' + libraryId + ':' + normKey`.

### 2.3 Primauté absolue de l'utilisateur (`Couche 3 > Couche 2 > Couche 1.5 > Couche 1`)
* **Couche 1 (Robots : BnF, SUDOC, Wikidata, CRON) :** ne peut **jamais** écraser un champ verrouillé en Couche 1.5, 2 ou 3.
* **Couche 1.5 (Intelligence Collective — `collective_locked_fields_json`) :** agrégation `1 foyer = 1 voix` sur `library_books` + `collective_signals`, **strictement en sommeil sous 10 foyers actifs (`≥ 10` livres chacun)** ; au-delà, auto-application sur champs factuels simples (`< 10` voix : `0` opposition explicite ; `≥ 10` voix : borne inférieure de Wilson 95 % `≥ 0,70` + ratio `≥ 90 %`) et digeste hebdomadaire Admin pour les cas structurels/conflits (mémoire des rejets `×3`). Ne peut **jamais** écraser la Couche 2 Admin ni la Couche 3 Foyer.
* **Couche 2 (Catalogue Maître Admin — `locked_fields_json`) :** chaque champ corrigé depuis `/admin` — ou par un compte **`is_admin = 1`** depuis sa fiche personnelle avec l'option cochée par défaut (`propagateToCentral`, strictement limitée aux métadonnées factuelles modifiées : hors couvertures, sous-genres, exclusions de série `hiddenSeriesIds`, suppressions de bibliothèque, fusions et livres privés, et strictement ignorée pour tout compte non-admin y compris les autres membres du même foyer) — est inscrit dans `locked_fields` et protégé contre les robots et le collectif.
* **Couche 3 (Décisions Foyer / Utilisateur) :** souveraine à l'affichage (couvertures choisies, séries rattachées/exclues, one-shots, intégrales, titres/genres), survit à tout rescan ou ré-enrichissement (réinitialisable uniquement sur clic explicite).

### 2.4 Sécurité, rôles & couvertures
* **Authentification stricte :** 100 % des routes privées protégées par cookie `HttpOnly; Secure; SameSite=Lax` (**zéro fallback `userUri`**).
* **Séparation Moi ≠ Admin maîtrisée :** aucune action personnelle d'un compte non-admin ne touche le Catalogue Central ; suppressions catalogue, couvertures par défaut et fusions globales restent réservées à `/admin`.
* **Admin automatique & succession Foyer :** admin initial attribué via `ADMIN_EMAIL` dans `.env` (zéro commande SQL manuelle) ; si le `owner` supprime ou quitte un foyer partagé, le membre le plus ancien est automatiquement promu `owner`.
* **Couvertures :** côté serveur, téléchargées une fois, compressées en **WebP (~15–35 Ko)** et stockées sur disque `/data/covers/` (nettoyage nocturne des orphelins > 30j) ; côté client, cache binaire via le **Cache API du Service Worker PWA** (`CacheFirst` sur `/api/covers/*`).

### 2.5 Pipeline bibliographique en 3 étages, séries & tâches de fond (zéro hardcoding)
* **Acquisition en 3 étages :**
  1. **Étage 1 (Canal → ISBN-13)** : Scan simple, Rafale, Saisie, Photo IA, Dictée IA, Recherche ou Import produit un ISBN-13 propre.
  2. **Étage 2 (Collecte parallèle & Tableau Comparatif)** : interrogation parallèle BnF (`https://catalogue.bnf.fr/api/SRU` via `node:https` IPv4 forcé `family: 4`), SUDOC (ABES), Inventaire.io, Wikidata, Google Books (circuit-breaker 429) et Open Library → remplissage d'un tableau comparatif normalisé champ par champ avant arbitrage.
  3. **Étage 3 (Graphe `Édition ↔ Œuvre ↔ Série`)** : expansion de série **par le graphe d'abord** (Wikidata `P179`/`P1545` + Inventaire `P629`, autorisant la création d'un tome officiel avant résolution de son ISBN FR), puis BnF `460$3` (`bib.ens2bib`) / texte en filet de sécurité.
* **Règles bibliographiques algorithmiques (zéro liste ou mot-clé éditorial en dur) :**
  * **Anti-fausses séries (collections poche type *Totem*, *Folio*…) :** distinction MARC (`460` ensemble vs `225/410` collection) + confrontation `Œuvre vs Édition` + test d'hétérogénéité des auteurs (sans bloquer les séries anthologiques ancrées `P179`/`460`).
  * **Séries à redécoupage continu (Comics/Mangas type *Fables* / *Urban Nomad*) :** modèle 2 étages **Franchise → Découpage Éditorial**. Fusion/séparation par le **contenu** (`N° de tome + Titre d'album + Pagination`), jamais par le seul libellé de collection.
  * **Intégrales, Hors-séries & UNIMARC :** ne jamais déduire `isIntegral` du seul nombre de pages ; évaluer `is_hors_serie` après agrégation ; ignorer l'en-tête technique UNIMARC `100$a` (`^\d{8}[a-z|]\d{4}`).
* **Tâches de fond & CRON :**
  * **Photo IA, Dictée IA & jobs longs 100 % serveur (`background_jobs`) :** clé Gemini serveur + **quota IA journalier utilisateur (`DAILY_AI_QUOTA`, migration `0009`) + coupe-circuit budgétaire mensuel global (`0010`)**, terme *BYOK* supprimé ; continuité mobile ↔ ordinateur via flux SSE / store global unique.
  * **Worker continu vs CRON calendaire :** le worker dépile en continu jobs et file d'enrichissement (régulateur BnF/Wikidata) ; le CRON (`cron_runs` idempotent, rattrapage après redémarrage) gère les digests horaires (Push VAPID / Resend) et la veille nocturne (nouveautés, éditions sœurs, purge logs, couvertures orphelines et rétention 90j/300 événements de `library_activity_events`).

### 2.6 Règles UX & Design System spécifiques
* **Multi-thèmes & socles UI :** CSS modulaire `[data-theme="..."]` (`tokens`, `base`, `primitives`, `layouts`), dictionnaire typé `src/shared/locales/fr.ts`, composants socles uniques `<BaseModal>` (pile native, `Escape`, backdrop, scroll lock) et `<ToastHost>` global.
* **Confirmations & prêts :** confirmation obligatoire sur toute suppression ; si la sélection contient des livres prêtés, les non prêtés confirmés sont supprimés et chaque livre prêté fait l'objet d'un choix individuel (*Annuler sa suppression* vs *Marquer rendu et supprimer*).
* **Partage Amis strict & Réservation Cadeau anti-spoiler :** accès listes uniquement via QR Code, code ou lien partagé (révocable par régénération avec purge atomique des connexions entrantes). La réservation cadeau (*« Je l'offre »*) est visible par les autres amis, **strictement masquée côté API pour le propriétaire et son foyer**, exclue du journal d'activité foyer, et purgée automatiquement quand le livre passe en *Possédé*.
* **Autres invariants UX :** pas de gestion de doublons physiques (hors intégrales couvrant des tomes), export utilisateur CSV et JSON depuis *Mon Profil*, sélection automatique du texte au focus des champs de saisie.

### 2.7 Exploitation applicative locale (Docker + Cloudflare Tunnel)
* **Production (`main`) :** `/srv/docker/inventaire-surcouche`, URL `https://mabibliocloud.fr`, conteneur `biblio-collection-app` sur `127.0.0.1:8082`.
* **Pré-production / Dev (`dev`) :** `/srv/docker/inventaire-surcouche-dev`, URL `https://dev.mabibliocloud.fr` (protégée par **Cloudflare Access**), conteneur `biblio-collection-dev` sur `127.0.0.1:8083`, `APP_ENV=dev`, `CRON_ENABLED=false` (zéro mail/push parasite, `X-Robots-Tag: noindex`, manifeste PWA `Ma Biblio DEV` + badge UI `DEV`). Clonage ponctuel prod → dev (lecture seule sur prod, sessions/push purgés) via `scripts/clone-prod-to-dev.sh`.
* **Conteneur & Tunnel :** toujours utiliser `docker-compose.tunnel.yml` (port exposé exclusivement sur `127.0.0.1:${BIBLIO_TUNNEL_PORT:-8082}:3000`, non-root `node`, `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges:true`, `mem_limit: 1024m`). Données montées sur `/data` (`biblio.sqlite` + `covers/`), sauvegarde automatique pré-migration dans `deploy.sh`.
* **En-têtes PWA & Caméra :** préserver `Cache-Control: no-cache, no-store, must-revalidate` sur `/sw.js` et `/sw-push.js`, `Content-Type: application/manifest+json; charset=utf-8` sur `/manifest.webmanifest`, et `Permissions-Policy: camera=(self)`.
* **Exploitation sans SSH direct (Profil 2) :** zéro `ssh`/`scp` direct vers le Dell (bloqué mécaniquement) — tout déploiement (`dev`/`main`), redémarrage ou consultation de logs passe par un push GitHub puis une demande à `serveur` (`_inbox/` pour prod/jalons, ou demande directe de Mathieu en session d'itération rapide sur `biblio-dev`). `migrations/` est mécaniquement protégé `append-only` ; un `.env` local déclenche une confirmation humaine.

---

## 3. Workflow Git, Versioning & Vérifications obligatoires

* **Flux Git obligatoire (`dev` → `main`) :** développer et tester d'abord sur `dev` déployée sur `dev.mabibliocloud.fr` ; ne fusionner sur `main` et déployer en production qu'après validation.
* **Versioning SemVer strict (`package.json` + `src/shared/version.ts`, vérifié par `src/server/version.test.ts`) :**
  * **Branche `dev` :** suffixe `-dev.N` sur la prochaine version cible (`1.11.2-dev.1`, `1.12.0-dev.1`…) sans faire sauter les numéros de PROD.
  * **Branche `main` :** retirer `-dev.N` au passage en PROD pour livrer un numéro propre `X.Y.Z` + tag annoté `vX.Y.Z` (puis réaligner `dev` sur `X.Y.Z`).
  * Mentionner **systématiquement le numéro de version dans le message de commit** (`feat(v1.12.0-dev.1): ...`, `fix(v1.11.2-dev.1): ...`, `release(v1.11.2): ...`).
* **Migrations SQL incrémentales :** toute évolution de schéma crée un nouveau fichier `migrations/XXXX_*.sql` testé automatiquement de `0001` à `N` sur SQLite `:memory:`.
* **Commande unique de clôture obligatoire :** exécuter avant tout commit ou déploiement :
  ```bash
  python3 scripts/check-projet.py
  ```
  (exécute `npm run typecheck`, `npm run test:run`, vérifie la syntaxe Python sans `__pycache__`, la synchronisation SemVer DEV/PROD, la cohérence déterministe de l'index actif dans `documentation/v2/ETAT_ACTUEL.md`, l'immutabilité `append-only` de `migrations/` et `journal/`, l'hygiène anti-secrets + `gitleaks`, le durcissement de `docker-compose.tunnel.yml` et signale en `[WARN]` non bloquant tout fichier en attente dans `~/projets/_inbox/`).

---

## 4. Interdictions locales

* **Zéro secret dans Git :** `ADMIN_EMAIL`, `JWT_SECRET`, `GEMINI_API_KEY`, `RESEND_API_KEY`, `VAPID_PRIVATE_JWK`, `.env` et `biblio.sqlite` vivent exclusivement hors Git (sur le serveur dans `.env` / `/data`).
* **Docker & réseau :** ne **jamais** utiliser `docker-compose.yml` (Caddy banni), ne **jamais** binder un port sur `0.0.0.0`, et ne **jamais** toucher aux ports `80`, `443` ou `8081` (`effectif_MAR`).
* **Architecture & dette V1 :** zéro vestige Cloudflare/D1/R2/Wrangler, zéro double routeur (`/api/gateway` banni), zéro dépendance circulaire, zéro import `src/server/` → `src/client/`, zéro logique métier bibliographique lourde côté navigateur.
* **Couvertures :** zéro image base64 dans SQLite ou dans IndexedDB.
* **Immutabilité :** ne **jamais** modifier, renommer ou supprimer une migration SQL déjà commitée dans `migrations/` ni une entrée existante de `journal/`.

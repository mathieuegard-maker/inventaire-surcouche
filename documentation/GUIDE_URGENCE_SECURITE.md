# Guide d'Urgence Sécurité — `mabibliocloud.fr`

> **Document autonome à conserver dans votre cloud privé (iCloud, Dropbox, gestionnaire de mots de passe) pour pouvoir réagir en 30 secondes depuis votre téléphone ou votre ordinateur, même dans 6 mois sans aucun autre contexte.**
>
> *Dernière mise à jour : version `v2.13.0` (Vagues 1 & 2 Sécurité + `SecurityMonitorService`).*

---

## 1. L'Essentiel en 30 Secondes (La Règle d'Or)

### Faut-il paniquer quand je reçois une notification Push de sécurité ?
**Non.** Toutes les alertes Push envoyées par l'application signifient que **la protection intégrée a DÉJÀ bloqué la tentative** (`HTTP 400`, `403`, `429` ou `413`). L'alerte vous prévient qu'une IP extérieure sonde ou attaque le site afin que vous puissiez décider si vous la bloquez ou si vous coupez l'accès.

### Est-ce qu'une seule action couvre 100 % des scénarios en urgence ?
**OUI pour stopper immédiatement toute menace (confinement).**

> **L'ACTION UNIVERSELLE EN 15 SECONDES (depuis votre téléphone, sans ordinateur ni SSH) :**
> Désactiver ou supprimer la route publique **`mabibliocloud.fr`** dans **Cloudflare Zero Trust → Tunnels** (voir **Fiche A** ci-dessous).
>
> * **Effet immédiat (< 5 secondes) :** plus aucune requête Internet n'atteint votre conteneur Docker `biblio-collection-app`.
> * **Aucune donnée perdue :** votre base SQLite et vos couvertures restent intactes sur le serveur.
> * **Aucun impact collatéral :** `effectif_MAR` (port `8081`) et votre réseau domestique continuent de fonctionner normalement.
> * *Alternative si vous êtes devant votre ordinateur (SSH) :* `ssh serveur "docker stop biblio-collection-app"` (même effet instantané).

**Quand cette seule action ne suffit pas ?**
Uniquement **après** avoir calmé l'urgence, avant de rouvrir le site, selon le type d'alerte :
* S'il s'agit juste d'une IP qui spamme → inutile même de couper le site : **bloquez l'IP dans Cloudflare WAF** (**Fiche B**).
* Si vous soupçonnez qu'un compte, un mot de passe, un code Foyer/Amis ou la clé Gemini a fuité → faites la **rotation ciblée** (**Fiche D**) avant de rouvrir.

---

## 2. Architecture & Repères Serveur (sans aucun secret)

| Élément | Valeur exacte |
| :--- | :--- |
| **Site public (Production)** | `https://mabibliocloud.fr` |
| **Site privé (Pré-prod / DEV)** | `https://dev.mabibliocloud.fr` *(déjà protégé par Cloudflare Access)* |
| **Serveur physique** | Dell OptiPlex 3060 Micro — Debian 13 Trixie (`ssh serveur`) |
| **Dossier Production** | `/srv/docker/inventaire-surcouche` |
| **Conteneur Docker Prod** | `biblio-collection-app` (écoute locale `127.0.0.1:8082` → `3000`) |
| **Conteneur Docker Dev** | `biblio-collection-dev` (écoute locale `127.0.0.1:8083` → `3000`) |
| **Autre app sur le serveur** | `effectif_MAR` sur `127.0.0.1:8081` (**ne jamais toucher ni couper `cloudflared` globalement**) |
| **Tunnel Cloudflare** | Dashboard : `https://one.dash.cloudflare.com` → *Networks → Tunnels* |
| **WAF / Pare-feu Cloudflare** | Dashboard : `https://dash.cloudflare.com` → domaine `mabibliocloud.fr` → *Security* |
| **Sauvegardes automatiques** | Tous les jours à `03h00` vers Google Drive (`/srv/backups/backup-serveur.sh`) + sauvegarde pré-déploiement dans `/srv/docker/inventaire-surcouche/backups/` |

---

## 3. Matrice de Décision par Alerte (Scénario par Scénario)

Chaque notification Push indique un **code d'événement exact** et l'**adresse IP** de l'émetteur. Utilisez ce tableau pour choisir la bonne réaction.

| Code d'alerte | Canal | Ce qui s'est passé (déjà bloqué) | Danger réel | Réaction immédiate recommandée | Vérification / action post-incident |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`SSRF_BLOCKED`** | **Push immédiat** *(CRITIQUE)* | Quelqu'un (connecté) a essayé de faire requêter votre serveur vers une IP interne (`127.0.0.1`, `192.168.x.x`, métadonnées) via l'import d'URL de couverture ou Web Push. | **Élevé** (attaquant actif ciblant votre réseau/serveur). | **1.** Bloquer l'IP dans Cloudflare WAF (**Fiche B**).<br>**2.** Ouvrir `/admin → Utilisateurs` et **bannir** le compte coupable (son `userId` figure dans `/admin → Logs`, filtre `security`).<br>**3.** Si plusieurs IPs ou doute : **couper la route Tunnel** (**Fiche A**). | Vérifier les comptes récemment créés (**Fiche C**). Aucune fuite réseau possible car bloqué avant connexion. |
| **`RESET_CODE_BRUTEFORCE`** | **Push immédiat** *(CRITIQUE)* | Quelqu'un a tenté 5 faux codes à 6 chiffres pour réinitialiser le mot de passe d'un utilisateur. Le code a été **définitivement détruit**. | **Élevé** (tentative de prise de contrôle d'un compte précis). | **1.** Bloquer l'IP dans Cloudflare WAF (**Fiche B**).<br>**2.** Si c'est votre compte ou celui d'un proche, prévenir la personne que le code reçu par mail n'est plus valide. | Vérifier que l'utilisateur n'a pas un mot de passe faible. Si l'attaque vient de plusieurs IPs : activer **Under Attack Mode** (**Fiche B**). |
| **`AUTH_RATE_LIMITED`** | **Push immédiat** *(ÉLEVÉ)* | Une IP a dépassé la limite d'appels sur `/login` (>10/15 min), `/register` (>3/h), `/forgot-password` (>5/15 min) ou `/reset-password` (>10/15 min). | **Moyen à élevé** (force brute de mot de passe ou bot qui crée des comptes). | **1.** Si 1 seule alerte isolée : surveiller (un proche a peut-être tapé son mauvais mot de passe 10 fois).<br>**2.** Si répétée ou IP inconnue : **bloquer l'IP dans Cloudflare WAF** (**Fiche B**).<br>**3.** Si rafale multi-IPs : activer **Under Attack Mode** (**Fiche B**). | Vérifier dans `/admin → Utilisateurs` si des comptes spam ont été créés avant le blocage et les supprimer/bannir. |
| **`SOCIAL_TOKEN_BRUTEFORCE`** | **Push immédiat** *(ÉLEVÉ)* | Une IP a testé en rafale des codes Foyer (`FAM-...`) ou liens Amis (`PUB-...`) (>15 essais / 15 min ou >60 consultations `/share/`). | **Moyen** (tentative de deviner un code Foyer/Amis ; impossible avec les nouveaux codes 96 bits). | **1.** Bloquer l'IP dans Cloudflare WAF (**Fiche B**).<br>**2.** Vérifier dans *Partage & Amis* que vos anciens codes courts à 8 caractères ont bien été régénérés en codes longs (**Fiche D**). | Si un intrus avait rejoint un foyer via un ancien code court, le détacher / bannir et régénérer `FAM-` + `PUB-`. |
| **`ADMIN_FORBIDDEN_PROBE`** | **Push immédiat** *(à partir de 2 sondes / 15 min)* | Un utilisateur connecté **non-admin** a appelé `/api/admin/*` au moins 2 fois (refusé en `403`). | **Élevé** (utilisateur curieux ou malveillant qui sonde l'interface d'administration). | **1.** Consulter `/admin → Logs` (filtre `security`) pour identifier l'utilisateur et son IP.<br>**2.** **Bannir le compte** si inconnu + **bloquer l'IP** (**Fiche B**). | Aucune donnée admin n'a pu sortir (middleware strict `isAdmin`). |
| **`CSRF_ORIGIN_BLOCKED`** | **Push immédiat** *(ÉLEVÉ)* | Une requête mutante (`POST`/`PUT`/`PATCH`/`DELETE`) est arrivée depuis une origine externe ou un autre sous-domaine (refusée en `403`). | **Moyen à élevé** (tentative de CSRF ou outil externe pointant vers votre API). | **1.** Vérifier l'IP et l'`Origin` dans `/admin → Logs` (filtre `security`).<br>**2.** Si récurrente ou origine suspecte : **bloquer l'IP dans Cloudflare WAF** (**Fiche B**). | Aucune modification n'a pu être appliquée (bloquée avant exécution). |
| **`QUOTA_BYPASS_ATTEMPT`** | **Digest mail quotidien** *(MOYEN)* | Un utilisateur a tenté de relancer `retry-ocr` sur un lot Photo IA déjà réussi (`done`) ou plus de 3 fois sur une erreur. Bloqué en `409`/`429`. | **Faible** (tentative d'abus du quota Gemini, bloquée). | Lire tranquillement le digest du matin. Si récurrent par le même compte : bannir le compte depuis `/admin`. | Contrôler l'usage API sur Google AI Studio si nécessaire. |
| **`PAYLOAD_FLOOD`** | **Digest mail quotidien** *(MOYEN)* | Une requête surdimensionnée (>1 Mo sur route standard ou >20 Mo sur upload) a été rejetée immédiatement en `413`. | **Faible** (tentative de saturation RAM ou bug client, bloquée). | Si isolé : rien à faire. Si dizaines d'occurrences de la même IP : bloquer l'IP (**Fiche B**). | Vérifier la santé du serveur (`docker stats --no-stream`). |
| **Scénario hors-Push : Comportement anormal / Compromission suspectée** | *Constaté par vous* | Connexion suspecte, livres modifiés à votre insu, facture/quota Gemini qui explose, ou doute grave sur la sécurité du serveur. | **Critique** | **Couper immédiatement la route Tunnel** (**Fiche A**) ou `docker stop biblio-collection-app` (**Fiche C**). | Suivre l'intégralité de la **Fiche C** (inspection) + **Fiche D** (révocation totale des sessions, rotation des secrets, restauration sauvegarde si besoin). |

---

## 4. Fiches Réflexes Pas-à-Pas (100 % Autonomes)

### Fiche A — Couper l'accès Internet en 15 secondes (depuis votre téléphone, sans SSH)

Cette action rend `mabibliocloud.fr` immédiatement inaccessible au monde entier, sans toucher à `effectif_MAR` ni à vos données.

1. Ouvrez **`https://one.dash.cloudflare.com`** dans le navigateur de votre téléphone ou PC et connectez-vous à votre compte Cloudflare.
2. Dans le menu de gauche, allez dans **Networks** → **Tunnels**.
3. Cliquez sur votre tunnel (celui du Dell OptiPlex), puis sur **Edit** (ou **Configure**).
4. Ouvrez l'onglet **Published application routes** (anciennement *Public Hostname*).
5. Repérez la ligne **`mabibliocloud.fr`** (`http://127.0.0.1:8082`) — **attention à ne pas toucher à `effectif_MAR` (`8081`)**.
6. Cliquez sur les **3 points (`...`)** à droite de `mabibliocloud.fr` → **Delete** (supprimer la route) et confirmez.
   * *Effet :* sous 5 secondes, `mabibliocloud.fr` renvoie une erreur Cloudflare côté public. Le serveur est isolé.

**Pour rétablir l'accès quand le danger est écarté :**
1. Au même endroit (*Published application routes*), cliquez sur **Add a published application route**.
2. Remplissez exactement :
   * **Subdomain :** *(laisser vide)*
   * **Domain :** `mabibliocloud.fr`
   * **Service Type :** **`HTTP`** *(jamais HTTPS !)*
   * **URL :** `127.0.0.1:8082`
3. Cliquez sur **Save**. Vérifiez que `https://mabibliocloud.fr/api/health` répond `{"ok":true,...}`.

---

### Fiche B — Bloquer une IP précise ou activer le bouclier anti-bot (sans couper le site)

À utiliser quand une ou quelques IPs vous bombardent, pour garder l'application en ligne pour vos proches.

#### Option B1 — Bloquer une adresse IP précise (WAF Cloudflare, gratuit)
1. Ouvrez **`https://dash.cloudflare.com`** et sélectionnez le domaine **`mabibliocloud.fr`**.
2. Menu gauche : **Security** → **WAF** → onglet **Custom rules**.
3. Cliquez sur **Create rule** (ou éditez votre règle existante `Block Bad IPs`).
4. Configurez :
   * **Rule name :** `Block attacker IPs`
   * **Field :** `IP Source Address`
   * **Operator :** `is in` (pour pouvoir en ajouter plusieurs facilement) ou `equals`
   * **Value :** collez l'IP reçue dans la notification Push (ex. `203.0.113.55`)
   * **Choose action :** **`Block`**
5. Cliquez sur **Deploy**. L'IP est bloquée au bord d'Internet (avant même d'atteindre votre box/serveur).

#### Option B2 — Bouclier global *Under Attack Mode* (si attaque depuis de nombreuses IPs)
1. Sur **`https://dash.cloudflare.com`** → domaine **`mabibliocloud.fr`**.
2. Sur la page **Overview**, colonne de droite (*Quick Actions*), activez le bouton **Under Attack Mode**.
   * *Effet :* Cloudflare impose un défi anti-bot de 5 secondes à tout visiteur avant d'atteindre le serveur. Vos proches humains peuvent toujours se connecter, les scripts automatisés sont stoppés net.
3. Pensez à le désactiver quelques heures/jours plus tard quand le calme est revenu.

---

### Fiche C — Couper et inspecter côté serveur (SSH)

Si vous avez accès à un terminal (`ssh serveur` depuis votre Mac) :

#### 1. Arrêt d'urgence immédiat du conteneur (sans toucher à `effectif_MAR` ni aux données)
```bash
ssh serveur "docker stop biblio-collection-app"
```
*(Pour relancer plus tard : `ssh serveur "docker start biblio-collection-app"`)*

#### 2. Lire les 30 derniers événements de sécurité enregistrés en base SQLite
```bash
ssh serveur "docker exec biblio-collection-app node -e \"const D=require('better-sqlite3');const db=new D('/data/biblio.sqlite',{readonly:true});console.table(db.prepare('SELECT id,created_at,severity,event_type,client_ip,user_id,route FROM security_events ORDER BY id DESC LIMIT 30').all());\""
```

#### 3. Vérifier les derniers comptes créés (repérer d'éventuels comptes spam)
```bash
ssh serveur "docker exec biblio-collection-app node -e \"const D=require('better-sqlite3');const db=new D('/data/biblio.sqlite',{readonly:true});console.table(db.prepare('SELECT id,username,email,is_admin,banned_at,created_at FROM users ORDER BY created_at DESC LIMIT 20').all());\""
```

#### 4. Lire les 100 dernières lignes de logs du conteneur
```bash
ssh serveur "docker logs --tail 100 biblio-collection-app"
```

---

### Fiche D — Nettoyage, Révocation & Restauration après un incident sérieux

#### 1. Bannir un compte malveillant (le plus rapide)
* Connectez-vous sur `https://mabibliocloud.fr/admin` → onglet **Utilisateurs** → bouton **Bannir** sur le compte suspect.
* *Effet immédiat :* ses sessions actives sont détruites à la seconde et il ne peut plus se reconnecter.

#### 2. Déconnecter instantanément TOUS les utilisateurs (révocation globale des sessions)
Utile si vous soupçonnez un vol de cookie de session (toutes les sessions reposent sur des jetons aléatoires SHA-256 stockés uniquement dans `sessions`) :
```bash
ssh serveur "docker exec biblio-collection-app node -e \"const D=require('better-sqlite3');const db=new D('/data/biblio.sqlite');const r=db.prepare('DELETE FROM sessions').run();console.log('Sessions supprimées:', r.changes);\""
```
*Effet immédiat :* tous les appareils connectés doivent se ré-authentifier avec leur mot de passe.

#### 3. Régénérer vos codes Foyer (`FAM-`) et Amis (`PUB-`)
* Dans l'application : **Partage & Amis** → cliquez sur **Régénérer** pour le code Foyer et/ou le lien de partage Amis (seul le propriétaire du foyer peut le faire).
* Les anciens codes (y compris les anciens codes courts à 8 caractères) deviennent immédiatement invalides et sont remplacés par des codes 96 bits (24 caractères hexadécimaux).

#### 4. Couper ou changer la clé Gemini (si abus Photo IA)
1. Rendez-vous sur **`https://aistudio.google.com/apikey`** et révoquez/supprimez la clé compromise.
2. Créez-en une nouvelle (ou laissez vide temporairement pour désactiver Photo IA sans couper le reste du site).
3. Mettez à jour `GEMINI_API_KEY=` dans `/srv/docker/inventaire-surcouche/.env` puis relancez :
   ```bash
   ssh serveur "cd /srv/docker/inventaire-surcouche && docker compose -f docker-compose.tunnel.yml up -d --force-recreate"
   ```

#### 5. Restaurer une sauvegarde SQLite propre (en cas de corruption ou suppression malveillante)
Les sauvegardes existent à deux endroits :
* **Sauvegardes pré-déploiement sur le serveur :** `/srv/docker/inventaire-surcouche/backups/`
* **Sauvegardes quotidiennes de 03h00 :** sur votre **Google Drive** (copiées par `/srv/backups/backup-serveur.sh`).

Procédure propre (indispensable en mode SQLite WAL) :
```bash
ssh serveur
cd /srv/docker/inventaire-surcouche

# 1. Arrêter impérativement le conteneur avant toute manipulation de fichier SQLite
docker stop biblio-collection-app

# 2. Sauvegarder l'état actuel au cas où (pour enquête)
cp data/biblio.sqlite backups/biblio.sqlite.incident-$(date +%Y%m%d-%H%M%S).bak
chmod 600 backups/*.bak

# 3. Supprimer les anciens fichiers WAL/SHM et copier la sauvegarde choisie
rm -f data/biblio.sqlite-wal data/biblio.sqlite-shm
cp backups/<NOM_DE_LA_SAUVEGARDE>.sqlite data/biblio.sqlite

# 4. Vérifier l'intégrité avant de redémarrer
docker run --rm -v "$(pwd)/data:/data" node:22-bookworm-slim node -e "console.log('Fichier présent:', require('fs').statSync('/data/biblio.sqlite').size, 'octets')"
docker start biblio-collection-app

# 5. Vérifier le healthcheck et l'intégrité SQLite
curl -s http://127.0.0.1:8082/api/health
docker exec biblio-collection-app node -e "const D=require('better-sqlite3');const db=new D('/data/biblio.sqlite',{readonly:true});console.log(db.pragma('integrity_check'));"
```

---

## 5. Questions Fréquentes & Hygiène Préventive

* **Une faille dans l'application peut-elle remonter dans mon réseau domestique ?**
  * Le conteneur tourne en utilisateur non-root (`node`), sans aucun privilège Linux (`cap_drop: [ALL]`, `no-new-privileges`), et la Vague 1 bloque désormais toute requête SSRF vers les IP locales (`127.0.0.1`, `192.168.x.x`, `10.x.x.x`, `172.16.x.x`, IPv6 privées, redirections internes et DNS rebinding).
  * En cas de doute grave, couper la route Tunnel (Fiche A) isole instantanément le conteneur d'Internet.
* **Pourquoi n'ai-je pas reçu de digest mail sécurité aujourd'hui ?**
  * C'est normal et bon signe : le digest quotidien par e-mail n'est envoyé **que s'il y a eu au moins 1 événement sécurité dans les dernières 24h**. Pas d'e-mail = journée calme !
* **Routine conseillée après passage en production (5 min, une seule fois) :**
  1. Vérifier dans **Mon Profil → Notifications** que les **Notifications Push** sont bien activées sur votre téléphone (c'est par ce canal que vous recevrez les alertes critiques immédiates).
  2. Régénérer une fois vos codes Foyer (`FAM-`) et Amis (`PUB-`) dans **Partage & Amis** pour passer des anciens codes courts (8 caractères) aux nouveaux codes 96 bits (24 caractères).
  3. Sauvegarder ce document dans votre cloud privé (iCloud / Dropbox) et vérifier que vous avez vos identifiants Cloudflare dans votre gestionnaire de mots de passe.

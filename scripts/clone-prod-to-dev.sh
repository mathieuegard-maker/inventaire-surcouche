#!/usr/bin/env bash
# Clone à chaud (lecture seule sur prod) la base SQLite + couvertures de production vers l'instance DEV,
# puis purge les sessions, abonnements Push et jobs actifs dans la copie DEV afin qu'elle ne puisse jamais
# envoyer de notifications ou réutiliser des sessions de production.
set -euo pipefail

PROD_DIR="${PROD_DIR:-/srv/docker/inventaire-surcouche}"
DEV_DIR="${DEV_DIR:-/srv/docker/inventaire-surcouche-dev}"

if [ "${PROD_DIR}" = "${DEV_DIR}" ]; then
  echo "ERREUR : PROD_DIR et DEV_DIR doivent être distincts." >&2
  exit 1
fi

if [ ! -f "${PROD_DIR}/data/biblio.sqlite" ]; then
  echo "ERREUR : base de production introuvable (${PROD_DIR}/data/biblio.sqlite)." >&2
  exit 1
fi

if [ ! -d "${DEV_DIR}" ]; then
  echo "ERREUR : dossier DEV introuvable (${DEV_DIR})." >&2
  exit 1
fi

read_env_var() {
  local env_file="$1"
  local key="$2"
  local fallback="$3"
  if [ -f "${env_file}" ]; then
    local val
    val="$(grep -E "^${key}=" "${env_file}" | tail -n 1 | cut -d= -f2- | tr -d "\"'[:space:]" || true)"
    if [ -n "${val}" ]; then
      echo "${val}"
      return
    fi
  fi
  echo "${fallback}"
}

PROD_CONTAINER="$(read_env_var "${PROD_DIR}/.env" "BIBLIO_CONTAINER_NAME" "biblio-collection-app")"
DEV_PORT="$(read_env_var "${DEV_DIR}/.env" "BIBLIO_TUNNEL_PORT" "8083")"

TMP_SNAPSHOT="${DEV_DIR}/data/.biblio.prod-clone.sqlite"
mkdir -p "${DEV_DIR}/data/covers"

echo "=== 1/4 Snapshot SQLite à chaud de la prod (lecture seule, sans arrêt de prod) ==="
if command -v sqlite3 >/dev/null 2>&1; then
  rm -f "${TMP_SNAPSHOT}"
  sqlite3 "${PROD_DIR}/data/biblio.sqlite" ".backup '${TMP_SNAPSHOT}'"
else
  docker exec "${PROD_CONTAINER}" node -e "
    const Database = require('better-sqlite3');
    const db = new Database('/data/biblio.sqlite', { readonly: true });
    db.backup('/data/.tmp-clone-to-dev.sqlite').then(() => { db.close(); process.exit(0); });
  "
  mv "${PROD_DIR}/data/.tmp-clone-to-dev.sqlite" "${TMP_SNAPSHOT}"
fi

echo "=== 2/4 Copie des couvertures WebP prod -> dev ==="
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete "${PROD_DIR}/data/covers/" "${DEV_DIR}/data/covers/"
else
  rm -rf "${DEV_DIR}/data/covers"
  cp -a "${PROD_DIR}/data/covers" "${DEV_DIR}/data/covers"
fi

echo "=== 3/4 Arrêt DEV, remplacement + sanitisation AVANT démarrage ==="
(
  cd "${DEV_DIR}"
  docker compose -f docker-compose.tunnel.yml stop biblio-app || true
)

rm -f "${DEV_DIR}/data/biblio.sqlite-wal" "${DEV_DIR}/data/biblio.sqlite-shm"
mv "${TMP_SNAPSHOT}" "${DEV_DIR}/data/biblio.sqlite"

if command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "${DEV_DIR}/data/biblio.sqlite" "
    DELETE FROM sessions;
    DELETE FROM password_reset_tokens;
    DELETE FROM user_push_subscriptions;
    DELETE FROM background_jobs;
    DELETE FROM cron_runs;
  "
  echo "Sanitisation DEV OK (sqlite3 hors-ligne, avant redémarrage)."
else
  (
    cd "${DEV_DIR}"
    docker compose -f docker-compose.tunnel.yml run --rm --no-deps --entrypoint node biblio-app -e "
      const Database = require('better-sqlite3');
      const db = new Database('/data/biblio.sqlite');
      db.exec(\`
        DELETE FROM sessions;
        DELETE FROM password_reset_tokens;
        DELETE FROM user_push_subscriptions;
        DELETE FROM background_jobs;
        DELETE FROM cron_runs;
      \`);
      db.close();
      console.log('Sanitisation DEV OK (hors-ligne, avant redémarrage).');
    "
  )
fi

(
  cd "${DEV_DIR}"
  docker compose -f docker-compose.tunnel.yml up -d
)

echo "=== 4/4 Vérification santé DEV (127.0.0.1:${DEV_PORT}) ==="
sleep 2
curl -fsS "http://127.0.0.1:${DEV_PORT}/api/health" && echo ""
echo "Clone prod -> dev terminé avec succès !"

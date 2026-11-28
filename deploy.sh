#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

# Charge les variables de déploiement depuis .env (sans échouer si absentes)
read_env_var() {
  local key="$1"
  local fallback="$2"
  if [ -f "./.env" ]; then
    local val
    val="$(grep -E "^${key}=" ./.env | tail -n 1 | cut -d '=' -f 2- | tr -d '\r' || true)"
    if [ -n "${val}" ]; then
      printf '%s' "${val}"
      return
    fi
  fi
  printf '%s' "${fallback}"
}

TUNNEL_PORT="$(read_env_var BIBLIO_TUNNEL_PORT 8082)"
APP_ENV_LABEL="$(read_env_var APP_ENV production)"
CONTAINER_NAME="$(read_env_var BIBLIO_CONTAINER_NAME biblio-collection-app)"
ACTIVE_BRANCH="$(git rev-parse --abbrev-ref HEAD)"

echo "=== Déploiement Biblio V2 [env=${APP_ENV_LABEL} | branche=${ACTIVE_BRANCH} | conteneur=${CONTAINER_NAME} | port=127.0.0.1:${TUNNEL_PORT}] ==="

if [ -f "./data/biblio.sqlite" ]; then
  BACKUP_DIR="./backups/pre-deploy-$(date +%Y%m%d-%H%M%S)"
  echo "=== Sauvegarde SQLite avant migration (${BACKUP_DIR}) ==="
  mkdir -p "./backups" "${BACKUP_DIR}"
  chmod 700 "./backups" "${BACKUP_DIR}"
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "./data/biblio.sqlite" ".backup '${BACKUP_DIR}/biblio.sqlite'"
  else
    cp -a ./data/biblio.sqlite* "${BACKUP_DIR}/"
  fi
  chmod 600 "${BACKUP_DIR}"/biblio.sqlite* 2>/dev/null || true
fi

echo "=== Mise à jour du code depuis GitHub (${ACTIVE_BRANCH}) ==="
git pull --ff-only

echo "=== Reconstruction et redémarrage du conteneur (Cloudflare Tunnel 127.0.0.1:${TUNNEL_PORT}) ==="
docker compose -f docker-compose.tunnel.yml up -d --build

echo "=== Vérification santé locale ==="
sleep 3
curl -fsS "http://127.0.0.1:${TUNNEL_PORT}/health" && echo ""

echo "=== Nettoyage des anciennes images Docker ==="
docker image prune -f

echo "Déploiement V2 (${APP_ENV_LABEL}) terminé !"

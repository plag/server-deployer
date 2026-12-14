#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
: "${DEPLOY_HOST:?Set DEPLOY_HOST to a host from your SSH configuration}"

if [[ ! "$DEPLOY_HOST" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]]; then
  echo "Invalid DEPLOY_HOST" >&2
  exit 2
fi

remote() {
  ssh -o BatchMode=yes -o ConnectTimeout=15 "$DEPLOY_HOST" "$@"
}

admin() {
  remote "sudo -n curl --silent --show-error --fail-with-body \
    --unix-socket /run/surf-deployer/admin.sock \
    -X $1 http://localhost/$2"
  echo
}

usage() {
  cat >&2 <<'HELP'
Usage:
  ./deploy.sh [--config-only | --code-only | --rollback]
  ./deploy.sh --backups PROJECT
  ./deploy.sh --restore PROJECT VERSION
HELP
  exit 2
}

mode=${1:---full}
files=(infrastructure/remote.sh)
version_pattern='^[0-9]{4}-[0-9]{2}-[0-9]{2}_[0-9]{2}-[0-9]{2}-[0-9]{2}(-[0-9]+)?$'

case "$mode" in
  --backups|--restore)
    [[ ${2:-} =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$ ]] || usage

    if [[ "$mode" = --backups ]]; then
      [[ $# = 2 ]] || usage
      admin GET "backups/$2"
    else
      [[ $# = 3 && "$3" =~ $version_pattern ]] || usage
      admin POST "restore/$2/$3"
    fi
    exit 0
    ;;
  --install|--config-only|--code-only|--full|--rollback)
    [[ $# -le 1 ]] || usage
    ;;
  *)
    usage
    ;;
esac

if [[ "$mode" = --install || "$mode" = --full || "$mode" = --config-only ]]; then
  node server/check.ts
  files+=(deploy-config.json vk-deploy-config.json)
fi

if [[ "$mode" = --install || "$mode" = --full || "$mode" = --code-only ]]; then
  npm run check
  files+=(server/*.ts server/package.json server/package-lock.json shared/api.ts)
fi

if [[ "$mode" = --install ]]; then
  files+=(
    infrastructure/surf-deployer.service
    infrastructure/nginx.py
    infrastructure/surf-deployer.conf
  )
fi

# The staged files are removed even if the remote installer fails.
stage=$(cat <<'REMOTE'
set -eu
umask 077
d=$(mktemp -d)
trap 'rm -rf -- "$d"' EXIT
tar -xzf - -C "$d"
cd "$d"
REMOTE
)

COPYFILE_DISABLE=1 tar -czf - "${files[@]}" |
  remote "$stage
    sudo -n bash infrastructure/remote.sh $mode"

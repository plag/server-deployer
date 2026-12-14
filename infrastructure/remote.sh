#!/usr/bin/env bash
# Executed from the private SSH staging directory.
set -Eeuo pipefail
umask 022

mode=$1
app=/opt/surf-deployer
cfg=/etc/surf-deployer
service=surf-deployer
socket=/run/surf-deployer/admin.sock
builds=/var/www/html/builds
saved=/var/www/builds-backup
release=$(date -u +%Y%m%d%H%M%S)-$$

exec 9>/run/lock/surf-deployer.lock
if ! flock -n 9; then
  echo "Update already in progress" >&2
  exit 1
fi

admin() {
  curl --fail-with-body --silent --show-error --max-time 10 \
    --unix-socket "$socket" -X POST "http://localhost/$1"
  echo
}

switch_link() {
  ln -s "$1" "$2.$release"
  mv -Tf "$2.$release" "$2"
}

health() {
  for attempt in $(seq 1 30); do
    if systemctl is-active --quiet "$service" && [[ -S "$socket" ]] &&
      curl --max-time 2 -fs --noproxy '*' http://localhost:3100/health | grep -q '"ok":true'; then
      return 0
    fi
    sleep 1
  done
  echo "Service did not pass health check" >&2
  return 1
}

install_node() {
  if [[ -x "$app/node/bin/node" ]] &&
    [[ $("$app/node/bin/node" -p 'process.versions.node.split(".")[0]') = 24 ]]; then
    return
  fi

  local arch
  case $(uname -m) in
    x86_64) arch=x64 ;;
    aarch64) arch=arm64 ;;
    *)
      echo "Unsupported CPU" >&2
      exit 1
      ;;
  esac
  local url=https://nodejs.org/dist/latest-v24.x
  curl -fsS "$url/SHASUMS256.txt" -o checksums
  local archive
  archive=$(awk -v suffix="-linux-$arch.tar.xz" 'index($2,suffix) {print $2}' checksums)
  [[ "$archive" =~ ^node-v24\.[0-9]+\.[0-9]+-linux-(x64|arm64)\.tar\.xz$ ]]
  curl -fsS "$url/$archive" -o "$archive"
  awk -v file="$archive" '$2==file' checksums | sha256sum --check -
  mkdir "$app/runtime-$release"
  tar -xJf "$archive" --strip-components=1 -C "$app/runtime-$release" --no-same-owner
  switch_link "$app/runtime-$release" "$app/node"
}

if [[ "$mode" = --install ]]; then
  systemctl is-active --quiet nginx
  [[ -d "$builds" && ! -L "$builds" ]]
  if ! systemctl is-active --quiet "$service" && ss -H -ltn 'sport = :3100' | grep -q .; then
    echo "Service port is in use" >&2
    exit 1
  fi
  if ! command -v setfacl >/dev/null || ! command -v xz >/dev/null || ! command -v curl >/dev/null; then
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      acl xz-utils curl ca-certificates
  fi
  if ! id "$service" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir /var/lib/surf-deployer --shell /usr/sbin/nologin "$service"
  fi
  install -d -m 0755 "$app/releases"
  install -d -m 0750 -g "$service" "$cfg" "$cfg/versions"
  install -d -m 0700 -o "$service" -g "$service" "$saved" /var/lib/surf-deployer
  [[ $(stat -c %d /var/lib/surf-deployer) = "$(stat -c %d "$builds")" ]]
  setfacl -m "u:$service:rwx" "$builds"
  install_node
fi
export PATH="$app/node/bin:$PATH"
if [[ ! -x "$app/node/bin/node" ]]; then
  echo "Run server.sh first" >&2
  exit 1
fi

old=$(readlink "$app/current" || true)
old_cfg=$(readlink "$cfg/current" || true)
next=$old
next_cfg=$old_cfg
case "$mode" in
  --rollback)
    next=$(readlink "$app/previous")
    [[ -d "$next" ]]
    ;;
  --config-only)
    [[ -d "$old" ]]
    ;;
  --install|--full|--code-only)
    next="$app/releases/$release"
    install -d "$next/server" "$next/shared"
    install -m 0644 server/*.ts server/package*.json "$next/server/"
    install -m 0644 shared/api.ts "$next/shared/"
    npm --prefix "$next/server" ci --omit=dev --ignore-scripts --no-audit --no-fund
    ;;
  *)
    exit 2
    ;;
esac
if [[ "$mode" = --install || "$mode" = --full || "$mode" = --config-only ]]; then
  next_cfg="$cfg/versions/$release"
  install -d -m 0750 -g "$service" "$next_cfg"
  install -m 0640 -g "$service" deploy-config.json vk-deploy-config.json "$next_cfg/"
fi
[[ -d "$next_cfg" ]]
(cd "$next" && runuser -u "$service" -- "$app/node/bin/node" server/check.ts "$next_cfg")
was_running=false
if systemctl is-active --quiet "$service"; then
  was_running=true
fi

recover() {
  trap - ERR
  set +e
  echo "Update failed. Restoring previous state." >&2
  if [[ -n "$old_cfg" ]]; then
    switch_link "$old_cfg" "$cfg/current"
  else
    unlink "$cfg/current"
  fi
  if [[ "$mode" = --config-only ]]; then
    admin reload
  else
    if [[ -n "$old" ]]; then
      switch_link "$old" "$app/current"
    else
      unlink "$app/current"
    fi
    if [[ "$mode" = --install && -f prior.service ]]; then
      install -m 0644 prior.service "/etc/systemd/system/$service.service"
      systemctl daemon-reload
    fi
    if "$was_running"; then
      systemctl restart "$service"
    else
      systemctl stop "$service"
    fi
  fi
  exit 1
}

if [[ "$mode" = --config-only ]]; then
  trap recover ERR
  switch_link "$next_cfg" "$cfg/current"
  admin reload
else
  if [[ "$mode" = --install && -f "/etc/systemd/system/$service.service" ]]; then
    cp "/etc/systemd/system/$service.service" prior.service
  fi
  if "$was_running"; then
    admin drain
  fi
  trap recover ERR
  if [[ "$mode" = --install ]]; then
    install -m 0644 infrastructure/surf-deployer.service "/etc/systemd/system/$service.service"
    systemctl daemon-reload
  fi
  switch_link "$next_cfg" "$cfg/current"
  switch_link "$next" "$app/current"
  systemctl restart "$service"
  health
  if [[ "$mode" = --install ]]; then
    python3 infrastructure/nginx.py
    systemctl enable "$service"
  fi
  if [[ -n "$old" ]]; then
    switch_link "$old" "$app/previous"
  fi
fi
trap - ERR
echo "Surf Deployer updated successfully"

#!/usr/bin/env bash
# One-line installer for chiaki-web on Ubuntu Server 24.04 (x86_64 VM or Raspberry Pi 3B+ arm64):
#   curl -fsSL https://raw.githubusercontent.com/brianbri6/chiaki-web/main/install.sh | sudo bash
# Re-running it updates an existing install (config.json and registration are kept).
set -euo pipefail

REPO="${CHIAKI_WEB_REPO:-https://github.com/brianbri6/chiaki-web.git}"
BRANCH="${CHIAKI_WEB_BRANCH:-main}"
SRC=/opt/chiaki-web-src

[ "$(id -u)" -eq 0 ] || { echo "Run with sudo:  curl -fsSL <url> | sudo bash"; exit 1; }
. /etc/os-release
if [ "${ID:-}" != "ubuntu" ]; then
  echo "Warning: tested on Ubuntu Server 24.04, this is ${PRETTY_NAME:-unknown}. Continuing."
fi

apt-get update -qq
apt-get install -y -qq git ca-certificates >/dev/null

if [ -d "$SRC/.git" ]; then
  echo "==> Updating $SRC"
  git -C "$SRC" fetch --depth 1 origin "$BRANCH"
  git -C "$SRC" reset --hard FETCH_HEAD
else
  echo "==> Cloning $REPO"
  git clone --depth 1 --branch "$BRANCH" "$REPO" "$SRC"
fi

# keep an existing config (password + PS5 registration) across updates
CFG=/opt/chiaki-web/server/config.json
[ -f "$CFG" ] && cp -p "$CFG" /tmp/chiaki-web-config.json

bash "$SRC/deploy/setup.sh"

if [ -f /tmp/chiaki-web-config.json ]; then
  cp -p /tmp/chiaki-web-config.json "$CFG"
  chown chiaki-web:chiaki-web "$CFG"
  rm -f /tmp/chiaki-web-config.json
  systemctl restart chiaki-web
  echo "==> Existing config kept (password, consoles); service restarted."
fi

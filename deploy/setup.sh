#!/usr/bin/env bash
# One-shot installer for Ubuntu Server 24.04 on either:
#   - an x86_64 VM (ESXi), or
#   - a Raspberry Pi 3B+ running Ubuntu Server 24.04 arm64
# Run from the unpacked chiaki-web folder:  sudo ./deploy/setup.sh
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run with sudo"; exit 1; }
SRC="$(cd "$(dirname "$0")/.." && pwd)"
DEST=/opt/chiaki-web
ARCH="$(uname -m)"
MEM_MB="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
echo "==> Installing on $ARCH with ${MEM_MB} MB RAM"

case "$ARCH" in
  x86_64|aarch64) ;;
  armv7l) echo "32-bit Raspberry Pi OS detected. Use Ubuntu Server 24.04 arm64 (64-bit) instead."; exit 1 ;;
  *) echo "Untested architecture $ARCH, continuing anyway" ;;
esac

# A Pi 3B+ has 1 GB RAM; compiling curl/OpenSSL-linked code needs swap headroom.
if [ "$MEM_MB" -lt 1500 ] && ! swapon --show | grep -q .; then
  echo "==> Adding 1 GB swapfile for the build"
  fallocate -l 1G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

echo "==> Packages"
apt-get update
# Use an existing Node.js >= 18 (e.g. NodeSource, which bundles npm and conflicts
# with Ubuntu's separate npm package); otherwise install Ubuntu's nodejs + npm.
NODE_PKGS="nodejs npm"
if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 \
   && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ]; then
  echo "==> Using installed Node.js $(node -v)"
  NODE_PKGS=""
fi
apt-get install -y build-essential cmake git pkg-config python3 python3-protobuf protobuf-compiler \
  libssl-dev libopus-dev libjson-c-dev libminiupnpc-dev libevent-dev zlib1g-dev \
  caddy $NODE_PKGS

echo "==> Service user and files"
id chiaki-web >/dev/null 2>&1 || useradd --system --home "$DEST" --shell /usr/sbin/nologin chiaki-web
mkdir -p "$DEST"
cp -r "$SRC/streamer" "$SRC/server" "$SRC/web" "$DEST/"
# record which version is installed (shown in Settings -> Config)
COMMIT="$(git -C "$SRC" rev-parse --short HEAD 2>/dev/null || echo unknown)"
CDATE="$(git -C "$SRC" log -1 --format=%cd --date=format:'%Y-%m-%d %H:%M' 2>/dev/null || date '+%Y-%m-%d %H:%M')"
printf '{"commit":"%s","date":"%s"}\n' "$COMMIT" "$CDATE" > "$DEST/web/version.json"
chown -R chiaki-web:chiaki-web "$DEST"

echo "==> Building chiaki-ng core + chiaki-webd (Pi 3B+: ~30 min)"
sudo -u chiaki-web bash "$DEST/streamer/build.sh"

echo "==> Node dependencies"
cd "$DEST/server" && sudo -u chiaki-web npm install --omit=dev --no-audit --no-fund

echo "==> systemd"
cp "$SRC/deploy/chiaki-web.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable chiaki-web

echo "==> Ports"
# Stop our own services first so they don't count as "port in use" on a re-run
systemctl stop caddy chiaki-web 2>/dev/null || true
# A port is busy if anything LISTENs on it, on any address (IPv4 or IPv6).
# Reads /proc directly so it works even without iproute2/ss installed.
port_busy() {
  local hex f files=(); hex="$(printf ':%04X' "$1")"
  for f in /proc/net/tcp /proc/net/tcp6; do [ -r "$f" ] && files+=("$f"); done
  awk -v h="$hex" 'FNR>1 && $4=="0A" && toupper(substr($2, length($2)-4))==h {f=1} END {exit !f}' "${files[@]}"
}
pick_port() { for p in "$@"; do if ! port_busy "$p"; then echo "$p"; return 0; fi; done; return 1; }

HTTPS_PORT="$(pick_port ${CHIAKI_WEB_HTTPS_PORT:-} 443 8443 9443 10443 11443 12443)" \
  || { echo "No free HTTPS port (tried 443, 8443-12443). Set CHIAKI_WEB_HTTPS_PORT=<port> and re-run."; exit 1; }
if port_busy 80; then
  # Something else owns port 80. Caddy only used it to redirect http:// to
  # https://, which isn't needed: give it an unused port and turn redirects off.
  HTTP_PORT="$(pick_port 8880 8881 18880 28880)"
  REDIRECTS="auto_https disable_redirects"
  echo "    port 80 is in use by another program: HTTP redirect disabled"
else
  HTTP_PORT=80
  REDIRECTS=""
fi
BACKEND_PORT="$(pick_port ${CHIAKI_WEB_BACKEND_PORT:-} 8080 18080 28080 38080)" \
  || { echo "No free local port for the chiaki-web backend"; exit 1; }
echo "    HTTPS on $HTTPS_PORT, backend on 127.0.0.1:$BACKEND_PORT"

# The backend's port lives in its config.json (kept across updates)
CFG="$DEST/server/config.json"
sudo -u chiaki-web node -e '
  const fs = require("fs"), f = process.argv[1];
  const c = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
  c.listen_host = "127.0.0.1"; c.listen_port = +process.argv[2];
  fs.writeFileSync(f, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });' "$CFG" "$BACKEND_PORT"

echo "==> Caddy (HTTPS)"
LAN_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}')"
[ -n "$LAN_IP" ] || LAN_IP="$(hostname -I | awk '{print $1}')"
WG_IP="$(ip -4 -o addr show dev wg0 2>/dev/null | awk '{print $4}' | cut -d/ -f1 || true)"
ADDRS="$LAN_IP:$HTTPS_PORT"; [ -n "$WG_IP" ] && ADDRS="$ADDRS, $WG_IP:$HTTPS_PORT"
# Back up a Caddyfile that isn't ours, once
if [ -f /etc/caddy/Caddyfile ] && [ ! -f /etc/caddy/Caddyfile.chiaki-web-installed ]; then
  cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak
fi
sed -e "s/__ADDRESSES__/$ADDRS/" -e "s/__HTTP_PORT__/$HTTP_PORT/" -e "s/__HTTPS_PORT__/$HTTPS_PORT/" \
    -e "s/__REDIRECTS__/$REDIRECTS/" -e "s/__BACKEND_PORT__/$BACKEND_PORT/" \
    "$SRC/deploy/Caddyfile" > /etc/caddy/Caddyfile
touch /etc/caddy/Caddyfile.chiaki-web-installed
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
systemctl enable caddy >/dev/null 2>&1 || true
if ! systemctl restart caddy; then
  echo "Caddy failed to start. Last log lines:"
  journalctl -u caddy --no-pager -n 15
  exit 1
fi
systemctl restart chiaki-web

URL="https://$LAN_IP"; [ "$HTTPS_PORT" != 443 ] && URL="$URL:$HTTPS_PORT"
cat <<MSG

Done. chiaki-web is running.

  Open  $URL  in a browser (trust Caddy's CA first, see README).
MSG
[ -n "$WG_IP" ] && echo "  Over WireGuard:  https://$WG_IP$([ "$HTTPS_PORT" != 443 ] && echo ":$HTTPS_PORT")"
cat <<MSG
  The first visit asks you to create the password, so do that now.
  Then pair your PS5 with its PIN, or import your chiaki-ng settings file.

  Logs:  journalctl -u chiaki-web -f
MSG

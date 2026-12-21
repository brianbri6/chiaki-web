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
apt-get install -y build-essential cmake git pkg-config python3 python3-protobuf protobuf-compiler \
  libssl-dev libopus-dev libjson-c-dev libminiupnpc-dev libevent-dev zlib1g-dev \
  nodejs npm caddy

echo "==> Service user and files"
id chiaki-web >/dev/null 2>&1 || useradd --system --home "$DEST" --shell /usr/sbin/nologin chiaki-web
mkdir -p "$DEST"
cp -r "$SRC/streamer" "$SRC/server" "$SRC/web" "$DEST/"
chown -R chiaki-web:chiaki-web "$DEST"

echo "==> Building chiaki-ng core + chiaki-webd (Pi 3B+: ~30 min)"
sudo -u chiaki-web bash "$DEST/streamer/build.sh"

echo "==> Node dependencies"
cd "$DEST/server" && sudo -u chiaki-web npm install --omit=dev --no-audit --no-fund

echo "==> systemd"
cp "$SRC/deploy/chiaki-web.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable chiaki-web

if [ ! -f /etc/caddy/Caddyfile.chiaki-web-installed ]; then
  echo "==> Caddy (HTTPS)"
  [ -f /etc/caddy/Caddyfile ] && cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak
  LAN_IP="$(ip -4 route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}')"
  WG_IP="$(ip -4 -o addr show dev wg0 2>/dev/null | awk '{print $4}' | cut -d/ -f1 || true)"
  ADDRS="$LAN_IP"; [ -n "$WG_IP" ] && ADDRS="$ADDRS, $WG_IP"
  sed "s/__ADDRESSES__/$ADDRS/" "$SRC/deploy/Caddyfile" > /etc/caddy/Caddyfile
  touch /etc/caddy/Caddyfile.chiaki-web-installed
  systemctl restart caddy
fi

cat <<EOF

Done. Next steps:
  1. Set the web password:
       sudo -u chiaki-web node $DEST/server/server.js set-password
  2. Register with the PS5 (Settings > System > Remote Play > Pair Device shows the PIN):
       sudo -u chiaki-web node $DEST/server/server.js register --host <PS5 IP> --account-id <base64> --pin <8 digits>
  3. Start it:
       sudo systemctl start chiaki-web
  4. Trust Caddy's local CA on each client (see README), then open https://$ADDRS
EOF

#!/usr/bin/env bash
# Builds chiaki-ng's core library and links chiaki-webd against it.
# Works on Ubuntu 24.04 x86_64 (ESXi VM) and arm64 (Raspberry Pi 3B+).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="${CHIAKI_SRC:-$HERE/chiaki-ng}"
BUILD="$SRC/build-webd"
# Pinned commit that chiaki-webd was written against. Override with CHIAKI_REF=main to track upstream.
CHIAKI_REF="${CHIAKI_REF:-75b46121e5dc667fad7de253c823a439a94b1316}"

JOBS="$(nproc)"
# A Pi 3B+ has 1 GB RAM: more than 2 parallel compiles can OOM.
MEM_MB="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
if [ "$MEM_MB" -lt 1500 ] && [ "$JOBS" -gt 2 ]; then JOBS=2; fi

if [ ! -d "$SRC/.git" ]; then
  git clone https://github.com/streetpea/chiaki-ng.git "$SRC"
fi
git -C "$SRC" fetch --depth 1 origin "$CHIAKI_REF" 2>/dev/null || git -C "$SRC" fetch origin
git -C "$SRC" checkout -q "$CHIAKI_REF" 2>/dev/null || git -C "$SRC" checkout -q FETCH_HEAD
git -C "$SRC" submodule update --init --depth 1 third-party/nanopb third-party/jerasure third-party/gf-complete third-party/curl

cmake -S "$SRC" -B "$BUILD" -DCMAKE_BUILD_TYPE=Release \
  -DCHIAKI_ENABLE_GUI=OFF -DCHIAKI_ENABLE_CLI=OFF -DCHIAKI_ENABLE_TESTS=OFF \
  -DCHIAKI_ENABLE_SETSU=OFF -DCHIAKI_ENABLE_STEAMDECK_NATIVE=OFF \
  -DCHIAKI_ENABLE_FFMPEG_DECODER=OFF -DCHIAKI_ENABLE_PI_DECODER=OFF \
  -DCHIAKI_ENABLE_SPEEX=OFF -DCHIAKI_ENABLE_STEAM_SHORTCUT=OFF
cmake --build "$BUILD" --target chiaki-lib -j "$JOBS"

# chiaki's generated config.h lives in the build dir
gcc -O2 -Wall -o "$HERE/chiaki-webd" "$HERE/chiaki-webd.c" \
  -I"$SRC/lib/include" -I"$BUILD/lib/include" \
  "$BUILD/lib/libchiaki.a" \
  "$BUILD/third-party/nanopb/libprotobuf-nanopb.a" \
  "$BUILD/third-party/libjerasure.a" "$BUILD/third-party/libgf_complete.a" \
  "$BUILD/third-party/curl/lib/libcurl.a" \
  $(pkg-config --libs json-c miniupnpc libevent opus openssl) \
  -lz -lpthread -lm

echo "Built $HERE/chiaki-webd"

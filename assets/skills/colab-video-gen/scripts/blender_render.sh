#!/usr/bin/env bash
# Runs ON the Colab VM. Installs a pinned Blender, renders with GPU Cycles, encodes MP4.
# Start with colab_job.sh spawn.
#
# Env: BLEND (required, .blend path on the VM)  FRAMES ("1" for a trial frame, or "1-240")
#      BLENDER_VERSION (default 4.5.3)  SCRIPTS (extra -P scripts, space-separated, optional)
#      FPS (default 24)  OUT (default /content/render)
set -euo pipefail
: "${BLEND:?set BLEND}"
FRAMES=${FRAMES:-1} V=${BLENDER_VERSION:-4.5.3} FPS=${FPS:-24} OUT=${OUT:-/content/render}
HERE=$(cd "$(dirname "$0")" && pwd)
ts() { date -u +%H:%M:%S; }

if [ ! -x /opt/blender/blender ]; then
  echo "[$(ts)] INSTALL Blender $V"
  apt-get -qq update && apt-get -qq install -y libxi6 libxkbcommon0 libsm6 libgl1 libxrender1 ffmpeg >/dev/null
  curl -fsSL "https://download.blender.org/release/Blender${V%.*}/blender-$V-linux-x64.tar.xz" | tar -xJ -C /opt
  ln -sfn "/opt/blender-$V-linux-x64" /opt/blender
fi

extra=()
for s in ${SCRIPTS:-}; do extra+=(-P "$s"); done
mkdir -p "$OUT"
if [ "${FRAMES#*-}" = "$FRAMES" ]; then range=(-f "$FRAMES"); else range=(-s "${FRAMES%-*}" -e "${FRAMES#*-}" -a); fi

echo "[$(ts)] RENDER frames $FRAMES"
/opt/blender/blender -b "$BLEND" -P "$HERE/blender_gpu.py" "${extra[@]}" \
  -o "$OUT/f_####" -F PNG "${range[@]}"

if [ "${#range[@]}" -eq 5 ]; then
  echo "[$(ts)] ENCODE mp4"
  ffmpeg -y -loglevel error -framerate "$FPS" -start_number "${FRAMES%-*}" \
    -i "$OUT/f_%04d.png" -c:v libx264 -pix_fmt yuv420p -crf 18 "$OUT/render.mp4"
fi
ls -la "$OUT" | tail -5
echo "[$(ts)] DONE"

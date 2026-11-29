#!/usr/bin/env bash
# Runs ON the Colab VM. Installs ComfyUI, fetches models with pinned file names,
# then serves the API on 127.0.0.1:8188. Start with colab_job.sh spawn; it keeps running.
#
# Env: COMFY_REF (git tag/commit, default master)  MODELS (default /content/models.txt,
#      aria2 input file)  NODES (space-separated custom-node git URLs, optional)
set -euo pipefail
COMFY=/content/ComfyUI MODELS=${MODELS:-/content/models.txt}
ts() { date -u +%H:%M:%S; }

echo "[$(ts)] INSTALL ComfyUI ${COMFY_REF:-master}"
if [ ! -d "$COMFY" ]; then
  git clone -q https://github.com/comfyanonymous/ComfyUI "$COMFY"
  git -C "$COMFY" checkout -q "${COMFY_REF:-master}"
fi
command -v aria2c >/dev/null || { apt-get -qq update && apt-get -qq install -y aria2 ffmpeg >/dev/null; }
pip install -q -r "$COMFY/requirements.txt"
for url in ${NODES:-}; do
  dir="$COMFY/custom_nodes/$(basename "$url" .git)"
  [ -d "$dir" ] || git clone -q "$url" "$dir"
  [ -f "$dir/requirements.txt" ] && pip install -q -r "$dir/requirements.txt"
done
git -C "$COMFY" rev-parse HEAD > /content/comfy.commit

if [ -f "$MODELS" ]; then
  echo "[$(ts)] DOWNLOAD models from $MODELS"
  [[ "$MODELS" = /* ]] || MODELS="$PWD/$MODELS"
  mkdir -p "$COMFY/models"
  # Per-entry dir= replaces --dir and resolves from the working directory.
  (cd "$COMFY/models" && aria2c -q -x16 -s16 -j4 --continue=true --auto-file-renaming=false --dir=. -i "$MODELS")
  find "$COMFY/models" -type f -size +1M -printf '%s\t%P\n' | sort -k2
fi

echo "[$(ts)] SERVE 127.0.0.1:8188"
mkdir -p /content/out
cd "$COMFY"
exec python main.py --listen 127.0.0.1 --port 8188 --output-directory /content/out

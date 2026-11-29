# ComfyUI on Colab

Scripts: `$V/scripts/comfy_setup.sh` (install + models + serve) and `$V/scripts/comfy_api.py` (queue a workflow, wait, list outputs). Both run on the VM.

## 1. Inputs to prepare locally

1. **Workflow in API format.** In the ComfyUI UI, "Export (API)" produces `{ "<node_id>": {"class_type": ..., "inputs": {...}} }`. A UI save has a top-level `"nodes"` list; `comfy_api.py` rejects it. Without a UI handy, take an API workflow from the model's repo or example, or build one from `/object_info` on the running server.
2. **`models.txt`**, an aria2 input file. Each URL is followed by indented options that pin the folder and file name the workflow loaders expect:

```
https://huggingface.co/<org>/<repo>/resolve/<commit>/<path>/model.safetensors
  dir=diffusion_models
  out=model.safetensors
https://huggingface.co/<org>/<repo>/resolve/<commit>/<path>/vae.safetensors
  dir=vae
  out=vae.safetensors
```

`comfy_setup.sh` runs aria2 from `ComfyUI/models/`. Use the subdirectory that the workflow loader expects. For example, `dir=vae` saves the file in `ComfyUI/models/vae/`. Use a commit sha instead of `main` in the URL so the run is reproducible. Gated models need a token: add `  header=Authorization: Bearer <token>` only from an env var the user provides, never written into a file you keep.

3. Input images or videos the workflow loads (they go to `/content/ComfyUI/input/`).

## 2. Run

```bash
tar czf /tmp/$TASK-in.tgz -C <dir> workflow.json models.txt input/
colab --config $CFG upload -s $TASK /tmp/$TASK-in.tgz /content/in.tgz </dev/null
colab --config $CFG upload -s "$TASK" "$V/scripts/comfy_setup.sh" /content/comfy_setup.sh </dev/null
colab --config $CFG upload -s "$TASK" "$V/scripts/comfy_api.py" /content/comfy_api.py </dev/null
colab --config "$CFG" ssh -s "$TASK" -- 'tar xzf /content/in.tgz -C /content' </dev/null

"$JOB" spawn "$CFG" "$TASK" /content/comfy_setup.sh /content/comfy.log \
  COMFY_REF=<tag-or-commit> "NODES=https://github.com/<org>/<custom-node>.git"
"$JOB" tail "$CFG" "$TASK" /content/comfy.log 20   # wait for "To see the GUI go to" / "Starting server"
# Copy the inputs after setup creates the ComfyUI checkout.
colab --config "$CFG" ssh -s "$TASK" -- 'mkdir -p /content/ComfyUI/input && cp -R /content/input/. /content/ComfyUI/input/' </dev/null

# Trial: shorten the run through OVERRIDES (node ids come from workflow.json)
"$JOB" spawn "$CFG" "$TASK" /content/comfy_api.py /content/trial.log \
  WORKFLOW=/content/workflow.json RESULT=/content/out/trial.json \
  'OVERRIDES={"<sampler_id>": {"steps": 8, "seed": 1}, "<latent_id>": {"length": 49}}'
"$JOB" tail "$CFG" "$TASK" /content/trial.log 10   # last line is the result JSON; JOB_EXITED when done
colab --config $CFG download -s $TASK /content/out/<trial file> ./trial.mp4 </dev/null
```

Look at the trial (extract a frame with `ffmpeg -ss 1 -i trial.mp4 -frames:v 1 f.png` and Read it). Then spawn the full run with the real settings, one `comfy_api.py` spawn per shot (they queue on the same server). Download everything listed in each `result.json`.

Do not clear the clone between shots: the server keeps models loaded, so later shots skip the load time.

## 3. Debugging

- `PROMPT_REJECTED` prints ComfyUI's `node_errors`: usually a missing model file name (check the `find` listing in `comfy.log` against the loader inputs) or a missing custom node (add it to `NODES`).
- Out of memory on L4: lower resolution or frame count, enable the model's tiled VAE decode, or batch 1. If it still fails, propose A100 to the user rather than switching on your own.
- Server dies (`JOB_EXITED` on `comfy.log`): read the log tail; restart with the same spawn, which skips the finished install and downloads.

## 4. Model notes (Nov 2026)

- **MiniMax H3** (`huggingface.co/Comfy-Org/MiniMax-H3`): 5 files, about 42 GB; image-to-video and first/last-frame modes, with audio. On L4: install plus a 15 s clip ≈ 2.2 units; aria2 pulls the weights in about 2 minutes. License: label public releases as AI-generated.
- **Wan 2.2** (`github.com/Wan-Video/Wan2.2`): mature ComfyUI support; frame-by-frame character replacement (Wan2.2-Animate + SAM2) was slow and blurry at the seams in testing, so prefer keyframe bridging: 3 keyframes from the source, restyle them with an image model, then first/last-frame generation in between.
- One-click packs for discovery: WanGP (`github.com/deepbeepmeep/Wan2GP`), camenduru notebooks, `github.com/amrzv/awesome-colab-notebooks`. Read the notebook before running it and turn it into a `.sh` you control; estimate GPU and time from it first.

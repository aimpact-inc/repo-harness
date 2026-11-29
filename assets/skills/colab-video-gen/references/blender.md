# Blender headless on Colab

Scripts (run on the VM): `$V/scripts/blender_render.sh` installs a pinned Blender, renders with GPU Cycles, and encodes MP4. `$V/scripts/blender_gpu.py` switches every scene to GPU (OPTIX, else CUDA) and exits non-zero if no GPU is found, so a run never falls back to CPU silently.

## 1. Build the scene locally

- Build scenes from Python (`bpy`) scripts, not hand edits, so any shot can be regenerated. To build a scene on the VM, upload the script and run it as an extra `-P` script before rendering (`SCRIPTS=/content/build_scene.py`).
- Preview locally at low resolution or with Eevee if Blender is installed; render final frames on Colab.
- Camera language matters more than polish: a flat orbit looks dull. Ultra-wide (~16 mm), banking, low street-level passes and dives read as FPV.
- Pack textures into the `.blend` (`bpy.ops.file.pack_all()`) or upload the texture folder with it; relative paths must still resolve on the VM.

## 2. Render

```bash
tar czf /tmp/$TASK-scene.tgz -C <dir> scene.blend textures/
for f in "/tmp/$TASK-scene.tgz" "$V/scripts/blender_render.sh" "$V/scripts/blender_gpu.py"; do
  colab --config $CFG upload -s $TASK "$f" "/content/$(basename "$f")" </dev/null
done
colab --config $CFG ssh -s $TASK -- tar xzf /content/$TASK-scene.tgz -C /content </dev/null

# Trial: one frame per shot
"$JOB" spawn "$CFG" "$TASK" /content/blender_render.sh /content/trial.log BLEND=/content/scene.blend FRAMES=1
"$JOB" tail "$CFG" "$TASK" /content/trial.log 15      # expect "BLENDER_GPU OPTIX [...]"
colab --config $CFG download -s $TASK /content/render/f_0001.png ./trial.png </dev/null   # Read it

# Full shot
"$JOB" spawn "$CFG" "$TASK" /content/blender_render.sh /content/render.log BLEND=/content/scene.blend FRAMES=1-240 FPS=24
colab --config $CFG download -s $TASK /content/render/render.mp4 $OUT/shot1.mp4 </dev/null
```

Raw Blender, if you need it directly: `-b` background, `-P script.py` run Python, `-o /path/f_####` output pattern, `-F PNG` format, `-f N` one frame, `-s A -e B -a` a range, `-E CYCLES` engine; arguments after `--` reach scripts via `sys.argv`. Blender applies arguments in order, so `-P` scripts must come before `-f` / `-a`.

## 3. Notes

- Set resolution, samples and denoising in the scene script; for 720p drafts, 64–128 samples with OpenImageDenoise is usually enough.
- T4 renders the same shot much slower than L4 and ends up costing more; use L4.
- Real-world cities: OpenStreetMap footprints and heights plus aerial imagery and terrain work, but height data is sparse in many cities (about 6% of buildings tagged in one Chinese city test). Japan's PLATEAU has much richer models.
- A Blender render can be restyled afterwards with a video-to-video model (Flow Omni, or a ComfyUI workflow) to add realism; keep the clean render as the source of truth for camera and layout.

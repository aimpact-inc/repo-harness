"""Enable GPU Cycles rendering in headless Blender.

Use as the first -P script, before -f/-a (Blender applies arguments in order):
  blender -b scene.blend -P blender_gpu.py -o /content/render/f_#### -F PNG -f 1
Fails loudly instead of silently rendering on CPU, which would burn GPU hours.
"""
import sys

import bpy

prefs = bpy.context.preferences.addons["cycles"].preferences
for backend in ("OPTIX", "CUDA"):
    prefs.compute_device_type = backend
    prefs.refresh_devices()
    gpus = [d for d in prefs.devices if d.type == backend]
    if gpus:
        break
else:
    sys.exit("BLENDER_NO_GPU: neither OPTIX nor CUDA devices found")

for device in prefs.devices:
    device.use = device.type == backend
for scene in bpy.data.scenes:
    scene.render.engine = "CYCLES"
    scene.cycles.device = "GPU"
print("BLENDER_GPU", backend, [d.name for d in gpus], flush=True)

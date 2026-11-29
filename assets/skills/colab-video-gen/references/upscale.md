# Upscale and frame interpolation on Colab

For clips not made in Flow (editor exports, open-model output, old footage) or when Flow cannot reach the target (4K, 60 fps, custom face restoration).

Pipeline on an L4 VM, written as one `/content/upscale.sh` and started with `$JOB spawn`:

1. `ffmpeg -i in.mp4 -qscale:v 1 frames/%06d.png` and `ffmpeg -i in.mp4 -vn -c copy audio.m4a` (if it has audio).
2. Real-ESRGAN (`github.com/xinntao/Real-ESRGAN`), model `realesr-general-x4v3`, denoise strength 0.5, `--face_enhance` (GFPGAN) only for shots with faces.
3. Optional interpolation to 60 fps (RIFE, or `ffmpeg -vf minterpolate` for a cheap draft).
4. `ffmpeg -framerate <fps> -i out/%06d.png -i audio.m4a -c:v libx264 -crf 16 -pix_fmt yuv420p -c:a copy out.mp4`.

Notes from testing:

- Start from 720p when possible; 360p sources with faces come out poorly. A 30 s clip cost about 0.5 units from 360p and about 0.12 from 720p.
- 720p ×4 on L4 runs out of memory with 4 frames per batch; use 1.
- Trial on a 2-second cut (`ffmpeg -t 2`) before the whole clip.

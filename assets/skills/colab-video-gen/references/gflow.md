# Google Flow through gflow-cli

gflow-cli (`github.com/ffroliva/gflow-cli`, MIT, unofficial) drives the user's own Google Flow account from the shell: Veo 3.1 and Omni video, Nano Banana / Imagen images. It runs locally, not on Colab, and spends Flow credits.

## 1. Requirements and sign-in

The local machine needs `uv`, Chrome and an account with Google Flow access. Install `gflow-cli` and its Chromium runtime, then ask the user to sign in.

```bash
uv tool install gflow-cli
uv tool run --from gflow-cli playwright install chromium   # ~150 MB
gflow auth login --browser chrome    # HUMAN step: opens Chrome to sign in
gflow auth status                    # agent check before every run
gflow doctor                         # exit 33 = something to fix
```

If `gflow` is missing or `auth status` fails, stop and ask the user to do the step above; never try to sign in for them. Verify flags with `gflow --help --json`, `gflow models list` and `gflow capabilities` before relying on this page; the tool changes fast.

## 2. Spend control

- Run `gflow credits user` before and after; report both.
- Images cost no credits but count against a daily quota; video costs credits.
- Agree a credit cap with the user for the request and pass it (`--max-credits N` or `GFLOW_CLI_MAX_CREDITS`). A capped video reads Flow's quote in the UI, so it runs headed (a Chrome window opens; no clicks are needed).
- Errors carry `charged: yes | no | maybe` and `next_action` (`retry`, `reauth`, `reconcile`). On `maybe`, run `gflow data sync` and check before retrying, so a clip is not paid twice. Set `GFLOW_CLI_EXIT_CODES=2` for stable exit codes: 0 ok, 1 error, 2 usage, 3 auth, 23 selector drift.

## 3. Commands

```bash
export GFLOW_CLI_OUTPUT_DIR=<project>/renders/flow
gflow image t2i "<prompt>" --out-file key1.png -o json
gflow video t2v "<prompt>" --aspect 16:9 --model omni-1.2 --duration 4 --resolution 360p -o json   # trial
gflow video i2v "<motion prompt>" --initial-frame key1.png --aspect 9:16 -o json
gflow video i2v "<prompt>" --initial-frame a.png --end-frame b.png -o json      # headed
gflow video upscale --scale 1080p ...                                            # headless for qualifying Omni clips
gflow data list
```

Models: video `omni-1.2` (15 s, up to 7 refs), `veo-lite` (8 s, default for i2v); images `nano2`, `nano-pro`, `imagen4`. Flow retires `omni-flash`, `veo-quality` and `veo-fast` on 2026-12-05; do not use them after that.

Headless (no window): `image t2i`, `image i2i`, `video t2v` at the trial settings above, `video i2v` with a local start frame, and the 1080p upscale. Most other commands (r2v, extend, edit, end-frame i2v, batches, characters, scenes, 4K upscale, capped video) are headed. The README measured the headless path only on Windows; on macOS expect some commands to open a window, which is fine for an unattended run as long as nothing needs a click.

## 4. When to use Flow vs Colab

- Flow clip that needs to be sharper or bigger: Flow's own upscale (short clips are free), not Real-ESRGAN.
- Flow cannot do 4K/60 fps with custom face restoration, open models, or long custom workflows: use Colab routes.
- Omni video-to-video works well as a restyle pass over a Blender render.

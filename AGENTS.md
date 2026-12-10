<!-- Do not edit or remove this section -->
<!-- This document exists for non-obvious, error-prone shortcomings in the codebase, the model, or the tooling that an agent cannot figure out by reading the code alone. No architecture overviews, file trees, build commands, or standard behavior. When you encounter something that belongs here, first consider whether a code change could eliminate it and suggest that to the user. Only document it here if it can't be reasonably fixed. -->

---

## Non-obvious constraints

- **No hot-reload**: handler.py, start.sh, and network_volume.py are `ADD`ed into the Docker image at build time (to `/`). Any change requires a full `docker build` before testing with docker-compose.
- **Platform mismatch**: Always build with `--platform linux/amd64` for Runpod deployment. Omitting this on ARM hosts (Apple Silicon) produces images that silently fail on Runpod.
- **No linter or formatter configured**: Follow PEP 8 by convention; there are no pre-commit hooks or CI lint checks.
- **ComfyUI-Manager forced offline**: `start.sh` calls `comfy-manager-set-mode offline` on every boot. Custom nodes cannot be installed at runtime through the Manager UI — they must be baked into the Docker image.
- **Network volume mount point**: Models on a network volume must match the directory structure in `src/extra_model_paths.yaml`. The volume is expected at `/runpod-volume` with a `models/` subtree (the yaml's `base_path` is `/runpod-volume`, and each key appends `models/<dir>/`). Interactive pods mount the same volume at `/workspace`; serverless workers mount it at `/runpod-volume`.
- **Volume dir names do NOT alias**: `unet`/`clip` do *not* pick up files from `diffusion_models/`/`text_encoders/`. A volume holding only the modern names leaves `UNETLoader`/`CLIPLoader` blind, so `health_check` reports them under `missing` and the workflow fails pre-flight. Put the same file in both `unet/` and `clip/` (a copy, not a symlink: a symlink's target path may not exist inside the worker). This was verified against a live endpoint on 2026-12-10.
- **`MODEL_TYPE` must be `minimax-h3-sulphur3`, never `base`, for the H3 image**: `health_check` reports `model_type` straight from `os.environ["MODEL_TYPE"]`, and the pre-flight requires it to match `sulphur3|minimax-h3`. When the weights live on a volume, build with `--set '*.args.SKIP_MODEL_DOWNLOAD=true'` instead of switching `MODEL_TYPE`.
- **Image updates need a worker cycle**: RunPod keeps serving the previously pulled image. After pushing a new tag, set the endpoint's `workersMax` to 0, wait for the workers to drain, then restore it, or the old image silently stays in use.
- **A negative account balance surfaces as `unhealthy` workers**: `clientBalance < 0` makes RunPod refuse to allocate, and the endpoint reports every worker as `unhealthy` with jobs stuck `IN_QUEUE`. Check `myself { clientBalance }` before diagnosing an image.

## Model type detection (for workflow parsing)

Node types map to model directories — this is ComfyUI domain knowledge not encoded in handler code:

- `UpscaleModelLoader` → `upscale_models`
- `VAELoader` → `vae`
- `UNETLoader`, `UnetLoaderGGUF`, `Hy3DModelLoader` → `diffusion_models`
- `CLIPLoader`, `DualCLIPLoader`, `TripleCLIPLoader` → `text_encoders`
- `LoraLoader`, `LoraLoaderModelOnly` → `loras`

Loader inputs are not always `[[files], {...}]`. `UnetLoaderGGUF` registers
`[dequant_dtype_options, patch_dtype_options, [files], {...}]`, so
`_loader_field_options` takes the right-most option list (`_parse_model_path_argument`)
instead of position 0.

## Output kinds

ComfyUI reports saved files for every output node in the `images` list — `SaveVideo`
adds `animated`/`skipped` markers, `SaveAudio` uses the same list. `handler.py`
therefore classifies outputs by file extension (`_output_kind`) and returns them
under `output.images` / `output.videos` / `output.audio`. Do not reintroduce
list-key based detection.

## Custom node compatibility

Some custom nodes have dependency conflicts that only surface at runtime:

- **ComfyUI-BrushNet**: Requires `diffusers>=0.29.0`, `accelerate>=0.29.0,<0.32.0`, and `peft>=0.7.0`. Without these exact ranges, you get silent import errors.
- **General pattern**: When a custom node fails with import errors, check its dependency chain and pin versions in the Dockerfile with `uv pip install`.

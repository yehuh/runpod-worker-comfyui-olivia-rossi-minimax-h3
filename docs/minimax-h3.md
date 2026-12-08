# Minimax H3 image to video (Sulphur3 Tri-PRISM TurboFusion)

Deploy the image-to-video model
[`OliviaRossi/Minimax-H3-Sulphur3-10Erosmax-SingularityV2-TriPrism-TurboFusion`](https://huggingface.co/OliviaRossi/Minimax-H3-Sulphur3-10Erosmax-SingularityV2-TriPrism-TurboFusion)
on RunPod serverless.

That repository is a merge of **Sulphur-3**, **10Eros-Max 8-step Turbo** and
**Singularity V2** with the **LightX2V Turbo-Fusion 8-step** acceleration and the
MMH3 realism slider baked into the weights. It is a ComfyUI diffusion model
(`models/diffusion_models/`), used by an *Image to Video* workflow together with
the stock MiniMax H3 text encoder and VAEs. Because the turbo behaviour lives in
the weights, **no Lightning LoRA is needed** — 8 steps run directly.

## Build the image

> [!IMPORTANT]
> This image needs ~40 GB of weights baked in, so **RunPod's GitHub/Hub builder cannot
> build it**: that builder stops after 30 minutes (`Build exceeded maximum time limit of
> 1800 seconds`). Build it locally or in CI (no time limit) and point a RunPod template
> at the pushed image. Without the weights the worker only has the base models and every
> H3 workflow fails the pre-flight check with `not found in diffusion_models`.

```bash
# Always build for RunPod:
docker build --platform linux/amd64 \
  --build-arg MODEL_TYPE=minimax-h3-sulphur3 \
  -t <registry>/worker-comfyui:minimax-h3-sulphur3 .

docker push <registry>/worker-comfyui:minimax-h3-sulphur3
```

or with bake (also builds the other targets):

```bash
DOCKERHUB_REPO=<your-registry> DOCKERHUB_IMG=worker-comfyui RELEASE_VERSION=dev \
  docker buildx bake minimax-h3-sulphur3
```

The `minimax-h3-sulphur3` target differs from the default images in three ways
that the model needs at runtime:

- **CUDA 13 / cu130 PyTorch.** It builds on `nvidia/cuda:13.0.1-cudnn-runtime-ubuntu24.04`
  with torch/torchvision from the cu130 index. The quantized H3 weights
  (`w6a8_int8`, `int8_convrot`, `nvfp4_awq`) load faster with torch ≥ 2.11 on
  Blackwell GPUs. Override `SULPHUR3_BASE_IMAGE` / `SULPHUR3_TORCH_PACKAGES`
  in `docker-bake.hcl` if your hosts use a different driver.
- **ComfyUI 0.45.0.** Override with `--build-arg COMFYUI_VERSION=...`.
- **Pre-installed base files**: Qwen3-VL 32B text encoder (`nvfp4_awq`, 15.7 GB),
  video VAE (`int8_convrot`), audio VAE, the ten `minimaxh3_*` prompt
  embeddings, and the model checkpoint (see below).

### Choosing the weight variant

`SULPHUR3_WEIGHT_VARIANT` selects which file from the model repo is baked in:

| Variant | File | Size | Notes |
| --- | --- | --- | --- |
| `w6a8` (default) | `..._realism_pruned_w6a8_g32.safetensors` | 15.0 GiB | Needs native `w6a8_int8` support: ComfyUI ≥ 0.45.0, Ampere (SM 80) or newer |
| `int8` | `..._realism_int8_convrot.safetensors` | 19.6 GiB | `int8_convrot`, fastest on Blackwell with cu130 |
| `bf16` | `..._realism_bf16.safetensors` | 37.5 GiB | Full precision, slowest |
| `w4a8` | `..._realism_pruned_w4a8_mixed.safetensors` | 11.8 GiB | Lowest quality of the quantized variants |
| `h3tiny-int8` | `..._realism_h3tiny17b_int8_convrot.safetensors` | 16.0 GiB | 42-block depth-pruned, Int8 |
| `h3tiny-w4a8` | `..._realism_h3tiny17b_w4a8_mixed.safetensors` | 10.1 GiB | 42-block depth-pruned, W4A8 |

```bash
docker build --platform linux/amd64 \
  --build-arg MODEL_TYPE=minimax-h3-sulphur3 \
  --build-arg SULPHUR3_WEIGHT_VARIANT=int8 \
  -t <registry>/worker-comfyui:minimax-h3-sulphur3-int8 .
```

The image also records the variant in the `SULPHUR3_WEIGHT_VARIANT` environment
variable so the running worker can report which file it has.

### Step-by-step: building the image yourself

Run this on a Linux x86_64 machine with Docker (your WSL + Docker Desktop host is one —
see the note at the end), **not** on RunPod's builder.

1. **Get the repo and log in to a registry.** Docker Hub is the simplest; a Pro plan
   (~$9/mo) allows private repos, the free tier only public ones.

   ```bash
   cd ~/worker-comfyui            # this repo
   docker login -u <dockerhub-id> # creates/uses ~/.docker/config.json
   ```

2. **Build for linux/amd64 with the Sulphur3 model selected.** The model type is what
   makes the build download the H3 weights; `--platform` is mandatory on ARM hosts and
   harmless on x86_64.

   ```bash
   docker build --platform linux/amd64 \
     --build-arg MODEL_TYPE=minimax-h3-sulphur3 \
     --build-arg SULPHUR3_WEIGHT_VARIANT=w6a8 \
     --progress plain \
     -t <dockerhub-id>/worker-comfyui-h3:sulphur3 .
   ```

   - Takes **30–60 minutes** (ComfyUI + cu130 torch, then ~40 GB of weights). Docker
     caches the early layers, so a retry resumes instead of starting over.
   - `SULPHUR3_WEIGHT_VARIANT` picks the checkpoint (`w6a8` default, `int8`, `bf16`,
     `w4a8`, `h3tiny-int8`, `h3tiny-w4a8`).
   - Needs **≥ 70 GB free disk** for the build cache plus the layers, and a machine
     with a stable connection to huggingface.co.
   - An HF token is optional (`--build-arg HUGGINGFACE_ACCESS_TOKEN=hf_…`); the model
     repos used here are public.

3. **Check the result before pushing.**

   ```bash
   docker run --rm --entrypoint sh <dockerhub-id>/worker-comfyui-h3:sulphur3 -c \
     "ls -R /comfyui/models | head -40; ls /comfyui/input"
   ```

   You should see the `Sulphur3_…_w6a8…safetensors` file under `diffusion_models/`,
   `qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors` under `text_encoders/`, both VAEs
   under `vae/`, and `minimax_h3_sulphur3_i2v.json` under `/comfyui/input/`.

4. **Push.**

   ```bash
   docker push <dockerhub-id>/worker-comfyui-h3:sulphur3
   ```

5. **Point the RunPod template at it** (needs a management API key; see the
   `img2video-comfyui` skill for the exact mutation), or edit the template in
   `Users → Templates` and change *Container Image* to the pushed tag. Keep
   container disk at 64 GB and the GPU pool at `BLACKWELL_180,HOPPER_141,BLACKWELL_96`.

6. **Verify the weights landed on the worker**, then run a job:

   ```bash
   curl -s https://api.runpod.ai/v2/<ENDPOINT_ID>/runsync \
     -H "Authorization: Bearer $RUNPOD_API_KEY" -H "Content-Type: application/json" \
     -d '{"input":{"health_check":true}}' | jq '.output | {status, model_type, models}'
   ```

   `models.diffusion_models` should list the Sulphur3 file. A base image instead shows
   `models: {}` and `vae: ["pixel_space"]`.

**Cheaper alternative:** delete the weight downloads from the Dockerfile and keep only
the image (≈12 GB, builds in ~10 minutes), then serverless-load the models at runtime
from a network volume instead (see below).

**Alternative builders:** if you prefer CI, GitHub Actions
(`docker/bake-action` with the `minimax-h3-sulphur3` target, ~13 GB of free runner disk
is not enough — use a larger runner or a self-hosted one) has no 30-minute cap.

> [!NOTE]
> **Windows + WSL2:** `/usr/bin/docker` can be a broken symlink into
> `/mnt/wsl/docker-desktop/…` while Docker Desktop is stopped, which makes
> `docker version` fail with *No such file or directory*. Start Docker Desktop, then
> check with `docker version`. If the WSL integration is off, either enable it in
> **Docker Desktop → Settings → Resources → WSL integration**, or install the CLI
> locally: `sudo apt-get install -y docker.io` (the daemon is not needed inside WSL
> when the Desktop integration is on).

## Deploy on RunPod

Create a serverless template with the image above, then an endpoint with:

| Setting | Value |
| --- | --- |
| GPU | NVIDIA B200 180 GB (recommended), H200 or RTX PRO 6000 as fallbacks — `hub.json` ships `BLACKWELL_180,HOPPER_141,BLACKWELL_96` |
| Container disk | ≥ 64 GB (`w6a8` image ≈ 40 GB; `bf16` ≈ 63 GB) |
| Environment (optional) | `COMFY_DISABLE_CUDA_MALLOC=true` (avoids allocator OOMs from the large multi-model graph) |
| Environment (recommended) | `BUCKET_ENDPOINT_URL`, `BUCKET_ACCESS_KEY_ID`, `BUCKET_SECRET_ACCESS_KEY` (a video does not fit a base64 response well) |

## Call the endpoint

The image bundles the API-format workflow
`workflows/minimax_h3_sulphur3_i2v.json` (copied to `/comfyui/input/`), so a
request only needs the input image and prompt:

```json
{
  "input": {
    "workflow_template": "minimax_h3_sulphur3_i2v.json",
    "images": [
      { "name": "example.png", "image": "data:image/png;base64,iVBOR..." }
    ]
  }
}
```

The template's `prompt` node is `7`:

```python
import base64, json, requests

workflow = json.load(open("workflows/minimax_h3_sulphur3_i2v.json"))
workflow["7"]["inputs"]["prompt"] = (
    "A slow, cinematic push-in on the subject. Soft rim light, natural motion.\n\n"
    "Audio: quiet ambient room tone, a soft breeze."
)
# Optional: resolution (multiples of 32), length in frames on the 17k+5 grid
# (73 = ~3 s, 124 = ~5 s) at 24 fps, and the seed.
workflow["7"]["inputs"].update(width=1344, height=768, length=73)
workflow["8"]["inputs"]["noise_seed"] = 42

payload = {
    "input": {
        "workflow": workflow,
        "images": [{
            "name": "example.png",
            "image": "data:image/png;base64," + base64.b64encode(
                open("example.png", "rb").read()).decode(),
        }],
    }
}
print(requests.post(f"{ENDPOINT}/runsync", json=payload).json())
```

### Workflow inputs

| Node | Input | Meaning |
| --- | --- | --- |
| `1` | `unet_name` | Sulphur3 Tri-PRISM checkpoint (set by `SULPHUR3_WEIGHT_VARIANT`) |
| `2` | `shift_video`, `shift_audio` | Flow shift: 12 / 3 for turbo (recommended) |
| `3` | `clip_name`, `type` | Qwen3-VL 32B text encoder, type `minimax` |
| `4` / `5` | `vae_name` | Video VAE / audio VAE |
| `6` | `image` | Input image (override with `input.images`) |
| `7` | `prompt`, `width`, `height`, `length`, `first_frame` | `MiniMaxH3ImageToVideo`; `last_frame` can be linked for first/last-frame mode |
| `8` | `noise_seed` | Sampling seed |
| `9` | `steps`, `scheduler` | 8 steps with `simple` (the merge is 8-step turbo) |
| `10` | `sampler_name` | `res_multistep` |
| `16` | `filename_prefix`, `format` | `SaveVideo` output (`mp4` / `mkv` / `webm` / `mov`) |

### Response

The MP4 is returned under `output.videos` (see the
[output format](../README.md#output)):

```json
{
  "status": "COMPLETED",
  "output": {
    "videos": [
      { "filename": "sulphur3_00001_.mp4", "type": "s3_url", "data": "https://..." }
    ]
  }
}
```

Without S3 configured the file comes back base64-encoded in `data`, which
exceeds RunPod's response limits for anything but very short clips — use S3 or a
network volume for real workloads.

## Using the model from a network volume instead

To avoid a ~40 GB image, keep the base files in the image and put the checkpoint
on a network volume at `/runpod-volume/models/unet/` (or
`/runpod-volume/models/diffusion_models/`, both are mapped by
`src/extra_model_paths.yaml`). Then build with `MODEL_TYPE=minimax-h3-sulphur3`
after removing the checkpoint download, or use `MODEL_TYPE=base` and upload
**all** of the files below to the volume:

```
/runpod-volume/models/
├── unet/            Sulphur3_10ErosMax_SingularityV2_TriPRISM_TurboFusion_realism_*.safetensors
├── clip/            qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors
├── vae/             minimax_h3_video_vae_int8_convrot.safetensors
│                    minimax_h3_audio_vae_fp32.safetensors
└── embeddings/      minimaxh3_*.safetensors (optional)
```

The pre-flight check validates every referenced file before the job is queued
and names the directory a missing file belongs in.

## Troubleshooting

- **`SULPHUR3_WEIGHT_VARIANT` unknown error at build** — the build script rejects
  unknown variant names; use one of the ones in the table above.
- **`'...' not found in diffusion_models`** — the workflow references a different
  checkpoint file than the one baked in; either rebuild with the matching
  `SULPHUR3_WEIGHT_VARIANT` or edit node `1` of the workflow.
- **`w6a8_int8` unsupported / very slow** — GPUs older than Ampere cannot use the
  w6a8/int8 matmul kernels; use an Ampere+ GPU (B200 / H200 / RTX PRO 6000 /
  RTX 4090).
- **OOM while loading** — set `COMFY_DISABLE_CUDA_MALLOC=true`. The `w6a8` and
  `int8` variants need roughly 35 GB of weights next to the 32B text encoder and
  the two VAEs, so 80 GB+ is the practical floor (ComfyUI offloads what it can
  between the text-encoding and sampling phases).
- **GPU pre-flight failure** — hosts must have driver ≥ 580 (CUDA 13). Pick a
  Blackwell host from a datacenter with CUDA 13 support, or rebuild against a
  cu128 base image.

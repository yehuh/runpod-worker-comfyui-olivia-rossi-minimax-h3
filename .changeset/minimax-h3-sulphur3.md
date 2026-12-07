---
"worker-comfyui": minor
---

feat: deploy the Minimax H3 Sulphur3 Tri-PRISM TurboFusion image-to-video model

Adds a `minimax-h3-sulphur3` image (also built by `docker buildx bake` and the
release/manual-build workflows) that bakes in
[OliviaRossi/Minimax-H3-Sulphur3-10Erosmax-SingularityV2-TriPrism-TurboFusion](https://huggingface.co/OliviaRossi/Minimax-H3-Sulphur3-10Erosmax-SingularityV2-TriPrism-TurboFusion)
together with the MiniMax H3 Qwen3-VL text encoder, video/audio VAEs and prompt
embeddings. It builds on CUDA 13 / cu130 PyTorch with ComfyUI 0.45.0, and the
checkpoint is selectable with `SULPHUR3_WEIGHT_VARIANT` (`w6a8` by default,
plus `int8`, `bf16`, `w4a8`, `h3tiny-int8`, `h3tiny-w4a8`). See `docs/minimax-h3.md`.

To make video workflows usable through the worker:

- The handler now returns generated videos and audio files under
  `output.videos` / `output.audio` (classified by extension), instead of
  dropping them or returning them as a list of PNG frames. S3 uploads of those
  files use a proper `Content-Type`, and videos get a longer fetch timeout.
- New `input.workflow_template` lets a request name a workflow bundled with the
  image (e.g. `minimax_h3_sulphur3_i2v.json`) instead of sending the graph.
- Pre-flight validation understands `CLIPLoader` and `LoraLoaderModelOnly`, and
  loader inputs that carry further option lists before the file list
  (`UnetLoaderGGUF`), so native `int8_convrot` / `w6a8` models validate.
- New `COMFY_DISABLE_CUDA_MALLOC=true` env var starts ComfyUI with
  `--disable-cuda-malloc`, and the `RUNPOD_BUCKET_*` S3 credential names are
  accepted as aliases of `BUCKET_*`.

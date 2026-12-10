# Build argument for base image selection
ARG BASE_IMAGE=nvidia/cuda:12.8.1-cudnn-runtime-ubuntu24.04

# Stage 1: Base image with common dependencies
FROM ${BASE_IMAGE} AS base

# Build arguments for this stage with sensible defaults for standalone builds
ARG COMFYUI_VERSION=0.34.0
ARG CUDA_VERSION_FOR_COMFY=12.8
ARG ENABLE_PYTORCH_UPGRADE=false
ARG PYTORCH_INDEX_URL
ARG PYTORCH_VERSION

# Prevents prompts from packages asking for user input during installation
ENV DEBIAN_FRONTEND=noninteractive
# Prefer binary wheels over source distributions for faster pip installations
ENV PIP_PREFER_BINARY=1
# Ensures output from python is printed immediately to the terminal without buffering
ENV PYTHONUNBUFFERED=1
# Speed up some cmake builds
ENV CMAKE_BUILD_PARALLEL_LEVEL=8

# Install Python, git and other necessary tools
RUN apt-get update && apt-get install -y \
    python3.12 \
    python3.12-venv \
    git \
    wget \
    libgl1 \
    libglib2.0-0 \
    libsm6 \
    libxext6 \
    libxrender1 \
    ffmpeg \
    openssh-server \
    && ln -sf /usr/bin/python3.12 /usr/bin/python \
    && ln -sf /usr/bin/pip3 /usr/bin/pip

# Clean up to reduce image size
RUN apt-get autoremove -y && apt-get clean -y && rm -rf /var/lib/apt/lists/*

# Install uv (latest) using official installer and create isolated venv
RUN wget -qO- https://astral.sh/uv/install.sh | sh \
    && ln -s /root/.local/bin/uv /usr/local/bin/uv \
    && ln -s /root/.local/bin/uvx /usr/local/bin/uvx \
    && uv venv /opt/venv

# Use the virtual environment for all subsequent commands
ENV PATH="/opt/venv/bin:${PATH}"

# Install comfy-cli + dependencies needed by it to install ComfyUI
# comfy-cli is pinned: its install/torch-index behavior decides what lands in
# the workspace venv, so an unpinned version makes builds non-reproducible.
RUN uv pip install comfy-cli==1.13.0 pip setuptools wheel

# Install ComfyUI
RUN if [ -n "${CUDA_VERSION_FOR_COMFY}" ]; then \
      /usr/bin/yes | comfy --workspace /comfyui install --version "${COMFYUI_VERSION}" --cuda-version "${CUDA_VERSION_FOR_COMFY}" --nvidia; \
    else \
      /usr/bin/yes | comfy --workspace /comfyui install --version "${COMFYUI_VERSION}" --nvidia; \
    fi

# Upgrade PyTorch if needed (for newer CUDA versions). PYTORCH_VERSION pins the
# builds (e.g. "2.11.0"); unset keeps the previous latest-of-index behavior.
RUN if [ "$ENABLE_PYTORCH_UPGRADE" = "true" ]; then \
      if [ -n "${PYTORCH_VERSION}" ]; then VERSION_SPEC="==${PYTORCH_VERSION}"; fi; \
      uv pip install --force-reinstall \
        torch${VERSION_SPEC} torchvision${VERSION_SPEC} torchaudio${VERSION_SPEC} \
        --index-url ${PYTORCH_INDEX_URL}; \
    fi

# comfy-cli installs ComfyUI into its own workspace venv (/comfyui/.venv), but
# start.sh launches ComfyUI with /opt/venv's python. That mismatch leaves the
# launch venv missing ComfyUI's runtime deps (e.g. sqlalchemy, pulled in by
# ComfyUI's asset DB), so ComfyUI crashes at startup and surfaces as the
# misleading "ComfyUI server (127.0.0.1:8188) not reachable" error. Mirror
# ComfyUI's full dependency set (core + custom nodes) into /opt/venv so the
# launch venv is complete. Root-cause fix for DR-1170.
#
# The transformers/huggingface-hub pin is part of the SAME step on purpose:
# ComfyUI declares transformers>=4.50.3 and huggingface-hub with NO upper bound,
# so a fresh install can pull transformers 5.x / huggingface-hub 1.x whose
# breaking API changes also crash ComfyUI at startup. Pinning them in the same
# RUN downgrades within one layer, so the unwanted versions aren't left behind
# bloating the image.
#
# torch is installed FIRST, pinned to +cu128 builds: ComfyUI's requirements.txt
# declares a bare `torch`, and default PyPI serves CUDA 13 builds (torch's PyPI
# wheels depend on nvidia-*-cu13 since 2.11) that require driver >= 580. Hosts
# allowed in .runpod/hub.json advertise CUDA 12.8/12.9 (driver 570/575), where
# a cu13 torch fails CUDA init at startup. cu128 builds run on driver >= 570,
# i.e. every allowed host. Installing torch first satisfies the bare `torch`
# requirement so the PyPI pass doesn't touch it.
#
# Targets that need a different torch (e.g. Blackwell + cu130 for Minimax H3
# int8_convrot) pass BASE_TORCH_PACKAGES / BASE_TORCH_INDEX_URL instead — a
# force-reinstall upgrade here would pull torchaudio up to a version that the
# matching torchvision/torch pair does not exist for.
ARG BASE_TORCH_PACKAGES=torch==2.11.0\ torchvision==0.26.0\ torchaudio==2.11.0
ARG BASE_TORCH_INDEX_URL=https://download.pytorch.org/whl/cu128
# uv's 30s default HTTP timeout is too short for the multi-hundred-MB nvidia-*
# CUDA wheels; a timeout mid-extraction fails the whole build.
ENV UV_HTTP_TIMEOUT=600

RUN uv pip install ${BASE_TORCH_PACKAGES} \
      --index-url ${BASE_TORCH_INDEX_URL} \
    && uv pip install -r /comfyui/requirements.txt \
    && for r in /comfyui/custom_nodes/*/requirements.txt; do \
         [ -f "$r" ] && uv pip install -r "$r" || true; \
       done \
    && uv pip install "transformers>=4.50.3,<5" "huggingface-hub<1.0"

# Build-time smoke test: actually start ComfyUI (imports the full node graph) so
# a startup-breaking dependency is caught HERE, at build time, instead of as a
# runtime "server not reachable" failure on a live worker. Runs on CPU — no GPU
# needed to exercise the import graph.
RUN cd /comfyui && timeout 300 python main.py --quick-test-for-ci --cpu

# Change working directory to ComfyUI
WORKDIR /comfyui

# Support for the network volume
ADD src/extra_model_paths.yaml ./

# Go back to the root
WORKDIR /

# Install Python runtime dependencies for the handler
RUN uv pip install runpod requests websocket-client

# Add application code and scripts
ADD src/start.sh src/network_volume.py handler.py test_input.json ./
RUN chmod +x /start.sh

# Add script to install custom nodes
COPY scripts/comfy-node-install.sh /usr/local/bin/comfy-node-install
RUN chmod +x /usr/local/bin/comfy-node-install

# Prevent pip from asking for confirmation during uninstall steps in custom nodes
ENV PIP_NO_INPUT=1

# Copy helper script to switch Manager network mode at container start
COPY scripts/comfy-manager-set-mode.sh /usr/local/bin/comfy-manager-set-mode
RUN chmod +x /usr/local/bin/comfy-manager-set-mode

# Set the default command to run when starting the container
CMD ["/start.sh"]

# Stage 2: Download models
FROM base AS downloader

ARG HUGGINGFACE_ACCESS_TOKEN
# Set default model type if none is provided
# Default to the Minimax H3 Sulphur3 image: RunPod's GitHub/Hub builder does not
# forward MODEL_TYPE as a build argument, so the default is what gets built.
ARG MODEL_TYPE=minimax-h3-sulphur3

# Change working directory to ComfyUI
WORKDIR /comfyui

# Create necessary directories upfront
RUN mkdir -p models/checkpoints models/vae models/unet models/clip models/text_encoders models/diffusion_models models/model_patches models/embeddings

# Download checkpoints/vae/unet/clip models to include in image based on model type
RUN if [ "$MODEL_TYPE" = "sdxl" ]; then \
      wget -q -O models/checkpoints/sd_xl_base_1.0.safetensors https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/main/sd_xl_base_1.0.safetensors && \
      wget -q -O models/vae/sdxl_vae.safetensors https://huggingface.co/stabilityai/sdxl-vae/resolve/main/sdxl_vae.safetensors && \
      wget -q -O models/vae/sdxl-vae-fp16-fix.safetensors https://huggingface.co/madebyollin/sdxl-vae-fp16-fix/resolve/main/sdxl_vae.safetensors; \
    fi

RUN if [ "$MODEL_TYPE" = "sd3" ]; then \
      wget -q --header="Authorization: Bearer ${HUGGINGFACE_ACCESS_TOKEN}" -O models/checkpoints/sd3_medium_incl_clips_t5xxlfp8.safetensors https://huggingface.co/stabilityai/stable-diffusion-3-medium/resolve/main/sd3_medium_incl_clips_t5xxlfp8.safetensors; \
    fi

RUN if [ "$MODEL_TYPE" = "flux1-schnell" ]; then \
      wget -q --header="Authorization: Bearer ${HUGGINGFACE_ACCESS_TOKEN}" -O models/unet/flux1-schnell.safetensors https://huggingface.co/black-forest-labs/FLUX.1-schnell/resolve/main/flux1-schnell.safetensors && \
      wget -q -O models/clip/clip_l.safetensors https://huggingface.co/comfyanonymous/flux_text_encoders/resolve/main/clip_l.safetensors && \
      wget -q -O models/clip/t5xxl_fp8_e4m3fn.safetensors https://huggingface.co/comfyanonymous/flux_text_encoders/resolve/main/t5xxl_fp8_e4m3fn.safetensors && \
      wget -q --header="Authorization: Bearer ${HUGGINGFACE_ACCESS_TOKEN}" -O models/vae/ae.safetensors https://huggingface.co/black-forest-labs/FLUX.1-schnell/resolve/main/ae.safetensors; \
    fi

RUN if [ "$MODEL_TYPE" = "flux1-dev" ]; then \
      wget -q --header="Authorization: Bearer ${HUGGINGFACE_ACCESS_TOKEN}" -O models/unet/flux1-dev.safetensors https://huggingface.co/black-forest-labs/FLUX.1-dev/resolve/main/flux1-dev.safetensors && \
      wget -q -O models/clip/clip_l.safetensors https://huggingface.co/comfyanonymous/flux_text_encoders/resolve/main/clip_l.safetensors && \
      wget -q -O models/clip/t5xxl_fp8_e4m3fn.safetensors https://huggingface.co/comfyanonymous/flux_text_encoders/resolve/main/t5xxl_fp8_e4m3fn.safetensors && \
      wget -q --header="Authorization: Bearer ${HUGGINGFACE_ACCESS_TOKEN}" -O models/vae/ae.safetensors https://huggingface.co/black-forest-labs/FLUX.1-dev/resolve/main/ae.safetensors; \
    fi

RUN if [ "$MODEL_TYPE" = "flux1-dev-fp8" ]; then \
      wget -q -O models/checkpoints/flux1-dev-fp8.safetensors https://huggingface.co/Comfy-Org/flux1-dev/resolve/main/flux1-dev-fp8.safetensors; \
    fi

RUN if [ "$MODEL_TYPE" = "z-image-turbo" ]; then \
      wget -q --header="Authorization: Bearer ${HUGGINGFACE_ACCESS_TOKEN}" -O models/text_encoders/qwen_3_4b.safetensors https://huggingface.co/Comfy-Org/z_image_turbo/resolve/main/split_files/text_encoders/qwen_3_4b.safetensors && \
      wget -q --header="Authorization: Bearer ${HUGGINGFACE_ACCESS_TOKEN}" -O models/diffusion_models/z_image_turbo_bf16.safetensors https://huggingface.co/Comfy-Org/z_image_turbo/resolve/main/split_files/diffusion_models/z_image_turbo_bf16.safetensors && \
      wget -q --header="Authorization: Bearer ${HUGGINGFACE_ACCESS_TOKEN}" -O models/vae/ae.safetensors https://huggingface.co/Comfy-Org/z_image_turbo/resolve/main/split_files/vae/ae.safetensors && \
      wget -q --header="Authorization: Bearer ${HUGGINGFACE_ACCESS_TOKEN}" -O models/model_patches/Z-Image-Turbo-Fun-Controlnet-Union.safetensors https://huggingface.co/alibaba-pai/Z-Image-Turbo-Fun-Controlnet-Union/resolve/main/Z-Image-Turbo-Fun-Controlnet-Union.safetensors; \
    fi

# MiniMax H3 image-to-video (with native audio). Combines the OliviaRossi
# Sulphur-3 / 10Eros-Max / Singularity-V2 Tri-PRISM merge (Turbo-Fusion 8-step
# and the MMH3 realism slider are baked into the weights, so no Lightning LoRA
# is needed) with the stock H3 text encoder and VAEs.
#
# SULPHUR3_WEIGHT_VARIANT picks the diffusion model:
#   w6a8         15.0 GiB  w6a8_int8, needs Ampere+ (recommended)
#   int8         19.6 GiB  int8_convrot
#   bf16         37.5 GiB  full BF16
#   w4a8         11.8 GiB  asym_w4a8_int8 mixed
#   h3tiny-int8  16.0 GiB  17B-style depth-pruned (42 blocks), int8_convrot
#   h3tiny-w4a8  10.1 GiB  17B-style depth-pruned (42 blocks), asym_w4a8_int8
ARG SULPHUR3_WEIGHT_VARIANT=w6a8

# Weights normally get baked in. Set SKIP_MODEL_DOWNLOAD=true when they live on
# a network volume instead: the worker still identifies as
# MODEL_TYPE=minimax-h3-sulphur3 (health_check and the pre-flight rely on that),
# but the ~35 GB copy stays out of the image.
ARG SKIP_MODEL_DOWNLOAD=false

RUN if [ "$MODEL_TYPE" = "minimax-h3-sulphur3" ] && [ "$SKIP_MODEL_DOWNLOAD" != "true" ]; then \
      set -eu; \
      : "${HUGGINGFACE_ACCESS_TOKEN:=}"; \
      case "${SULPHUR3_WEIGHT_VARIANT}" in \
        w6a8) UNET="Sulphur3_10ErosMax_SingularityV2_TriPRISM_TurboFusion_realism_pruned_w6a8_g32.safetensors" ;; \
        int8) UNET="Sulphur3_10ErosMax_SingularityV2_TriPRISM_TurboFusion_realism_int8_convrot.safetensors" ;; \
        bf16) UNET="Sulphur3_10ErosMax_SingularityV2_TriPRISM_TurboFusion_realism_bf16.safetensors" ;; \
        w4a8) UNET="Sulphur3_10ErosMax_SingularityV2_TriPRISM_TurboFusion_realism_pruned_w4a8_mixed.safetensors" ;; \
        h3tiny-int8) UNET="Sulphur3_10ErosMax_SingularityV2_TriPRISM_TurboFusion_realism_h3tiny17b_int8_convrot.safetensors" ;; \
        h3tiny-w4a8) UNET="Sulphur3_10ErosMax_SingularityV2_TriPRISM_TurboFusion_realism_h3tiny17b_w4a8_mixed.safetensors" ;; \
        *) echo "Unknown SULPHUR3_WEIGHT_VARIANT '${SULPHUR3_WEIGHT_VARIANT}'" >&2; exit 1 ;; \
      esac; \
      wget -q --header="Authorization: Bearer ${HUGGINGFACE_ACCESS_TOKEN}" -O "models/diffusion_models/${UNET}" "https://huggingface.co/OliviaRossi/Minimax-H3-Sulphur3-10Erosmax-SingularityV2-TriPrism-TurboFusion/resolve/main/${UNET}"; \
      wget -q --header="Authorization: Bearer ${HUGGINGFACE_ACCESS_TOKEN}" -O models/text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors; \
      wget -q --header="Authorization: Bearer ${HUGGINGFACE_ACCESS_TOKEN}" -O models/vae/minimax_h3_video_vae_int8_convrot.safetensors https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/vae/minimax_h3_video_vae_int8_convrot.safetensors; \
      wget -q --header="Authorization: Bearer ${HUGGINGFACE_ACCESS_TOKEN}" -O models/vae/minimax_h3_audio_vae_fp32.safetensors https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/vae/minimax_h3_audio_vae_fp32.safetensors; \
      for e in art_is_explosion blooming_flowers bullet_time dark_magic fire_breath four_seasons kiss_camera spiral_ascent storm_magic truman_show; do \
        wget -q --header="Authorization: Bearer ${HUGGINGFACE_ACCESS_TOKEN}" -O "models/embeddings/minimaxh3_${e}.safetensors" "https://huggingface.co/Comfy-Org/MiniMax-H3/resolve/main/embeddings/minimaxh3_${e}.safetensors"; \
      done; \
    fi

# Copy the deployable MiniMax H3 API-format workflow into ComfyUI's input dir so
# it can be sent by name via the request's input.workflow_template. The bundle
# lives in this side stage so it cannot clash with the image's own
# `pip`-installed `workflows` package (a same-named directory at / picks that
# up when / is on sys.path, e.g. `python /handler.py`).
#
# MODEL_TYPE must be re-declared here: a FROM-inherited stage does not see the
# parent's build args, so without this the `if` is always false and no workflow
# is ever copied. The final stage must also COPY the result in — a side stage's
# filesystem is discarded unless it is referenced.
FROM base AS workflow_bundle

ARG MODEL_TYPE=minimax-h3-sulphur3

COPY workflows /comfyui-input

# Not gated on the weights: with MODEL_TYPE=base the H3 weights come from a
# network volume, but the workflow must still ship in the image so requests can
# name it via input.workflow_template.
RUN mkdir -p /comfyui/input && cp /comfyui-input/*.json /comfyui/input/

# Stage 3: Final image
FROM base AS final

# Copy models from stage 2 to the final image
COPY --from=downloader /comfyui/models /comfyui/models

# Copy the API-format workflows so input.workflow_template can name them.
COPY --from=workflow_bundle /comfyui/input/ /comfyui/input/

# Record which Sulphur3 checkpoint was baked in so the running worker can
# report it (health_check). This has to live in the final stage: the last stage
# wins, and base/downloader are only intermediate. It is declared here rather
# than in base so changing the variant does not invalidate the downloader
# layer set (base feeds both downloader and final).
ARG SULPHUR3_WEIGHT_VARIANT=w6a8
ENV SULPHUR3_WEIGHT_VARIANT=${SULPHUR3_WEIGHT_VARIANT}
# health_check reports MODEL_TYPE, so the running image has to carry it. The
# build arg only reaches the stages that declare it; re-declared here to land in
# the image's environment.
ARG MODEL_TYPE=minimax-h3-sulphur3
ENV MODEL_TYPE=${MODEL_TYPE}
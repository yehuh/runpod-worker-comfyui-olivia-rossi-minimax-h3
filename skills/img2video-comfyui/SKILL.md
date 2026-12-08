---
name: img2video-comfyui
description: Turn one still image into a short video (with audio) on the RunPod serverless endpoint goinxymn1p7d1n (worker-comfyui + minimax-h3-sulphur3). Use when the user asks for 圖生影片 / image-to-video / "把這張圖做成影片" against that endpoint, or when a request needs the ComfyUI workflow + output.videos format this worker uses.
---

# img2video-comfyui（RunPod worker-comfyui 圖生影片）

`https://api.runpod.ai/v2/goinxymn1p7d1n` 上的 **queue-based** serverless endpoint：
`runpod-workers/worker-comfyui` 本專案 fork，`MODEL_TYPE=minimax-h3-sulphur3`
（OliviaRossi Sulphur3 Tri-PRISM TurboFusion 8-step 合併模型，原生音訊）。
輸入一張圖＋選填 prompt，輸出 mp4（含音軌）。

> 別跟 `w59u2a9t5lat41` 搞混：那是參數式 API（吃 `image_url`），這裡是 **ComfyUI workflow API**（吃 `input.workflow`），
> 兩個格式互不相容。

## ⚠️ 狀態（2026-12-08 23:05）：尚未端到端驗證

Endpoint 設定已改成 **B200 / H200 / RTX PRO 6000、Container Disk 64 GB**
（template `bdxfkp5x2g`、`gpuIds=BLACKWELL_180,HOPPER_141,BLACKWELL_96`），但映像仍是
**`runpod/worker-comfyui:5.10.0-base`（base 版，無 H3 權重）**：

> RunPod 的 GitHub builder 對這個映像有 **30 分鐘 build 上限**，而下載 ~40 GB 權重
> 在 30 分鐘內完成不了（最新一次 build: `Build exceeded maximum time limit of 1800 seconds`）。
> Docker Hub 上 `runpod/worker-comfyui` 沒有 `-minimax-h3-sulphur3` tag，所以目前只能
> 自建映像推 registry，再把 template 的 `imageName` 指過去。


送 i2v workflow 會在 pre-flight 就被擋（`models: {}`、`Available vae: 'pixel_space'`）。

**這個 skill 的腳本格式正確（實測可以送出 job、被 endpoint 接受），但要在有權重的映像上才會出片。**
可行路徑（任一）：

1. **本機（或 CI）build + 推 registry**：`docker build --platform linux/amd64 --build-arg MODEL_TYPE=minimax-h3-sulphur3 -t <registry>/worker-comfyui:h3-sulphur3 .`，template 指向這個 image（見 `docs/minimax-h3.md`）。
2. **從 Hub 發佈**：`docker/bake-action` 或 Hub 的 release build 沒有 30 分鐘限制，`minimax-h3-sulphur3` target 已定義在 `docker-bake.hcl`。
3. **base 映像 + 網路磁碟**（臨時，不推薦）：掛 `/runpod-volume`，把 4 個檔案放進 `unet/`、`clip/`、`vae/`；目前 base 映像是 ComfyUI 0.34、缺 `w6a8` 需要的原生節點與 cu130 torch，會退回慢速路徑。

驗證指令（出片即成功）：

```bash
node ~/worker-comfyui/skills/img2video-comfyui/scripts/generate.mjs \
  --image ~/worker-comfyui/test_resources/images/ComfyUI_00001_.png \
  --width 320 --height 320 --seconds 1.5 --steps 3 --json
```

## 快速開始

```bash
node "$HOME/worker-comfyui/skills/img2video-comfyui/scripts/generate.mjs" \
  --image ./photo.png \
  --prompt "鏡頭緩慢推近，人物微笑，背景燈光流動" \
  --seconds 3 \
  --out ./videos/out.mp4
```

成功時 stdout 印出成品絕對路徑（`--json` 印 JSON），其餘進度走 stderr。

## 參數

| 參數 | 說明 |
|---|---|
| `--image <file>` | 必要。PNG / JPEG / WebP |
| `--prompt <text>` | 運鏡＋音效描述；模板預設一句通用運鏡 |
| `--seconds <n>` | 預設 5；換算成 24fps、對齊 `17k+5` 影格（5s→124、3s→73、1.5s→39） |
| `--width` / `--height` | 預設依原圖比例、約 768×448 面積，對齊 32 倍數 |
| `--steps <n>` | 預設 8（turbo 合併模型建議值；測試用 3 可更快） |
| `--seed <n>` | 預設隨機 |
| `--model <file>` | 覆寫節點 1 的 `unet_name`（預設用映像內建的 w6a8 檔） |
| `--endpoint <id>` | 預設 `goinxymn1p7d1n`（或環境變數 `RUNPOD_ENDPOINT_ID`） |
| `--workflow <file>` | 預設 `~/worker-comfyui/workflows/minimax_h3_sulphur3_i2v.json` |
| `--timeout <sec>` | 預設 1800 |
| `--json` / `--list` | JSON 結果 / 印 endpoint health 與模型資訊 |

金鑰：`RUNPOD_API_KEY` 環境變數、`~/.dsh/.credentials.yaml`、或 shell rc 的 `export`。

## 底層協定（debug 或手寫時用）

1. `POST /run`，body：

   ```json
   { "input": { "workflow": { ...16 個節點的 API-format graph... },
                "images": [{ "name": "test.png", "image": "<base64>" }] } }
   ```

   - 也可用 `"workflow_template": "minimax_h3_sulphur3_i2v.json"` 取代 `workflow`（映像內建）。
   - `input.images` 的 `name` 必須等於 `LoadImage`（節點 6）的 `image`。
2. `GET /status/<id>` 輪詢到 `COMPLETED`；`/runsync` 約 90 秒就會回 `IN_PROGRESS`，不能用。
3. 輸出：

   ```json
   { "output": { "videos": [ { "filename": "sulphur3_00001_.mp4", "type": "s3_url|base64", "data": "..." } ] } }
   ```

   有設 S3 環境變數時是 `s3_url`，否則 `base64`（大檔會超過 response 上限，請用 S3）。

## 疑難排解

| 症狀 | 原因 / 處理 |
|---|---|
| `401 no token provided` | 沒帶 `Authorization: Bearer $RUNPOD_API_KEY` |
| `no output files` / `success_no_images` | workflow 沒有 `SaveVideo`，或輸出被當成圖片 |
| `preflight: ... not found in diffusion_models` | workflow 的 `unet_name` 跟映像內建權重不符（節點 1 / `--model`） |
| `IN_QUEUE` 很久、`health.workers.ready=0` | worker 起不來：GPU 規格或映像問題，先去 endpoint 的 Workers/Logs 看 |
| `job FAILED` + `out of memory` | GPU 記憶體不足：換 B200/H200/RTX PRO 6000，或設 `COMFY_DISABLE_CUDA_MALLOC=true` |
| dashboards 上 endpoint 顯示 `Waiting for build` | build 還在跑；`Users → Endpoint → Builds` 看進度 |

## 已知耗時

- 冷啟動：映像 ~40 GB，第一次拉映像 + 載入 15 GB 權重 + 15.7 GB 文字編碼器，數分鐘。
- 生成：B200 上 768×448、73 格、8 steps 約 1–3 分鐘。

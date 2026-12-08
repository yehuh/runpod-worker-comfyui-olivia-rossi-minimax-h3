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

## 狀態（2026-12-08）：已接好，待換上含權重的映像

Endpoint `goinxymn1p7d1n` 目前設定（已透過 RunPod GraphQL API 寫入並驗證）：

| 設定 | 值 |
| --- | --- |
| `gpuIds` | `BLACKWELL_180,HOPPER_141,BLACKWELL_96`（B200 / H200 / RTX PRO 6000） |
| `containerDiskInGb` | `64` |
| `imageName` | `runpod/worker-comfyui:5.10.0-base` ← **仍是 base，沒有 H3 權重** |
| workers | min 0 / max 3、idle 60s |

所以現在送 i2v workflow 會在 pre-flight 被擋（`models: {}`、`vae: ['pixel_space']`）。
換映像之後這個 skill 不需修改即可出片。

**為什麼不用 RunPod 的 GitHub build**：builder 有 30 分鐘硬上限
（`Build exceeded maximum time limit of 1800 seconds`），而這個映像要下載 ~40 GB 權重
（16 GB 模型 + 15.7 GB Qwen3-VL + VAE + embeddings），一定超時；Docker Hub 上
`runpod/worker-comfyui` 也沒有 `-minimax-h3-sulphur3` tag。

**要出片，把 template `bdxfkp5x2g` 的 `imageName` 換成自建映像**：

完整步驟（含檢查、push、換 template 映像）見 `docs/minimax-h3.md` 的
「Step-by-step: building the image yourself」。最短版本：

```bash
cd ~/worker-comfyui
docker login -u <dockerhub-id>
docker build --platform linux/amd64 \
  --build-arg MODEL_TYPE=minimax-h3-sulphur3 \
  -t <dockerhub-id>/worker-comfyui-h3:sulphur3 .     # 30–60 分鐘、~70 GB 磁碟
docker push <dockerhub-id>/worker-comfyui-h3:sulphur3
```

```bash
# 換掉 template 的映像（需 management API key）
curl -s -X POST https://api.runpod.io/graphql \
  -H "Authorization: Bearer $RUNPOD_ALL_AUTH" -H "Content-Type: application/json" \
  -d '{"query":"mutation { saveTemplate(input: {id: \"bdxfkp5x2g\", name: \"runpod-worker-comfyui-olivia-rossi-minimax-h3__template__4454daa7\", imageName: \"<dockerhub-id>/worker-comfyui-h3:sulphur3\", containerDiskInGb: 64, volumeInGb: 0, dockerArgs: \"\", env: [], isServerless: true}) { id imageName } }"}'
```

驗證（出片即成功）：

```bash
node ~/worker-comfyui/skills/img2video-comfyui/scripts/generate.mjs \
  --image ~/worker-comfyui/test_resources/images/ComfyUI_00001_.png \
  --width 320 --height 320 --seconds 1.5 --steps 3 --json
```

也可以先用健康檢查確認映像裡有沒有模型：

```bash
curl -s "https://api.runpod.ai/v2/goinxymn1p7d1n/runsync" \
  -H "Authorization: Bearer $RUNPOD_API_KEY" -H "Content-Type: application/json" \
  -d '{"input":{"health_check":true}}' | jq '.output | {status, model_type, models}'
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

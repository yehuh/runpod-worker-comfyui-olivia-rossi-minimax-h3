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
| `imageName` | `yehuh/worker-comfyui-h3:light`（21 GB，權重不進映像） |
| `networkVolumeId` | `2t75au7k2l`（100 GB，`US-NE-1`，H3 權重常駐） |
| `dataCenterIds` | `["US-NE-1"]` ← **必須**，磁碟區不能跨資料中心 |
| `gpuIds` | `BLACKWELL_180`（B200 178 GB） |
| `containerDiskInGb` | `64` |
| workers | min 0 / max 3、idle 60s |

送 i2v workflow 會正常出片（2026-12-10 實測：39 frames、512x512、h264+aac、約 135 秒）。

**磁碟區目錄結構**（`src/extra_model_paths.yaml` 用 `base_path: /runpod-volume`）：

```
/runpod-volume/models/
├── diffusion_models/   Sulphur3_…_w6a8_….safetensors   （16.07 GB）
├── unet/               同上，一份 copy
├── text_encoders/      qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors（15.69 GB）
├── clip/               同上，一份 copy
├── vae/                兩個 VAE
└── embeddings/         10 個 minimaxh3_*
```

`diffusion_models/` 與 `text_encoders/` 這兩個目錄名**不會**自動生效：yaml 只有
`unet`/`clip` 這組 legacy key，所以同一份檔案要同時放在 `unet/` 與 `clip/`，
否則 health_check 的 `missing` 會列出它們，workflow 也會在 pre-flight 被擋。

**為什麼不用 RunPod 的 GitHub build**：builder 有 30 分鐘硬上限
（`Build exceeded maximum time limit of 1800 seconds`），而這個映像要下載 ~40 GB 權重
（16 GB 模型 + 15.7 GB Qwen3-VL + VAE + embeddings），一定超時；Docker Hub 上
`runpod/worker-comfyui` 也沒有 `-minimax-h3-sulphur3` tag。

**重建映像**（權重留在磁碟區，`SKIP_MODEL_DOWNLOAD=true`）：

```bash
DOCKERHUB_REPO=yehuh DOCKERHUB_IMG=worker-comfyui-h3 RELEASE_VERSION=light \
  docker buildx bake minimax-h3-sulphur3 --set '*.platform=linux/amd64' \
  --set '*.tags=yehuh/worker-comfyui-h3:light' \
  --set '*.args.MODEL_TYPE=minimax-h3-sulphur3' \
  --set '*.args.SKIP_MODEL_DOWNLOAD=true'
docker push yehuh/worker-comfyui-h3:light
```

`MODEL_TYPE` 不可用 `base`：`health_check` 回報的 `model_type` 來自這個環境變數，
pre-flight 要求它匹配 `sulphur3|minimax-h3`。映像更新後要把 `workersMax` 設 0 再拉回，
否則 worker 續用舊映像。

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

第一件事是**預檢**（換映像後再跑；退出碼 0 = 會出片、3 = 還不行）：

```bash
node ~/worker-comfyui/skills/img2video-comfyui/scripts/generate.mjs --preflight --json
```

它會送 `health_check` job，檢查 worker 有沒有回報 `model_type`、workflow 節點 1/3/4/5 的權重是否
都在清單上、GPU VRAM 是否 ≥ 40 GB。

驗證（出片即成功）：

```bash
node ~/worker-comfyui/skills/img2video-comfyui/scripts/generate.mjs \
  --image ~/worker-comfyui/test_resources/images/ComfyUI_00001_.png \
  --width 320 --height 320 --seconds 1.5 --steps 3 --json
```

（`health_check` 也可以用 `/run` + `/status/<id>` 手動看，**不要用 `/runsync`**：冷啟動會讓它先回
`IN_PROGRESS`。2026-12-09 實測：endpoint 打的 worker 對 `{"input":{"health_check":true}}` 回
`Missing 'workflow' parameter`，代表那台 worker 的 `handler.py` 是舊版、沒有 `health_check` 分支；
這種情況預檢一定失敗，換映像時要連 handler 一起更新。）

## 快速開始

```bash
S="$HOME/worker-comfyui/skills/img2video-comfyui/scripts/generate.mjs"
node "$S" --preflight --json        # 退出碼 0 才繼續
node "$S" \
  --image ./photo.png \
  --prompt "鏡頭緩慢推近，人物微笑，背景燈光流動" \
  --seconds 3 \
  --out ./videos/out.mp4
```

成功時 stdout 印出成品絕對路徑（`--json` 印 JSON），其餘進度走 stderr。
退出碼：`0` 成功、`1` 用法／API 錯誤、`2` job 失敗或逾時、`3` 預檢失敗。
記得每次改完映像或 template，都重跑一次 `--preflight` 再送生成 job。

## 參數

| 參數 | 說明 |
|---|---|
| `--image <file>` | 二選一（必要）。PNG / JPEG / WebP；也接受內容是 base64 或 `data:` URL 的 `.txt` |
| `--image-url <https url>` | 二選一（必要）。先下載到暫存檔再送 |
| `--prompt <text>` | 運鏡＋音效描述；模板預設一句通用運鏡。可用空行加 `Audio: ...` 描述聲音 |
| `--seconds <n>` | 換算成 24fps、對齊 `17k+5` 影格（5s→124、3s→73、1.5s→39）；沒給就沿用模板的 `length` |
| `--frames <n>` | 直接指定影格數（向上對齊到 `17k+5`），優先於 `--seconds` |
| `--width` / `--height` | 預設依原圖比例、約 768×448 面積，對齊 32 倍數；原生訓練解析度 1344×768 |
| `--steps <n>` | 預設 8（turbo 合併模型建議值；測試用 3–4 可更快） |
| `--seed <n>` | 預設隨機；`--json` 會回報實際 seed，可重現 |
| `--model <file>` | 覆寫節點 1 的 `unet_name`（預設用映像內建的 w6a8 檔） |
| `--endpoint <id>` | 預設 `goinxymn1p7d1n`（或環境變數 `RUNPOD_ENDPOINT_ID`） |
| `--workflow <file>` | 預設 `~/worker-comfyui/workflows/minimax_h3_sulphur3_i2v.json` |
| `--out <file>` | 輸出 mp4 路徑；預設 `videos/<時間>-<影格>f.mp4` |
| `--timeout <sec>` | 預設 1800（`--preflight` 預設 600） |
| `--preflight` | 只做預檢：endpoint health ＋ 模型清單 ＋ workflow 權重比對 |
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
| `401 no token provided` / `invalid api key` | 沒帶或帶錯 `Authorization: Bearer $RUNPOD_API_KEY`（401 是 **auth** 問題，不是 endpoint 不存在；shell 環境的 key 可能跟 `~/.dsh/.credentials.yaml` 不同） |
| `--preflight` 退出碼 3，health 沒有 `model_type` | endpoint 還跑 base 映像：換上自建 H3 映像（見上） |
| `job FAILED` + `error: "Missing 'workflow' parameter"`（連 `--preflight` 的 `{"input":{"health_check":true}}` 都這樣回） | worker 引用的 `handler.py` 比本 repo 舊（沒有 `health_check` 分支）。可能是 template 的 GitHub repo 指向了別的 commit，或 job 送到了未更新到的舊 worker；換映像時要一起確認 |
| `no output files` / `success_no_images` | workflow 沒有 `SaveVideo`，或輸出被當成圖片 |
| `preflight: ... not found in diffusion_models` | workflow 的 `unet_name` 跟映像內建權重不符（節點 1 / `--model`） |
| `IN_QUEUE` 很久、`health.workers.ready=0` | worker 起不來：GPU 規格或映像問題，先去 endpoint 的 Workers/Logs 看 |
| `job FAILED` + `out of memory` | GPU 記憶體不足：換 B200/H200/RTX PRO 6000，或設 `COMFY_DISABLE_CUDA_MALLOC=true` |
| dashboards 上 endpoint 顯示 `Waiting for build` | build 還在跑；`Users → Endpoint → Builds` 看進度 |

## 已知耗時

- 冷啟動：映像 ~40 GB，第一次拉映像 + 載入 15 GB 權重 + 15.7 GB 文字編碼器，數分鐘。
- 生成：B200 上 768×448、73 格、8 steps 約 1–3 分鐘（參考值：8 秒純生成＋每影格約 0.4 秒、每步約 0.15 秒）；
  H200 約 1.5 倍，RTX PRO 6000 約 2–3 倍。
- 預檢：有熱 worker 時約 5–20 秒；冷啟動要等映像拉完＋ComfyUI 起來。

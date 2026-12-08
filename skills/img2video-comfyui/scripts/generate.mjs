#!/usr/bin/env node
// Image → video against a worker-comfyui RunPod serverless endpoint
// (minimax-h3-sulphur3 image). Builds the request from the bundled i2v
// workflow, polls /status/<id>, downloads the mp4 from S3 or decodes the
// base64 payload the worker returns.
//
// Usage:
//   node generate.mjs --image photo.png [--prompt "..."] [--seconds 5] \
//        [--out ./videos/out.mp4] [--endpoint <id>] [--json]
//
// Exit codes: 0 success, 1 usage/API error, 2 job failed/timed out.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_ENDPOINT = process.env.RUNPOD_ENDPOINT_ID || "goinxymn1p7d1n";
const DEFAULT_WORKFLOW =
  process.env.I2V_WORKFLOW ||
  path.join(os.homedir(), "worker-comfyui/workflows/minimax_h3_sulphur3_i2v.json");

const USAGE = `usage: node generate.mjs --image <file> [options]

  --image <file>      input image (png/jpg/webp)
  --prompt <text>     optional motion/audio description
  --seconds <n>       clip length, default 5 (snapped to 17k+5 frames at 24fps)
  --width/--height    default 768x448 (multiples of 32, kept near the input aspect)
  --steps <n>         default 8 (turbo-fusion merge)
  --seed <n>          default random
  --endpoint <id>     RunPod endpoint id (default ${DEFAULT_ENDPOINT})
  --workflow <file>   API-format workflow (default ${DEFAULT_WORKFLOW})
  --out <file>        output mp4 path
  --timeout <sec>     overall wait, default 1800
  --json              machine-readable result on stdout
  --list              print endpoint/model info and exit
`;

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}

const log = (msg) => process.stderr.write(`[i2v] ${msg}\n`);
const die = (msg, code = 1) => {
  log(`error: ${msg}`);
  process.exit(code);
};

// ---------------------------------------------------------------------------
// input image
// ---------------------------------------------------------------------------
function mimeOf(file) {
  const ext = path.extname(file).toLowerCase();
  return ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "image/png";
}

function imageSize(buf, file) {
  // Minimal PNG / JPEG / WebP header parsing; only used to pick an aspect ratio.
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i < buf.length - 9) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    if (buf.toString("ascii", 12, 16) === "VP8X") {
      const w = 1 + buf.readUIntLE(24, 3);
      const h = 1 + buf.readUIntLE(27, 3);
      return { width: w, height: h };
    }
  }
  log(`could not read ${path.basename(file)} dimensions; assuming 1:1`);
  return { width: 1, height: 1 };
}

const round32 = (n) => Math.max(32, Math.round(n / 32) * 32);

function frameCount(seconds) {
  // H3 packs 17 frames per latent block plus 5 (`17k + 5`), at 24 fps.
  const want = Math.max(5, Math.round(seconds * 24));
  return want + ((5 - (want % 17)) % 17);
}

function buildWorkflow(template, image, opts) {
  const wf = JSON.parse(JSON.stringify(template));
  const cond = wf["7"].inputs;
  const noiseSeedNode = wf["8"]?.inputs;
  const sched = wf["9"]?.inputs;
  const unet = wf["1"]?.inputs?.unet_name;
  if (!cond || cond.class_type === undefined && !cond.prompt) die("workflow has no MiniMaxH3ImageToVideo node at id 7");

  const { width: iw, height: ih } = imageSize(image.bytes, image.file);
  const area = 768 * 448; // ~344k px, native short edge near 448-768
  const scale = Math.sqrt(area / (iw * ih));
  cond.width = round32(Number(opts.width ?? iw * scale));
  cond.height = round32(Number(opts.height ?? ih * scale));
  if (opts.width || opts.height) {
    cond.width = round32(Number(opts.width ?? cond.width));
    cond.height = round32(Number(opts.height ?? cond.height));
  }
  cond.length = Number(opts.length ?? frameCount(Number(opts.seconds ?? 5)));
  if (opts.prompt) cond.prompt = opts.prompt;
  cond.first_frame = ["6", 0];
  delete cond.last_frame;
  wf["6"].inputs.image = image.name;
  if (noiseSeedNode) noiseSeedNode.noise_seed = Number(opts.seed ?? Math.floor(Math.random() * 2 ** 50));
  if (opts.steps && sched) sched.steps = Number(opts.steps);
  if (opts.shiftVideo && wf["2"]) wf["2"].inputs.shift_video = Number(opts.shiftVideo);
  if (opts.shiftAudio && wf["2"]) wf["2"].inputs.shift_audio = Number(opts.shiftAudio);
  if (opts.model && wf["1"]) wf["1"].inputs.unet_name = opts.model;
  return { workflow: wf, unet };
}

// ---------------------------------------------------------------------------
// RunPod API
// ---------------------------------------------------------------------------
function apiKey() {
  if (process.env.RUNPOD_API_KEY) return process.env.RUNPOD_API_KEY;
  const creds = path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), ".credentials.yaml");
  try {
    const txt = fs.readFileSync(creds, "utf8");
    const m = txt.match(/RUNPOD_API_KEY\s*:\s*["']?([A-Za-z0-9_-]{20,})/);
    if (m) return m[1];
  } catch {}
  for (const rc of [".bashrc", ".profile", ".bash_profile", ".zshrc"]) {
    try {
      const txt = fs.readFileSync(path.join(os.homedir(), rc), "utf8");
      const m = txt.match(/RUNPOD_API_KEY\s*=\s*["']?([A-Za-z0-9_-]{20,})/);
      if (m) return m[1];
    } catch {}
  }
  die("no RUNPOD_API_KEY (env, ~/.dsh/.credentials.yaml or shell rc)");
}

async function runpod(endpoint, key, apiPath, init = {}) {
  const url = `https://api.runpod.ai/v2/${endpoint}/${apiPath}`;
  const res = await fetch(url, {
    ...init,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!res.ok) {
    die(`${init.method || "GET"} ${apiPath} → HTTP ${res.status}: ${JSON.stringify(body).slice(0, 500)}`);
  }
  return body;
}

async function poll(endpoint, key, id, timeoutSec) {
  const started = Date.now();
  let last = "";
  for (;;) {
    if (Date.now() - started > timeoutSec * 1000) die(`job ${id} timed out after ${timeoutSec}s`, 2);
    const s = await runpod(endpoint, key, `status/${id}`);
    const line = `${s.status}${s.inProgress ? " " + (typeof s.inProgress === "string" ? s.inProgress : JSON.stringify(s.inProgress).slice(0, 120)) : ""}`;
    if (line !== last) log(line), (last = line);
    if (s.status === "COMPLETED") return s;
    if (s.status === "FAILED" || s.status === "CANCELLED" || s.status === "TIMED_OUT") {
      log(JSON.stringify(s.output ?? s.error ?? s).slice(0, 2000));
      die(`job ${s.status}`, 2);
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
}

function collectFiles(output) {
  const files = [];
  for (const kind of ["videos", "images", "audio"]) {
    for (const item of output?.[kind] ?? []) files.push({ kind, ...item });
  }
  return files;
}

async function saveFile(item) {
  if (item.type === "s3_url" || /^https?:/.test(item.data)) {
    const res = await fetch(item.data);
    if (!res.ok) die(`download ${item.data} → HTTP ${res.status}`, 2);
    return Buffer.from(await res.arrayBuffer());
  }
  return Buffer.from(item.data, "base64");
}

async function main() {
  const key = apiKey();
  const endpoint = args.endpoint || DEFAULT_ENDPOINT;

  if (args.list) {
    const health = await runpod(endpoint, key, "health");
    const wf = JSON.parse(fs.readFileSync(args.workflow || DEFAULT_WORKFLOW, "utf8"));
    console.log(JSON.stringify({ endpoint, health, unet: wf["1"]?.inputs?.unet_name, workflow: args.workflow || DEFAULT_WORKFLOW }, null, 2));
    return;
  }

  if (!args.image) die("--image is required");
  const bytes = fs.readFileSync(args.image);
  const name = path.basename(args.image).replace(/[^\w.\-]/g, "_");
  const template = JSON.parse(fs.readFileSync(args.workflow || DEFAULT_WORKFLOW, "utf8"));
  const { workflow, unet } = buildWorkflow(template, { bytes, name, file: args.image }, args);
  log(`endpoint ${endpoint} · model ${unet}`);
  log(`${workflow["7"].inputs.width}x${workflow["7"].inputs.height}, ${workflow["7"].inputs.length} frames, ${workflow["9"]?.inputs?.steps ?? "?"} steps`);

  const payload = {
    input: {
      workflow,
      images: [{ name, image: bytes.toString("base64") }],
      ...(args.s3 ? { } : {}),
    },
  };
  const body = JSON.stringify(payload);
  log(`submitting (${(body.length / 1024).toFixed(0)} KiB)`);
  const job = await runpod(endpoint, key, "run", { method: "POST", body });
  log(`job ${job.id} ${job.status}`);
  const done = await poll(endpoint, key, job.id, Number(args.timeout || 1800));
  const files = collectFiles(done.output);
  if (!files.length) die(`no output files: ${JSON.stringify(done.output).slice(0, 800)}`, 2);

  const video = files.find((f) => f.kind === "videos") || files[0];
  const data = await saveFile(video);
  const out = args.out || path.join("videos", `${new Date().toISOString().replace(/[:.]/g, "-")}-${workflow["7"].inputs.length}f.mp4`);
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, data);
  log(`saved ${out} (${(data.length / 1e6).toFixed(2)} MB)`);

  if (args.json) {
    process.stdout.write(JSON.stringify({
      ok: true, endpoint, id: job.id, path: path.resolve(out), bytes: data.length,
      width: workflow["7"].inputs.width, height: workflow["7"].inputs.height,
      frames: workflow["7"].inputs.length, seed: workflow["8"]?.inputs?.noise_seed,
    }) + "\n");
  } else {
    process.stdout.write(`${path.resolve(out)}\n`);
  }
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") out.json = true;
    else if (a === "--list") out.list = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a.startsWith("--")) {
      const key = a.slice(2);
      const val = argv[i + 1];
      if (val === undefined || val.startsWith("--")) die(`missing value for ${a}`);
      out[key] = val;
      i++;
    } else die(`unexpected argument ${a}`);
  }
  return out;
}

main().catch((e) => die(e?.stack || String(e)));

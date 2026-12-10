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
//   node generate.mjs --preflight [--json]
//
// Exit codes: 0 success, 1 usage/API error, 2 job failed/timed out,
//             3 preflight failed (endpoint cannot produce a video).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_ENDPOINT = process.env.RUNPOD_ENDPOINT_ID || "goinxymn1p7d1n";
const DEFAULT_WORKFLOW =
  process.env.I2V_WORKFLOW ||
  path.join(os.homedir(), "worker-comfyui/workflows/minimax_h3_sulphur3_i2v.json");

const USAGE = `usage: node generate.mjs --image <file> [options]
       node generate.mjs --preflight [options]

  --image <file>      input image (png/jpg/webp, or .txt holding base64)
  --image-url <url>   input image downloaded from an http(s) URL
  --prompt <text>     optional motion/audio description (blank line + "Audio: ...")
  --seconds <n>       clip length, default 5 (snapped to 17k+5 frames at 24fps)
  --frames <n>        explicit frame count (snapped up to 17k+5)
  --width/--height    default 768x448 (multiples of 32, kept near the input aspect)
  --steps <n>         default 8 (turbo-fusion merge)
  --seed <n>          default random
  --endpoint <id>     RunPod endpoint id (default ${DEFAULT_ENDPOINT})
  --workflow <file>   API-format workflow (default ${DEFAULT_WORKFLOW})
  --out <file>        output mp4 path
  --timeout <sec>     overall wait, default 1800
  --preflight         check endpoint + model inventory, then exit (0 ok, 3 not ready)
  --json              machine-readable result on stdout
  --list              print endpoint/model info and exit
`;

const log = (msg) => process.stderr.write(`[i2v] ${msg}\n`);
const die = (msg, code = 1) => {
  log(`error: ${msg}`);
  process.exit(code);
};

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// input image
// ---------------------------------------------------------------------------
function mimeOf(file) {
  const ext = path.extname(file).toLowerCase();
  return ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "image/png";
}

// Reads the image, accepting a raw file, a `data:` URL saved as text, or a
// base64 blob saved as .txt (handy when a tool hands the image over as text).
function loadImage(file) {
  let bytes = fs.readFileSync(file);
  const head = bytes.toString("ascii", 0, 16);
  if (head.startsWith("data:") || /^[A-Za-z0-9+/=\s]+$/.test(bytes.toString("utf8", 0, Math.min(bytes.length, 4096)))) {
    const txt = bytes.toString("utf8").trim();
    bytes = Buffer.from(txt.replace(/^data:[^,]*,/, ""), "base64");
  }
  if (!bytes.length) die(`${file} is empty`);
  return bytes;
}

async function downloadImage(url) {
  const res = await fetch(url);
  if (!res.ok) die(`download ${url} → HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const ext = (new URL(url).pathname.match(/\.(png|jpe?g|webp)$/i) || [null, "png"])[1].toLowerCase();
  const file = path.join(os.tmpdir(), `i2v-${process.pid}-${Date.now()}.${ext}`);
  fs.writeFileSync(file, bytes);
  log(`downloaded ${url} (${(bytes.length / 1024).toFixed(0)} KiB)`);
  return { bytes, file, name: path.basename(new URL(url).pathname).replace(/[^\w.\-]/g, "_") || "input.png" };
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

function snapFrames(n) {
  // Snap any frame count up to the next 17k+5 value.
  const v = Math.max(5, Math.round(n));
  return v + ((5 - (v % 17)) % 17);
}

function buildWorkflow(template, image, opts) {
  const wf = JSON.parse(JSON.stringify(template));
  const cond = wf["7"]?.inputs;
  const noiseSeedNode = wf["8"]?.inputs;
  const sched = wf["9"]?.inputs;
  const unet = wf["1"]?.inputs?.unet_name;
  if (!cond || cond.prompt === undefined) die("workflow has no MiniMaxH3ImageToVideo node at id 7");

  const { width: iw, height: ih } = imageSize(image.bytes, image.file);
  const area = 768 * 448; // ~344k px, native short edge near 448-768
  const scale = Math.sqrt(area / (iw * ih));
  cond.width = opts.width !== undefined ? round32(Number(opts.width)) : round32(iw * scale);
  cond.height = opts.height !== undefined ? round32(Number(opts.height)) : round32(ih * scale);
  if (opts.frames !== undefined) cond.length = snapFrames(Number(opts.frames));
  else if (opts.seconds !== undefined) cond.length = frameCount(Number(opts.seconds));
  else cond.length = snapFrames(Number(cond.length ?? 73));
  if (opts.prompt) cond.prompt = opts.prompt;
  cond.first_frame = ["6", 0];
  delete cond.last_frame;
  wf["6"].inputs.image = image.name;
  if (noiseSeedNode) noiseSeedNode.noise_seed = Number(opts.seed ?? Math.floor(Math.random() * 2 ** 50));
  if (opts.steps && sched) sched.steps = Number(opts.steps);
  if (opts["shift-video"] && wf["2"]) wf["2"].inputs.shift_video = Number(opts["shift-video"]);
  if (opts["shift-audio"] && wf["2"]) wf["2"].inputs.shift_audio = Number(opts["shift-audio"]);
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

async function poll(endpoint, key, id, timeoutSec, probe) {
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
      // A worker that rejects even the health probe is still worth a report.
      if (probe === "health_check") {
        return { ...s, output: s.output ?? { status: "unusable", error: String(s.error ?? "") } };
      }
      die(`job ${s.status}`, 2);
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
}

// Ask the worker to report its model inventory. The H3 image's handler answers
// `model_type` / `weight_variant` / `models`; a base worker-comfyui image drops
// those fields, and a workflow referring to H3 weights then fails pre-flight.
async function preflight(endpoint, key) {
  const template = JSON.parse(fs.readFileSync(args.workflow || DEFAULT_WORKFLOW, "utf8"));
  const wanted = {
    diffusion_models: template["1"]?.inputs?.unet_name,
    text_encoders: template["3"]?.inputs?.clip_name,
    vae: [template["4"]?.inputs?.vae_name, template["5"]?.inputs?.vae_name].filter(Boolean),
  };
  const health = await runpod(endpoint, key, "health");
  log(`workers: ${health.workers?.ready ?? "?"} ready, ${health.workers?.inQueue ?? 0} in queue`);
  const job = await runpod(endpoint, key, "run", {
    method: "POST",
    body: JSON.stringify({ input: { health_check: true } }),
  });
  const done = await poll(endpoint, key, job.id, Number(args.timeout || 600), "health_check");
  const out = done.output || {};
  const problems = [];
  if (out.status !== "ready") problems.push(`worker reports ${out.status ?? "no status"}: ${typeof out === "string" ? out : out.error ?? ""}`.trim());
  if (!out.model_type) {
    problems.push("health_check has no model_type/weight_variant: this worker is not the minimax-h3-sulphur3 image");
  } else if (!/sulphur3|minimax-h3/i.test(String(out.model_type))) {
    problems.push(`MODEL_TYPE is '${out.model_type}', not minimax-h3-sulphur3`);
  }
  const available = out.models || {};
  if (!Object.keys(available).length) problems.push("worker reports no model inventory (base image)");
  const missing = [];
  for (const [kind, names] of Object.entries(wanted)) {
    for (const name of [names].flat().filter(Boolean)) {
      if (!(available[kind] || []).includes(name)) missing.push(`${kind}/${name}`);
    }
  }
  if (missing.length) problems.push(`missing weights: ${missing.join(", ")}`);
  const gpus = (out.comfyui?.devices || []).map((d) => d.name);
  const vram = (out.comfyui?.devices || []).map((d) => Math.round((d.vram_total || 0) / 2 ** 30));
  if (vram.length && Math.max(...vram) < 40) problems.push(`GPU has ${Math.max(...vram)} GB VRAM; H3 needs ~80 GB`);

  const report = {
    ok: problems.length === 0,
    endpoint,
    model_type: out.model_type ?? null,
    weight_variant: out.weight_variant ?? null,
    gpus,
    vram_gb: vram,
    comfyui_version: out.comfyui?.system?.comfyui_version ?? null,
    torch_version: out.comfyui?.system?.pytorch_version ?? null,
    models: available,
    missing,
    problems,
  };
  if (report.ok) log("preflight ok: endpoint runs the minimax-h3-sulphur3 image with all workflow weights");
  else for (const p of problems) log(`preflight: ${p}`);
  return report;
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

  if (args.preflight) {
    const report = await preflight(endpoint, key);
    if (args.json) process.stdout.write(JSON.stringify(report) + "\n");
    process.exit(report.ok ? 0 : 3);
  }

  if (args.image && args["image-url"]) die("use --image or --image-url, not both");
  const image = args["image-url"]
    ? await downloadImage(args["image-url"])
    : args.image
      ? { bytes: loadImage(args.image), file: args.image, name: path.basename(args.image).replace(/[^\w.\-]/g, "_") }
      : die("--image (or --image-url) is required");
  const template = JSON.parse(fs.readFileSync(args.workflow || DEFAULT_WORKFLOW, "utf8"));
  const { workflow, unet } = buildWorkflow(template, image, args);
  log(`endpoint ${endpoint} · model ${unet}`);
  log(`${workflow["7"].inputs.width}x${workflow["7"].inputs.height}, ${workflow["7"].inputs.length} frames, ${workflow["9"]?.inputs?.steps ?? "?"} steps`);

  const payload = {
    input: {
      workflow,
      images: [{ name: image.name, image: image.bytes.toString("base64") }],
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
      frames: workflow["7"].inputs.length, seconds: +(workflow["7"].inputs.length / 24).toFixed(2),
      seed: workflow["8"]?.inputs?.noise_seed, execution_ms: done.executionTime ?? null,
    }) + "\n");
  } else {
    process.stdout.write(`${path.resolve(out)}\n`);
  }
}

function parseArgs(argv) {
  const out = {};
  const flags = new Set(["json", "list", "preflight", "help", "h"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (flags.has(a.replace(/^--?/, "")) || a === "-h") out[a.replace(/^--?/, "")] = true;
    else if (a.startsWith("--")) {
      const key = a.slice(2);
      const val = argv[i + 1];
      if (val === undefined || (val.startsWith("--") && !/^-?\d/.test(val))) die(`missing value for ${a}`);
      out[key] = val;
      i++;
    } else die(`unexpected argument ${a}`);
  }
  if (out.h === true) out.help = true;
  return out;
}

main().catch((e) => die(e?.stack || String(e)));

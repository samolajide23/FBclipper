/**
 * YouTube download service and temporary FFmpeg clip worker.
 *
 * Runs yt-dlp in a container (it needs a filesystem and a minute of runtime,
 * neither of which a serverless function has), then uploads the result to R2.
 * The web app polls GET /job/:id and reads the finished file from the public URL.
 *
 *   POST /download  { url }  -> { jobId }
 *   GET  /job/:id            -> { status, percent, title, duration, publicUrl, error }
 *   GET  /health             -> { ok, ytdlp }
 *
 * Env: R2_ACCOUNT_ID, R2_BUCKET_NAME, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
 *      R2_PUBLIC_BASE_URL, DOWNLOADER_TOKEN, CLIP_APP_ORIGINS, PORT, YTDLP_BIN.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import dotenv from "dotenv";
import {
  cleanupClipWorkerSessions,
  handleClipSession,
  handleClipWorkerRequest,
} from "./clip-worker.mjs";

dotenv.config();

const port = Number(process.env.PORT ?? 9000);
const token = process.env.DOWNLOADER_TOKEN ?? "";
// May carry arguments, e.g. YTDLP_BIN="python -m yt_dlp" on a machine without
// a yt-dlp shim on PATH.
const [ytdlpBin, ...ytdlpBinArgs] = (process.env.YTDLP_BIN ?? "yt-dlp")
  .split(/\s+/)
  .filter(Boolean);
// yt-dlp hands YouTube's player challenges to a JavaScript runtime and only
// Deno is enabled by default. This image ships Node, which must be named.
const jsRuntime = process.env.YTDLP_JS_RUNTIME ?? "node";
// Escape hatch for tuning the extractor without a rebuild, e.g.
// YTDLP_EXTRA_ARGS='--extractor-args "youtube:player_client=tv"'.
const extraArgs = splitArgs(process.env.YTDLP_EXTRA_ARGS ?? "");
const fallbackClientProfiles = (process.env.YTDLP_CLIENT_PROFILES ?? "web_embedded,default|player_skip=webpage,configs;android_vr,web_embedded;ios,web_safari;tv_simply")
  .split(";")
  .map((profile) => {
    const [clients, ...extractorOptions] = profile.trim().split("|");
    return { clients, extractorOptions };
  })
  .filter((profile) => profile.clients);
const bucket = process.env.R2_BUCKET_NAME ?? "";
const publicBase = (process.env.R2_PUBLIC_BASE_URL ?? "").replace(/\/+$/, "");

const r2 = new S3Client({
  region: "auto",
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID ?? "",
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? "",
  },
});

const YOUTUBE_URL = /^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i;
const JOB_TTL_MS = 60 * 60 * 1000;
const MAX_RUNTIME_MS = 15 * 60 * 1000;

/** @type {Map<string, {status: string, percent: number, title: string|null, duration: number|null, publicUrl: string|null, error: string|null, log: string|null, startedAt: number}>} */
const jobs = new Map();

// One download at a time: yt-dlp is CPU and bandwidth hungry, and this is a
// single-user tool, so a queue is friendlier than parallel streams.
let queue = Promise.resolve();

/** Splits an env string into argv, honouring single and double quotes. */
function splitArgs(input) {
  const out = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = pattern.exec(input))) {
    out.push(match[1] ?? match[2] ?? match[3]);
  }
  return out;
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new Error("Body too large");
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

function download(id, url, dir) {
  const job = jobs.get(id);

  const baseArgs = [
    "--no-playlist",
    "--newline",
    "--no-warnings",
    "--force-ipv4",
    "--write-info-json",
    // H.264 + AAC mp4 only: ffmpeg.wasm in the browser cannot decode VP9/AV1.
    "-f",
    "bv*[ext=mp4][vcodec^=avc1][height<=720]+ba[ext=m4a]/b[ext=mp4]/b",
    "--merge-output-format",
    "mp4",
    ...(jsRuntime ? ["--js-runtimes", jsRuntime] : []),
    "--remote-components",
    "ejs:github",
    ...extraArgs,
    "-o",
    join(dir, "video.%(ext)s"),
  ];

  const profiles = [null, ...fallbackClientProfiles];
  const deadline = Date.now() + MAX_RUNTIME_MS;
  const failures = [];

  return (async () => {
    for (const [index, profile] of profiles.entries()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      if (index > 0) job.percent = 0;

      try {
        await runYtDlpAttempt({
          job,
          args: [
            ...baseArgs,
            ...(profile
              ? [
                  "--extractor-args",
                  `youtube:player_client=${profile.clients}`,
                  ...profile.extractorOptions.flatMap((option) => ["--extractor-args", `youtube:${option}`]),
                ]
              : []),
            "--",
            url,
          ],
          timeoutMs: remaining,
        });
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`${profile?.clients ?? "default"}: ${message}`);
        const hasFallback = index < profiles.length - 1;
        if (!hasFallback || !shouldRetryWithAnotherClient(message)) throw error;
        job.log = `YouTube player retry (${profile?.clients ?? "default"} failed): ${message}`.slice(-1200);
      }
    }

    throw new Error(failures.at(-1) ?? "yt-dlp timed out.");
  })();
}

function runYtDlpAttempt({ job, args, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(ytdlpBin, [...ytdlpBinArgs, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let lastPercent = 0;
    let secondStream = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      for (const line of chunk.split(/\r?\n/)) {
        const match = /\[download\]\s+(\d+(?:\.\d+)?)%/.exec(line);
        if (!match) continue;
        const percent = Number(match[1]);
        // Merged downloads restart at 0% for the audio pass.
        if (percent < lastPercent - 5) secondStream = true;
        lastPercent = percent;
        job.percent = secondStream
          ? Math.min(96, Math.round(80 + percent * 0.16))
          : Math.min(80, Math.round(percent * 0.8));
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
      job.log = stderr.slice(-1200);
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`Could not start ${ytdlpBin}: ${error.message}`));
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else if (timedOut) reject(new Error("The YouTube download timed out."));
      else reject(new Error(firstUsefulLine(stderr) ?? `yt-dlp exited with code ${code}`));
    });
  });
}

function shouldRetryWithAnotherClient(message) {
  return /player response|no formats|page needs to be reloaded|HTTP Error 403/i.test(message);
}

function firstUsefulLine(output) {
  const line = output
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry && !entry.startsWith("["))
    .pop();
  if (line) return line;
  const anyLine = output.trim().split(/\r?\n/).pop();
  return anyLine ? anyLine.trim() : null;
}

async function runJob(id, url) {
  const job = jobs.get(id);
  const dir = await mkdtemp(join(tmpdir(), "ytdl-"));

  try {
    job.status = "downloading";
    await download(id, url, dir);

    job.status = "uploading";
    job.percent = 97;

    const info = JSON.parse(await readFile(join(dir, "video.info.json"), "utf8"));
    job.title = typeof info.title === "string" ? info.title : null;
    job.duration = Number.isFinite(info.duration) ? info.duration : null;

    const key = `sources/download-${id}.mp4`;
    await r2.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: createReadStream(join(dir, "video.mp4")),
        ContentType: "video/mp4",
      }),
    );

    job.publicUrl = `${publicBase}/${key}`;
    job.percent = 100;
    job.status = "ready";
  } catch (error) {
    job.status = "error";
    job.error = String(error instanceof Error ? error.message : error).slice(0, 300);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function authorized(req) {
  if (!token) return true;
  return req.headers.authorization === `Bearer ${token}`;
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, {
      ok: true,
      ytdlp: ytdlpBin,
      ffmpeg: process.env.FFMPEG_PATH ?? "ffmpeg",
      queued: jobs.size,
    });
    return;
  }

  if (url.pathname.startsWith("/clip/session/")) {
    void handleClipWorkerRequest(req, res, url).catch((error) => {
      console.error("Clip worker request failed:", error instanceof Error ? error.message : error);
      if (!res.headersSent) sendJson(res, 500, { error: "Unexpected clip-worker error." });
    });
    return;
  }

  if (!authorized(req)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return;
  }

  if (req.method === "POST" && url.pathname === "/clip/session") {
    void handleClipSession(req, res).catch((error) => {
      console.error("Could not create clip-worker session:", error instanceof Error ? error.message : error);
      if (!res.headersSent) sendJson(res, 500, { error: "Could not start the clip worker." });
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/download") {
    void readJson(req)
      .then((body) => {
        const target = typeof body.url === "string" ? body.url.trim() : "";
        if (!YOUTUBE_URL.test(target)) {
          sendJson(res, 400, { error: "That isn't a YouTube link." });
          return;
        }

        const jobId = randomUUID();
        const now = Date.now();
        for (const [key, value] of jobs) {
          if (now - value.startedAt > JOB_TTL_MS) jobs.delete(key);
        }

        jobs.set(jobId, {
          status: "queued",
          percent: 0,
          title: null,
          duration: null,
          publicUrl: null,
          error: null,
          log: null,
          startedAt: now,
        });

        queue = queue.then(() => runJob(jobId, target)).catch(() => {});
        sendJson(res, 202, { jobId });
      })
      .catch(() => sendJson(res, 400, { error: "Bad request." }));
    return;
  }

  if (req.method === "GET" && url.pathname.startsWith("/job/")) {
    const job = jobs.get(url.pathname.slice("/job/".length));
    if (!job) {
      sendJson(res, 404, { error: "Unknown job." });
      return;
    }
    sendJson(res, 200, {
      status: job.status,
      percent: job.percent,
      title: job.title,
      duration: job.duration,
      publicUrl: job.publicUrl,
      error: job.error,
      log: job.log,
    });
    return;
  }

  sendJson(res, 404, { error: "Not found." });
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Downloader listening on :${port}`);
});
server.requestTimeout = 15 * 60 * 1000;

server.on("close", () => {
  void cleanupClipWorkerSessions().catch((error) => {
    console.error("Could not clean up clip-worker sessions:", error instanceof Error ? error.message : error);
  });
});

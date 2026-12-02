import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";

const MAX_SOURCE_BYTES = 500 * 1024 * 1024;
const MAX_TITLE_OVERLAY_BYTES = 1024 * 1024;
const MAX_CLIP_SECONDS = 600;
const MAX_CLIPS = 100;
const MAX_ACTIVE_SESSIONS = 4;
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_FFMPEG_RUNTIME_MS = 20 * 60 * 1000;
const OUTPUT_WIDTH = 720;
const OUTPUT_HEIGHT = 1280;
const clipSessions = new Map();

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function setCors(req, res) {
  const origin = req.headers.origin;
  const allowedOrigins = [
    "https://fbclipper.vercel.app",
    ...(process.env.CLIP_APP_ORIGINS ?? "")
      .split(",")
      .map((entry) => entry.trim().replace(/\/+$/, ""))
      .filter(Boolean),
  ];
  if (typeof origin !== "string" || !allowedOrigins.includes(origin.replace(/\/+$/, ""))) {
    return false;
  }
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "OPTIONS, PUT, POST, DELETE");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Access-Control-Expose-Headers", "X-Clip-Session-Expired");
  res.setHeader("Access-Control-Max-Age", "600");
  res.setHeader("Vary", "Origin");
  return true;
}

function isSessionTokenValid(req, session) {
  const authorization = req.headers.authorization ?? "";
  const provided = Buffer.from(
    authorization.startsWith("Bearer ") ? authorization.slice(7) : "",
  );
  const expected = Buffer.from(session.token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new Error("Request body too large.");
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Request body is invalid.");
  }
  return value;
}

async function deleteClipSession(id) {
  const session = clipSessions.get(id);
  if (!session) return;
  clipSessions.delete(id);
  clearTimeout(session.cleanupTimer);
  await rm(session.directory, { recursive: true, force: true });
}

export async function handleClipSession(req, res) {
  let body;
  try {
    body = await readJson(req);
  } catch {
    sendJson(res, 400, { error: "The clip-worker session request is invalid." });
    return;
  }

  const expectedCuts = Number(body.expectedCuts);
  if (!Number.isInteger(expectedCuts) || expectedCuts < 1 || expectedCuts > MAX_CLIPS) {
    sendJson(res, 400, { error: "The number of clips is invalid." });
    return;
  }
  if (clipSessions.size >= MAX_ACTIVE_SESSIONS) {
    sendJson(res, 429, { error: "The clip worker is busy. Try again in a few minutes." });
    return;
  }

  const id = randomUUID();
  const directory = await mkdtemp(join(tmpdir(), "fbclipper-clip-"));
  const cleanupTimer = setTimeout(() => {
    void deleteClipSession(id).catch((error) => {
      console.error("Clip session cleanup failed:", error);
    });
  }, SESSION_TTL_MS);
  cleanupTimer.unref();
  clipSessions.set(id, {
    token: randomBytes(32).toString("hex"),
    directory,
    sourcePath: join(directory, "source.mp4"),
    expectedCuts,
    completedCuts: 0,
    uploaded: false,
    cutting: false,
    cleanupTimer,
  });
  sendJson(res, 201, { sessionId: id, sessionToken: clipSessions.get(id).token });
}

export async function handleClipWorkerRequest(req, res, url) {
  const sourceMatch = /^\/clip\/session\/([a-f0-9-]{36})\/source$/i.exec(url.pathname);
  const cutMatch = /^\/clip\/session\/([a-f0-9-]{36})\/cut$/i.exec(url.pathname);
  const deleteMatch = /^\/clip\/session\/([a-f0-9-]{36})$/i.exec(url.pathname);
  const match = sourceMatch ?? cutMatch ?? deleteMatch;
  if (!match) return false;

  if (!setCors(req, res)) {
    sendJson(res, 403, { error: "This app origin is not allowed to use the clip worker." });
    return true;
  }
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.end();
    return true;
  }

  const session = clipSessions.get(match[1]);
  if (!session || !isSessionTokenValid(req, session)) {
    sendJson(res, 404, { error: "The clip-worker session expired. Start the clip again." });
    return true;
  }

  if (sourceMatch && req.method === "PUT") {
    await receiveSource(req, res, match[1], session);
    return true;
  }
  if (cutMatch && req.method === "POST") {
    await cutClip(req, res, match[1], session);
    return true;
  }
  if (deleteMatch && req.method === "DELETE") {
    await deleteClipSession(match[1]);
    sendJson(res, 200, { deleted: true });
    return true;
  }

  sendJson(res, 405, { error: "Method not allowed." });
  return true;
}

async function receiveSource(req, res, id, session) {
  if (session.uploaded) {
    sendJson(res, 409, { error: "The source video is already uploaded." });
    return;
  }
  const declaredBytes = Number(req.headers["content-length"] ?? 0);
  if (declaredBytes > MAX_SOURCE_BYTES) {
    await deleteClipSession(id);
    sendJson(res, 413, { error: "The source video is larger than 500 MB." });
    return;
  }

  let receivedBytes = 0;
  const sizeLimit = new Transform({
    transform(chunk, _encoding, callback) {
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_SOURCE_BYTES) {
        callback(new Error("The source video is larger than 500 MB."));
      } else {
        callback(null, chunk);
      }
    },
  });

  try {
    await pipeline(req, sizeLimit, createWriteStream(session.sourcePath, { flags: "wx" }));
    if (receivedBytes === 0) throw new Error("The source video is empty.");
    session.uploaded = true;
    sendJson(res, 201, { uploaded: true });
  } catch (error) {
    await deleteClipSession(id);
    const tooLarge = error instanceof Error && error.message.includes("500 MB");
    sendJson(res, tooLarge ? 413 : 400, {
      error: tooLarge ? "The source video is larger than 500 MB." : "The source upload was interrupted.",
    });
  }
}

async function cutClip(req, res, id, session) {
  if (!session.uploaded) {
    sendJson(res, 409, { error: "Upload the source video before cutting a clip." });
    return;
  }
  if (session.cutting) {
    sendJson(res, 409, { error: "This source is already being cut." });
    return;
  }

  let body;
  try {
    body = await readJson(req);
  } catch {
    sendJson(res, 400, { error: "The clip request is invalid." });
    return;
  }

  const start = Number(body.start);
  const end = Number(body.end);
  const sourceWidth = Number(body.sourceWidth);
  const sourceHeight = Number(body.sourceHeight);
  const title = typeof body.title === "string" ? body.title.replace(/\s+/g, " ").trim() : "";
  const titleOverlay = body.titleOverlayPng === undefined
    ? null
    : decodeTitleOverlay(body.titleOverlayPng);
  if (body.titleOverlayPng !== undefined && !titleOverlay) {
    sendJson(res, 400, { error: "The title overlay is invalid." });
    return;
  }
  const partIndex = Number(body.partIndex);
  const partCount = Number(body.partCount);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end - start > MAX_CLIP_SECONDS) {
    sendJson(res, 400, { error: "The clip timing is invalid." });
    return;
  }
  if (
    !Number.isInteger(sourceWidth) || !Number.isInteger(sourceHeight)
    || sourceWidth < 1 || sourceHeight < 1 || sourceWidth > 16384 || sourceHeight > 16384
  ) {
    sendJson(res, 400, { error: "The source video dimensions are invalid." });
    return;
  }
  if (title.length > 200) {
    sendJson(res, 400, { error: "Keep the clip title to 200 characters or fewer." });
    return;
  }
  if (
    !Number.isInteger(partIndex) || !Number.isInteger(partCount)
    || partIndex < 1 || partCount < partIndex || partCount > MAX_CLIPS
  ) {
    sendJson(res, 400, { error: "The clip part number is invalid." });
    return;
  }

  const fontPath = titleOverlay ? null : findFontPath();
  if (!titleOverlay && !fontPath) {
    sendJson(res, 503, { error: "The clip worker does not have a bold font installed." });
    return;
  }

  session.cutting = true;
  const outputPath = join(session.directory, `clip-${randomUUID()}.mp4`);
  const titleLines = titleOverlay
    ? { lines: [] }
    : calculateTitleLayout(title, OUTPUT_WIDTH, OUTPUT_HEIGHT, sourceWidth, sourceHeight, true);
  const partLabel = `PART ${partIndex}/${partCount}`;
  const partPath = titleOverlay ? null : join(session.directory, `part-${randomUUID()}.txt`);
  const titlePaths = titleLines.lines.map(() => join(session.directory, `title-${randomUUID()}.txt`));
  const titleOverlayPath = titleOverlay ? join(session.directory, `title-overlay-${randomUUID()}.png`) : null;

  try {
    if (titleOverlay && titleOverlayPath) {
      await writeFile(titleOverlayPath, titleOverlay, { flag: "wx" });
    }
    if (partPath) {
      await writeFile(partPath, partLabel, { encoding: "utf8", flag: "wx" });
    }
    for (let index = 0; index < titleLines.lines.length; index += 1) {
      await writeFile(titlePaths[index], titleLines.lines[index], { encoding: "utf8", flag: "wx" });
    }

    await runFfmpeg(process.env.FFMPEG_PATH ?? "ffmpeg", createCutArgs(
      session.sourcePath,
      outputPath,
      start,
      end,
      titleLines,
      partPath,
      titlePaths,
      fontPath,
      titleOverlayPath,
    ));

    const output = await stat(outputPath);
    if (output.size === 0) throw new Error("FFmpeg produced an empty clip.");
    res.writeHead(200, {
      "Content-Type": "video/mp4",
      "Content-Length": output.size,
      "Cache-Control": "no-store",
      "X-Clip-Session-Expired": session.completedCuts + 1 >= session.expectedCuts ? "true" : "false",
    });
    await pipeline(createReadStream(outputPath), res);
    session.completedCuts += 1;
    if (session.completedCuts >= session.expectedCuts) {
      await deleteClipSession(id);
    }
  } catch (error) {
    if (!res.headersSent) {
      const detail = error instanceof Error ? error.message : "Unknown FFmpeg error.";
      const unavailable = /spawn .*ENOENT|not found/i.test(detail);
      sendJson(res, unavailable ? 503 : 422, {
        error: unavailable
          ? "FFmpeg is not installed on the clip worker."
          : `The clip worker could not create the clip: ${detail.slice(-240)}`,
      });
    }
    console.error("Remote clip cut failed:", error instanceof Error ? error.message : error);
  } finally {
    session.cutting = false;
    await rm(outputPath, { force: true });
    await Promise.all([
      ...(partPath ? [rm(partPath, { force: true })] : []),
      ...(titleOverlayPath ? [rm(titleOverlayPath, { force: true })] : []),
      ...titlePaths.map((path) => rm(path, { force: true })),
    ]);
  }
  return;
}

function findFontPath() {
  const candidates = [
    process.env.FFMPEG_FONT_PATH,
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf",
  ];
  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? null;
}

function wrapTitle(title, width, fontSize) {
  const maxCharacters = Math.max(1, Math.floor(width / (fontSize * 0.65)));
  const lines = [];
  let line = "";
  for (const originalWord of title.toUpperCase().split(/\s+/).filter(Boolean)) {
    let word = Array.from(originalWord);
    while (word.length > 0) {
      const text = word.join("");
      const candidate = line ? `${line} ${text}` : text;
      if (Array.from(candidate).length <= maxCharacters) {
        line = candidate;
        break;
      }
      if (line) {
        lines.push(line);
        line = "";
      } else {
        lines.push(word.splice(0, maxCharacters).join(""));
      }
    }
  }
  if (line) lines.push(line);
  return lines;
}

function calculateTitleLayout(title, width, height, sourceWidth, sourceHeight, hasPartLabel) {
  const scale = Math.min(width / sourceWidth, height / sourceHeight);
  const videoHeight = sourceHeight * scale;
  const top = (height - videoHeight) / 2;
  const bottom = top + videoHeight;
  const gap = height * 0.02;
  const topInset = height * 0.025;
  const availableTitleHeight = top > topInset + gap ? top - topInset - gap : height * 0.18;
  let titleFontSize = Math.round(width * 0.065);
  let lines = title ? wrapTitle(title, width, titleFontSize) : [];
  while (lines.length * titleFontSize * 1.12 > availableTitleHeight && titleFontSize > width * 0.025) {
    titleFontSize -= 1;
    lines = wrapTitle(title, width, titleFontSize);
  }
  const titleHeight = lines.length * titleFontSize * 1.12;
  const titleTop = lines.length > 0
    ? Math.max(topInset, top > topInset + gap ? top - gap - titleHeight : topInset)
    : topInset;
  const partFontSize = Math.round(width * 0.032);
  const partTop = Math.min(bottom + gap, height - topInset - partFontSize);
  return {
    lines,
    titleFontSize,
    titleTop,
    partTop,
    topBandHeight: lines.length > 0 ? Math.max(top, titleTop + titleHeight + gap) : top,
    bottomBandTop: hasPartLabel ? Math.min(bottom, Math.max(0, partTop - gap)) : bottom,
  };
}

function escapeFilterPath(path) {
  return path
    .replace(/\\/g, "/")
    .replace(/:/g, "\\:")
    .replace(/'/g, "'\\''")
    .replace(/,/g, "\\,");
}

function createCutArgs(sourcePath, outputPath, start, end, layout, partPath, titlePaths, fontPath, titleOverlayPath) {
  if (titleOverlayPath) {
    return [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
      "-ss", start.toFixed(3), "-i", sourcePath,
      "-loop", "1", "-framerate", "30", "-i", titleOverlayPath,
      "-t", (end - start).toFixed(3),
      "-map", "[outv]", "-map", "0:a:0?",
      "-filter_complex",
      `[0:v]scale=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT}:force_original_aspect_ratio=decrease,pad=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT}:(ow-iw)/2:(oh-ih)/2:black,fps=30,setsar=1,format=yuv420p[base];[1:v]scale=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT},format=rgba[title];[base][title]overlay=0:0:shortest=1,format=yuv420p[outv]`,
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20",
      "-c:a", "copy", "-movflags", "+faststart",
      outputPath,
    ];
  }

  const filters = [
    `scale=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT}:force_original_aspect_ratio=decrease`,
    `pad=${OUTPUT_WIDTH}:${OUTPUT_HEIGHT}:(ow-iw)/2:(oh-ih)/2:black`,
    "fps=30",
    "setsar=1",
    "format=yuv420p",
    `drawbox=x=0:y=0:w=iw:h=${Math.round(layout.topBandHeight)}:color=0x050914@0.88:t=fill`,
    `drawbox=x=0:y=${Math.round(layout.bottomBandTop)}:w=iw:h=${Math.round(OUTPUT_HEIGHT - layout.bottomBandTop)}:color=0x050914@0.88:t=fill`,
    `drawtext=fontfile='${escapeFilterPath(fontPath)}':textfile='${escapeFilterPath(partPath)}':fontcolor=0xf4cc68:fontsize=${Math.round(OUTPUT_WIDTH * 0.032)}:x=(w-text_w)/2:y=${Math.round(layout.partTop)}:shadowcolor=black@0.8:shadowx=0:shadowy=2`,
    ...titlePaths.map((path, index) =>
      `drawtext=fontfile='${escapeFilterPath(fontPath)}':textfile='${escapeFilterPath(path)}':fontcolor=${index === 0 ? "white" : "0xf4cc68"}:fontsize=${layout.titleFontSize}:x=(w-text_w)/2:y=${Math.round(layout.titleTop + index * layout.titleFontSize * 1.12)}:borderw=1:bordercolor=black@0.45:shadowcolor=black@0.8:shadowx=0:shadowy=2`,
    ),
  ];
  return [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
    "-ss", start.toFixed(3), "-i", sourcePath,
    "-t", (end - start).toFixed(3),
    "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", filters.join(","),
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20",
    "-c:a", "copy", "-movflags", "+faststart",
    outputPath,
  ];
}

function decodeTitleOverlay(value) {
  if (typeof value !== "string") return null;
  const match = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return null;
  const base64 = match[1];
  const image = Buffer.from(base64, "base64");
  if (
    image.length < 24
    || image.length > MAX_TITLE_OVERLAY_BYTES
    || image.toString("base64") !== base64
    || !image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    || image.readUInt32BE(16) !== 1080
    || image.readUInt32BE(20) !== 1920
  ) return null;
  return image;
}

function runFfmpeg(executable, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, MAX_FFMPEG_RUNTIME_MS);
    timer.unref();
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else if (timedOut) reject(new Error("FFmpeg timed out while creating the clip."));
      else reject(new Error(stderr.trim() || `FFmpeg exited with code ${code}.`));
    });
  });
}

export async function cleanupClipWorkerSessions() {
  await Promise.all([...clipSessions.keys()].map((id) => deleteClipSession(id)));
}

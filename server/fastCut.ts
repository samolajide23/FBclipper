import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { sendJson } from "./core.js";

const MAX_SOURCE_BYTES = 500 * 1024 * 1024;
const MAX_TITLE_OVERLAY_BYTES = 1024 * 1024;
const SOURCE_TTL_MS = 30 * 60 * 1000;
const SOFTWARE_WIDTH = 720;
const SOFTWARE_HEIGHT = 1280;
const HARDWARE_WIDTH = 1080;
const HARDWARE_HEIGHT = 1920;

type HardwareEncoder = "h264_qsv" | "h264_nvenc" | "h264_amf";

let hardwareEncoderPromise: Promise<HardwareEncoder | null> | null = null;

interface LocalSource {
  directory: string;
  path: string;
  cleanupTimer: ReturnType<typeof setTimeout>;
}

const sources = new Map<string, LocalSource>();

export async function handleFastCutSource(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!isLoopbackOrigin(req)) {
    sendJson(res, 403, { error: "Local fast cutting only accepts requests from this computer." });
    return;
  }

  const declaredBytes = Number(req.headers["content-length"] ?? 0);
  if (declaredBytes > MAX_SOURCE_BYTES) {
    sendJson(res, 413, { error: "The source video is larger than 500 MB." });
    return;
  }

  const directory = await mkdtemp(join(tmpdir(), "still-fast-cut-"));
  const sourcePath = join(directory, "source-video");
  let receivedBytes = 0;

  try {
    const sizeLimit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_SOURCE_BYTES) {
          callback(new Error("The source video is larger than 500 MB."));
        } else {
          callback(null, chunk);
        }
      },
    });
    await pipeline(req, sizeLimit, createWriteStream(sourcePath, { flags: "wx" }));
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    const tooLarge = error instanceof Error && error.message.includes("500 MB");
    sendJson(res, tooLarge ? 413 : 400, {
      error: tooLarge ? "The source video is larger than 500 MB." : "The source video upload was interrupted.",
    });
    return;
  }

  if (receivedBytes === 0) {
    await rm(directory, { recursive: true, force: true });
    sendJson(res, 400, { error: "The source video was empty." });
    return;
  }

  const id = randomUUID();
  const cleanupTimer = setTimeout(() => deleteSource(id), SOURCE_TTL_MS);
  cleanupTimer.unref();
  sources.set(id, { directory, path: sourcePath, cleanupTimer });
  sendJson(res, 201, { sourceId: id });
}

export async function handleFastCut(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!isLoopbackOrigin(req)) {
    sendJson(res, 403, { error: "Local fast cutting only accepts requests from this computer." });
    return;
  }

  let body: Record<string, unknown>;
  try {
    body = await readSmallJson(req);
  } catch {
    sendJson(res, 400, { error: "The cut request is invalid." });
    return;
  }

  const sourceId = typeof body.sourceId === "string" ? body.sourceId : "";
  const start = Number(body.start);
  const end = Number(body.end);
  const sourceWidth = Number(body.sourceWidth);
  const sourceHeight = Number(body.sourceHeight);
  if (body.title !== undefined && typeof body.title !== "string") {
    sendJson(res, 400, { error: "The clip title is invalid." });
    return;
  }
  if (
    !Number.isInteger(sourceWidth)
    || !Number.isInteger(sourceHeight)
    || sourceWidth < 1
    || sourceHeight < 1
    || sourceWidth > 16384
    || sourceHeight > 16384
  ) {
    sendJson(res, 400, { error: "The source video dimensions are invalid." });
    return;
  }
  const title = typeof body.title === "string" ? body.title.replace(/\s+/g, " ").trim() : "";
  if (title.length > 200) {
    sendJson(res, 400, { error: "Keep the clip title to 200 characters or fewer." });
    return;
  }
  const titleOverlay = body.titleOverlayPng === undefined
    ? null
    : decodeTitleOverlay(body.titleOverlayPng);
  if (body.titleOverlayPng !== undefined && !titleOverlay) {
    sendJson(res, 400, { error: "The title overlay is invalid." });
    return;
  }
  const partIndex = body.partIndex === undefined ? null : Number(body.partIndex);
  const partCount = body.partCount === undefined ? null : Number(body.partCount);
  if (
    (partIndex === null) !== (partCount === null)
    || (partIndex !== null && (
      !Number.isInteger(partIndex)
      || !Number.isInteger(partCount)
      || partIndex < 1
      || partCount! < partIndex
      || partCount! > 100
    ))
  ) {
    sendJson(res, 400, { error: "The clip part number is invalid." });
    return;
  }
  const partLabel = partIndex === null ? "" : `PART ${partIndex}/${partCount}`;
  const source = sources.get(sourceId);
  if (!source) {
    sendJson(res, 410, { error: "The local source expired. Select the video again." });
    return;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end - start > 600) {
    sendJson(res, 400, { error: "The clip timing is invalid." });
    return;
  }

  const outputPath = join(source.directory, `clip-${randomUUID()}.mp4`);
  const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
  const hasOverlay = Boolean(title || partLabel || titleOverlay);
  const fontPath = hasOverlay && !titleOverlay ? findFontPath() : null;
  if (hasOverlay && !titleOverlay && !fontPath) {
    sendJson(res, 503, { error: "No bold font is available for rendering the clip title." });
    return;
  }
  hardwareEncoderPromise ??= findHardwareEncoder(ffmpeg);
  const hardwareEncoder = await hardwareEncoderPromise;
  const width = hardwareEncoder ? HARDWARE_WIDTH : SOFTWARE_WIDTH;
  const height = hardwareEncoder ? HARDWARE_HEIGHT : SOFTWARE_HEIGHT;
  const titleLayout = titleOverlay
    ? null
    : calculateFfmpegTitleLayout(title, width, height, sourceWidth, sourceHeight, Boolean(partLabel));
  const titleLines = titleLayout?.lines ?? [];
  const partPath = partLabel ? join(source.directory, `part-${randomUUID()}.txt`) : null;
  const titlePaths = titleLines.map(() => join(source.directory, `title-${randomUUID()}.txt`));
  const titleOverlayPath = titleOverlay ? join(source.directory, `title-overlay-${randomUUID()}.png`) : null;
  const overlayFiles = hasOverlay && fontPath && titleLayout
    ? {
        partPath,
        titlePaths,
        fontPath,
        layout: {
          titleFontScale: titleLayout.titleFontSize / width,
          titleTopRatio: titleLayout.titleTop / height,
          partTopRatio: titleLayout.partTop / height,
          topBandRatio: titleLayout.topBandHeight / height,
          bottomBandRatio: titleLayout.bottomBandTop / height,
        },
      }
    : null;
  let encoder = hardwareEncoder ?? "libx264";

  try {
    if (titleOverlay && titleOverlayPath) {
      await writeFile(titleOverlayPath, titleOverlay, { flag: "wx" });
    }
    if (partPath) {
      await writeFile(partPath, partLabel, { encoding: "utf8", flag: "wx" });
    }
    for (let index = 0; index < titleLines.length; index += 1) {
      await writeFile(titlePaths[index], titleLines[index], { encoding: "utf8", flag: "wx" });
    }

    if (hardwareEncoder) {
      try {
        await runFfmpeg(ffmpeg, createCutArgs(
          source.path,
          outputPath,
          start,
          end,
          HARDWARE_WIDTH,
          HARDWARE_HEIGHT,
          hardwareEncoderArgs(hardwareEncoder),
          overlayFiles,
          titleOverlayPath,
        ));
      } catch (error) {
        console.warn(`Local ${hardwareEncoder} encoding failed; retrying with libx264.`, error);
        encoder = "libx264";
        await runFfmpeg(ffmpeg, createCutArgs(
          source.path,
          outputPath,
          start,
          end,
          SOFTWARE_WIDTH,
          SOFTWARE_HEIGHT,
          ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "fastdecode", "-crf", "23"],
          overlayFiles,
          titleOverlayPath,
        ));
      }
    } else {
      await runFfmpeg(ffmpeg, createCutArgs(
        source.path,
        outputPath,
        start,
        end,
        SOFTWARE_WIDTH,
        SOFTWARE_HEIGHT,
        ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "fastdecode", "-crf", "23"],
        overlayFiles,
        titleOverlayPath,
      ));
    }

    const output = await stat(outputPath);
    if (output.size === 0) throw new Error("FFmpeg produced an empty clip.");
    res.writeHead(200, {
      "Content-Type": "video/mp4",
      "Content-Length": output.size,
      "Cache-Control": "no-store",
      "X-Clip-Encoder": encoder,
    });
    await pipeline(createReadStream(outputPath), res);
  } catch (error) {
    if (!res.headersSent) {
      const detail = error instanceof Error ? error.message : "Unknown FFmpeg error.";
      const unavailable = /spawn .*ENOENT|not recognized/i.test(detail);
      sendJson(res, unavailable ? 503 : 422, {
        error: unavailable
          ? "FFmpeg isn't installed on this computer; using the browser encoder instead."
          : `Local FFmpeg couldn't create the clip: ${detail.slice(-240)}`,
      });
    }
  } finally {
    await rm(outputPath, { force: true });
    await Promise.all([
      ...(partPath ? [rm(partPath, { force: true })] : []),
      ...titlePaths.map((path) => rm(path, { force: true })),
      ...(titleOverlayPath ? [rm(titleOverlayPath, { force: true })] : []),
    ]);
  }
}

export async function cleanupFastCutSources(): Promise<void> {
  const pending = [...sources.keys()];
  await Promise.all(pending.map(deleteSource));
}

function deleteSource(id: string): Promise<void> {
  const source = sources.get(id);
  if (!source) return Promise.resolve();
  sources.delete(id);
  clearTimeout(source.cleanupTimer);
  return rm(source.directory, { recursive: true, force: true });
}

function isLoopbackOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname);
  } catch {
    return false;
  }
}

async function findHardwareEncoder(executable: string): Promise<HardwareEncoder | null> {
  const candidates: HardwareEncoder[] = ["h264_qsv", "h264_nvenc", "h264_amf"];
  for (const encoder of candidates) {
    try {
      await runFfmpeg(executable, [
        "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=c=black:s=128x128:r=30:d=0.1",
        "-frames:v", "1",
        ...hardwareEncoderArgs(encoder),
        "-f", "null", "-",
      ]);
      return encoder;
    } catch {
      // Try the next installed hardware encoder.
    }
  }
  return null;
}

function hardwareEncoderArgs(encoder: HardwareEncoder): string[] {
  switch (encoder) {
    case "h264_qsv":
      return ["-c:v", encoder, "-preset", "7", "-global_quality", "18"];
    case "h264_nvenc":
      return ["-c:v", encoder, "-preset", "p4", "-tune", "hq", "-rc", "vbr", "-cq", "18", "-b:v", "0"];
    case "h264_amf":
      return ["-c:v", encoder, "-quality", "speed", "-rc", "cqp", "-qp_i", "18", "-qp_p", "18"];
  }
}

function findFontPath(): string | null {
  const candidates = [
    process.env.FFMPEG_FONT_PATH,
    ...(process.platform === "win32"
      ? ["C:/Windows/Fonts/ariblk.ttf", "C:/Windows/Fonts/impact.ttf", "C:/Windows/Fonts/arialbd.ttf", "C:/Windows/Fonts/segoeuib.ttf"]
      : []),
    ...(process.platform === "darwin" ? ["/System/Library/Fonts/Supplemental/Arial Bold.ttf"] : []),
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf",
  ];
  return candidates.find((candidate): candidate is string => Boolean(candidate && existsSync(candidate))) ?? null;
}

function wrapTitleForFfmpeg(title: string, width: number, fontSize: number): string[] {
  const maxCharacters = Math.max(1, Math.floor(width / (fontSize * 0.65)));
  const lines: string[] = [];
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
        continue;
      }
      lines.push(word.splice(0, maxCharacters).join(""));
    }
  }
  if (line) lines.push(line);
  return lines;
}

function calculateFfmpegTitleLayout(
  title: string,
  width: number,
  height: number,
  sourceWidth: number,
  sourceHeight: number,
  hasPartLabel: boolean,
): {
  lines: string[];
  titleFontSize: number;
  titleTop: number;
  partTop: number;
  topBandHeight: number;
  bottomBandTop: number;
} {
  const bounds = containedVideoBounds(width, height, sourceWidth, sourceHeight);
  const gap = height * 0.02;
  const topInset = height * 0.025;
  const availableTitleHeight = bounds.top > topInset + gap
    ? bounds.top - topInset - gap
    : height * 0.18;
  let titleFontSize = Math.round(width * 0.065);
  let lines = title ? wrapTitleForFfmpeg(title, width, titleFontSize) : [];
  while (lines.length * titleFontSize * 1.12 > availableTitleHeight && titleFontSize > width * 0.025) {
    titleFontSize -= 1;
    lines = wrapTitleForFfmpeg(title, width, titleFontSize);
  }

  const titleHeight = lines.length * titleFontSize * 1.12;
  const titleTop = lines.length > 0
    ? Math.max(topInset, bounds.top > topInset + gap ? bounds.top - gap - titleHeight : topInset)
    : topInset;
  const partFontSize = Math.round(width * 0.032);
  const partTop = Math.min(bounds.bottom + gap, height - topInset - partFontSize);
  return {
    lines,
    titleFontSize,
    titleTop,
    partTop,
    topBandHeight: lines.length > 0 ? Math.max(bounds.top, titleTop + titleHeight + gap) : bounds.top,
    bottomBandTop: hasPartLabel ? Math.min(bounds.bottom, Math.max(0, partTop - gap)) : bounds.bottom,
  };
}

function containedVideoBounds(
  outputWidth: number,
  outputHeight: number,
  sourceWidth: number,
  sourceHeight: number,
): { top: number; bottom: number } {
  const scale = Math.min(outputWidth / sourceWidth, outputHeight / sourceHeight);
  const videoHeight = sourceHeight * scale;
  const top = (outputHeight - videoHeight) / 2;
  return { top, bottom: top + videoHeight };
}

function escapeFilterPath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/:/g, "\\:")
    .replace(/'/g, "'\\''")
    .replace(/,/g, "\\,");
}

function createCutArgs(
  sourcePath: string,
  outputPath: string,
  start: number,
  end: number,
  width: number,
  height: number,
  videoEncoderArgs: string[],
  overlayFiles: {
    partPath: string | null;
    titlePaths: string[];
    fontPath: string;
    layout: {
      titleFontScale: number;
      titleTopRatio: number;
      partTopRatio: number;
      topBandRatio: number;
      bottomBandRatio: number;
    };
  } | null,
  titleOverlayPath: string | null,
): string[] {
  const filters = [
    `scale=${width}:${height}:force_original_aspect_ratio=decrease`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`,
    "fps=30",
    "setsar=1",
    "format=yuv420p",
  ];
  if (overlayFiles) {
    const partSize = Math.round(width * 0.032);
    const titleSize = Math.round(width * overlayFiles.layout.titleFontScale);
    filters.push(`drawbox=x=0:y=0:w=iw:h=${Math.round(height * overlayFiles.layout.topBandRatio)}:color=0x050914@0.88:t=fill`);
    if (overlayFiles.partPath) {
      filters.push(
        `drawbox=x=0:y=${Math.round(height * overlayFiles.layout.bottomBandRatio)}:w=iw:h=${Math.round(height * (1 - overlayFiles.layout.bottomBandRatio))}:color=0x050914@0.88:t=fill`,
      );
    }
    if (overlayFiles.partPath) {
      filters.push(
        `drawtext=fontfile='${escapeFilterPath(overlayFiles.fontPath)}':textfile='${escapeFilterPath(overlayFiles.partPath)}':fontcolor=0xffd700:fontsize=${partSize}:x=(w-text_w)/2:y=${Math.round(height * overlayFiles.layout.partTopRatio)}:shadowcolor=black@0.8:shadowx=0:shadowy=2`,
      );
    }
    overlayFiles.titlePaths.forEach((path, index) => {
      filters.push(
        `drawtext=fontfile='${escapeFilterPath(overlayFiles.fontPath)}':textfile='${escapeFilterPath(path)}':fontcolor=0xffd700:fontsize=${titleSize}:x=(w-text_w)/2:y=${Math.round(height * overlayFiles.layout.titleTopRatio + index * titleSize * 1.12)}:borderw=1:bordercolor=black@0.45:shadowcolor=black@0.8:shadowx=0:shadowy=2`,
      );
    });
  }
  const inputArgs = ["-ss", start.toFixed(3), "-i", sourcePath];
  const mapArgs = ["-map", "0:v:0", "-map", "0:a:0?"];
  let filterArgs = ["-vf", filters.join(",")];
  if (titleOverlayPath) {
    inputArgs.push("-loop", "1", "-framerate", "30", "-i", titleOverlayPath);
    filterArgs = [
      "-filter_complex",
      `[0:v]${filters.join(",")}[base];[1:v]scale=${width}:${height},format=rgba[title];[base][title]overlay=0:0:shortest=1,format=yuv420p[outv]`,
    ];
    mapArgs.splice(0, mapArgs.length, "-map", "[outv]", "-map", "0:a:0?");
  }
  return [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
    ...inputArgs,
    "-t", (end - start).toFixed(3),
    ...mapArgs,
    ...filterArgs,
    ...videoEncoderArgs,
    "-c:a", "copy", "-movflags", "+faststart",
    outputPath,
  ];
}

async function readSmallJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > 2 * 1024 * 1024) throw new Error("Request is too large.");
    chunks.push(bytes);
  }

  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Request is invalid.");
  }
  return value as Record<string, unknown>;
}

function decodeTitleOverlay(value: unknown): Buffer | null {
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
    || image.readUInt32BE(16) !== HARDWARE_WIDTH
    || image.readUInt32BE(20) !== HARDWARE_HEIGHT
  ) return null;
  return image;
}

function runFfmpeg(executable: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const process = spawn(executable, args, { windowsHide: true });
    let stderr = "";
    process.stderr.setEncoding("utf8");
    process.stderr.on("data", (part: string) => {
      stderr = `${stderr}${part}`.slice(-2000);
    });
    process.once("error", reject);
    process.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `FFmpeg exited with code ${code}.`));
    });
  });
}

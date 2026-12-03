import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
} from "mediabunny";
import type { VideoSample } from "mediabunny";
import type { VideoSection } from "./youtube";
import { parseHookWords, splitTitleLine } from "./titleHighlight";

const REEL_WIDTH = 1080;
const REEL_HEIGHT = 1920;
const FALLBACK_WIDTH = 720;
const FALLBACK_HEIGHT = 1280;
const SMALL_WIDTH = 540;
const SMALL_HEIGHT = 960;
const REEL_FPS = 30;

/** Encoder configuration used for pre-flight probing. */
interface EncoderProbeConfig {
  codec: string;
  width: number;
  height: number;
  framerate: number;
  bitrate: number;
}

/** Result of an encoder support probe. */
export interface EncoderSupportResult {
  hardware: boolean;
  software: boolean;
  preferred: "hardware" | "software" | "no-preference";
}

/**
 * Probes VideoEncoder support for portrait H.264 encoding at reel resolution.
 * Returns which acceleration modes are available so callers can pick the best config.
 */
export async function probeEncoderSupport(): Promise<EncoderSupportResult> {
  if (typeof VideoEncoder === "undefined") {
    return { hardware: false, software: false, preferred: "no-preference" };
  }

  const probeConfig: EncoderProbeConfig = {
    codec: "avc1.640034", // High profile — good compatibility
    width: REEL_WIDTH,
    height: REEL_HEIGHT,
    framerate: REEL_FPS,
    bitrate: 5_000_000,
  };

  const hw = await VideoEncoder.isConfigSupported({ ...probeConfig, hardwareAcceleration: "prefer-hardware" });
  const sw = await VideoEncoder.isConfigSupported({ ...probeConfig, hardwareAcceleration: "prefer-software" });

  if (hw.supported) {
    return { hardware: true, software: sw.supported ?? false, preferred: "hardware" };
  }
  if (sw.supported) {
    return { hardware: false, software: true, preferred: "software" };
  }

  // Fall back to default (no-preference) — some browsers only support this
  const def = await VideoEncoder.isConfigSupported(probeConfig);
  if (def.supported) {
    return { hardware: false, software: false, preferred: "no-preference" };
  }

  return { hardware: false, software: false, preferred: "no-preference" };
}

export type ClipMode = "quick" | "vertical";

/**
 * Copies encoded packets for quick cuts, or creates a vertical H.264 export with black letterboxing.
 */
export class ReelClipProcessor {
  private conversion: Conversion | null = null;

  async createClip(
    video: File,
    _audio: File | null,
    section: VideoSection,
    onProgress: (progress: number) => void,
    mode: ClipMode = "quick",
    title = "",
    partLabel = "",
    sourceDimensions?: { width: number; height: number },
    hookWords = "",
  ): Promise<Blob> {
    if (
      (mode !== "quick" || title.trim() || partLabel.trim())
      && (typeof VideoDecoder === "undefined" || typeof VideoEncoder === "undefined")
    ) {
      throw new Error(
        "This browser can't decode and encode video in the page. Chrome, Edge, or Safari 16.4+ can.",
      );
    }

    if (mode === "quick" && !title.trim() && !partLabel.trim()) {
      return this.createQuickClip(video, section, onProgress);
    }

    // Pre-flight probe: determine which encoder paths are available before
    // attempting Conversion.init, avoiding wasted work on unsupported configs.
    const support = await probeEncoderSupport();

    let lastError: unknown;
    // Build an ordered fallback list that starts with the best available path.
    // High-resolution hardware-first when possible, then progressively smaller
    // or software-only options only if higher tiers fail.
    const encoderOptions = buildEncoderFallbackChain(support);
    for (const { width, height, acceleration } of encoderOptions) {
      const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(video) });
      const target = new BufferTarget();
      const output = new Output({
        format: new Mp4OutputFormat({ fastStart: "in-memory" }),
        target,
      });
      const titleOverlay = title.trim() || partLabel.trim()
        ? createTitleOverlay(width, height, title, partLabel, sourceDimensions ?? { width, height }, hookWords)
        : null;

      let conversion: Conversion;
      try {
        conversion = await Conversion.init({
          input,
          output,
          tracks: "primary",
          video: {
            width,
            height,
            // Keep the full source visible; unused portrait space is black.
            fit: "contain",
            frameRate: REEL_FPS,
            codec: "avc",
            bitrate: new Quality("medium"),
            hardwareAcceleration: acceleration,
            ...(titleOverlay
              ? { process: titleOverlay, processedWidth: width, processedHeight: height }
              : {}),
          },
          // Keep compatible AAC audio packets without re-encoding them.
          trim: { start: section.start, end: section.end },
        });
      } catch (error) {
        // Conversion.init can fail when the selected hardwareAcceleration path
        // isn't supported — fall through to the next fallback option instead of
        // throwing immediately.
        lastError = error;
        continue;
      }

      if (!conversion.isValid) {
        lastError = new Error(explainDiscarded(conversion));
        const noEncoder = conversion.discardedTracks.some(
          (entry) => entry.reason === "no_encodable_target_codec",
        );
        if (noEncoder && width > SMALL_WIDTH) continue;
        // If valid at this resolution, try smaller resolutions before giving up.
        if (width > SMALL_WIDTH) continue;
        throw lastError;
      }

      this.conversion = conversion;
      conversion.onProgress = (progress: number) => {
        onProgress(Math.round(Math.min(1, Math.max(0, progress)) * 100));
      };
      try {
        await conversion.execute();
      } catch (error) {
        lastError = error;
        const detail = message(error);
        if (!/unsupported configuration|isconfigsupported|not supported/i.test(detail)) {
          throw new Error(`Could not cut this clip. ${detail}`.trim());
        }
        // Browsers and devices vary in WebCodecs encoder support. Fall back
        // through hardware/software and smaller portrait sizes on configure errors.
        continue;
      } finally {
        this.conversion = null;
      }

      const buffer = target.buffer;
      if (!buffer || buffer.byteLength === 0) throw new Error("The clip came back empty.");
      onProgress(100);
      return new Blob([buffer], { type: "video/mp4" });
    }

    throw new Error(`Could not cut this clip. ${message(lastError)}`.trim());
  }

  terminate(): void {
    this.conversion?.cancel();
    this.conversion = null;
  }

  private async createQuickClip(
    video: File,
    section: VideoSection,
    onProgress: (progress: number) => void,
  ): Promise<Blob> {
    const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(video) });
    const output = new Output({
      format: new Mp4OutputFormat({ fastStart: "in-memory" }),
      target: new BufferTarget(),
    });

    let conversion: Conversion;
    try {
      conversion = await Conversion.init({
        input,
        output,
        tracks: "primary",
        trim: { start: section.start, end: section.end },
        copy: { mode: "forced", boundaryPolicy: "expand" },
      });
    } catch (error) {
      throw new Error(`This video can't be quick-cut. ${message(error)}`.trim());
    }

    if (!conversion.isValid || conversion.discardedTracks.length > 0) {
      throw new Error(
        "Quick cut can't copy this video's tracks. Use the portrait export to re-encode it.",
      );
    }

    this.conversion = conversion;
    conversion.onProgress = (progress: number) => {
      onProgress(Math.round(Math.min(1, Math.max(0, progress)) * 100));
    };

    try {
      await conversion.execute();
    } catch (error) {
      throw new Error(`Could not quick-cut this clip. ${message(error)}`.trim());
    } finally {
      this.conversion = null;
    }

    const buffer = output.target.buffer;
    if (!buffer || buffer.byteLength === 0) {
      throw new Error("The quick-cut clip came back empty.");
    }

    onProgress(100);
    return new Blob([buffer], { type: "video/mp4" });
  }
}

interface TitleOverlayLayout {
  lines: string[];
  partFontSize: number;
  titleFontSize: number;
  lineHeight: number;
  maxWidth: number;
  titleTop: number;
  partTop: number;
  topBandHeight: number;
  bottomBandTop: number;
}

export function drawTitlePreview(
  canvas: HTMLCanvasElement,
  title: string,
  partLabel: string,
  sourceDimensions: { width: number; height: number },
  hookWords = "",
): void {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not create the title preview.");

  const { width, height } = canvas;
  const bounds = containedVideoBounds(width, height, sourceDimensions.width, sourceDimensions.height);
  const videoGradient = context.createLinearGradient(0, bounds.top, 0, bounds.bottom);
  videoGradient.addColorStop(0, "#385472");
  videoGradient.addColorStop(0.5, "#1c3048");
  videoGradient.addColorStop(1, "#101c2d");
  context.fillStyle = "#080e18";
  context.fillRect(0, 0, width, height);
  context.fillStyle = videoGradient;
  context.fillRect(0, bounds.top, width, bounds.bottom - bounds.top);

  const sceneHeight = bounds.bottom - bounds.top;
  context.fillStyle = "rgba(115, 145, 171, 0.12)";
  context.fillRect(width * 0.08, bounds.top + sceneHeight * 0.16, width * 0.84, sceneHeight * 0.67);
  context.fillStyle = "#15263a";
  context.fillRect(width * 0.14, bounds.top + sceneHeight * 0.2, width * 0.72, sceneHeight * 0.58);
  context.fillStyle = "rgba(84, 125, 157, 0.18)";
  context.fillRect(width * 0.2, bounds.top + sceneHeight * 0.27, width * 0.6, sceneHeight * 0.04);

  const layout = calculateTitleOverlayLayout(context, width, height, title, partLabel, sourceDimensions);
  paintTitleOverlay(context, width, height, partLabel, layout, hookWords);
}

export async function createTitleOverlayPngDataUrl(
  title: string,
  partLabel: string,
  sourceDimensions: { width: number; height: number },
  hookWords: string,
): Promise<string> {
  const canvas = document.createElement("canvas");
  canvas.width = REEL_WIDTH;
  canvas.height = REEL_HEIGHT;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not create the title overlay.");

  const layout = calculateTitleOverlayLayout(context, canvas.width, canvas.height, title, partLabel, sourceDimensions);
  paintTitleOverlay(context, canvas.width, canvas.height, partLabel, layout, hookWords);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((result) => {
      if (result) resolve(result);
      else reject(new Error("Could not encode the title overlay."));
    }, "image/png");
  });
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read the title overlay."));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the title overlay."));
    reader.readAsDataURL(blob);
  });
}

function createTitleOverlay(
  width: number,
  height: number,
  title: string,
  partLabel: string,
  sourceDimensions: { width: number; height: number },
  hookWords: string,
): (sample: VideoSample) => HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not create the video title overlay.");

  const layout = calculateTitleOverlayLayout(context, width, height, title, partLabel, sourceDimensions);
  return (sample) => {
    context.fillStyle = "#000";
    context.fillRect(0, 0, width, height);
    sample.draw(context, 0, 0, width, height);
    paintTitleOverlay(context, width, height, partLabel, layout, hookWords);
    return canvas;
  };
}

function calculateTitleOverlayLayout(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  title: string,
  partLabel: string,
  sourceDimensions: { width: number; height: number },
): TitleOverlayLayout {
  const cleanTitle = title.replace(/\s+/g, " ").trim().toUpperCase();
  const partFontSize = Math.round(width * 0.032);
  const maxWidth = width * 0.86;
  const bounds = containedVideoBounds(width, height, sourceDimensions.width, sourceDimensions.height);
  const gap = height * 0.02;
  const topInset = height * 0.025;
  const availableTitleHeight = bounds.top > topInset + gap
    ? bounds.top - topInset - gap
    : height * 0.18;
  let fontSize = Math.round(width * 0.065);
  let lines = wrapTitle(context, cleanTitle, maxWidth, fontSize);
  while (lines.length * fontSize * 1.12 > availableTitleHeight && fontSize > width * 0.025) {
    fontSize -= 1;
    lines = wrapTitle(context, cleanTitle, maxWidth, fontSize);
  }
  const lineHeight = fontSize * 1.12;
  const titleHeight = lines.length * lineHeight;
  const titleTop = lines.length > 0
    ? Math.max(topInset, bounds.top > topInset + gap ? bounds.top - gap - titleHeight : topInset)
    : topInset;
  const partTop = Math.min(bounds.bottom + gap, height - topInset - partFontSize);
  const topBandHeight = lines.length > 0
    ? Math.max(bounds.top, titleTop + titleHeight + gap)
    : bounds.top;
  const bottomBandTop = partLabel.trim()
    ? Math.min(bounds.bottom, Math.max(0, partTop - gap))
    : bounds.bottom;
  return {
    lines,
    partFontSize,
    titleFontSize: fontSize,
    lineHeight,
    maxWidth,
    titleTop,
    partTop,
    topBandHeight,
    bottomBandTop,
  };
}

function paintTitleOverlay(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  partLabel: string,
  layout: TitleOverlayLayout,
  hookWords: string,
): void {
  context.fillStyle = "rgba(5, 9, 20, 0.88)";
  context.fillRect(0, 0, width, layout.topBandHeight);
  context.fillRect(0, layout.bottomBandTop, width, height - layout.bottomBandTop);

  context.textAlign = "center";
  context.textBaseline = "top";
  context.font = `700 ${layout.partFontSize}px "Arial Black", Arial, sans-serif`;
  context.fillStyle = "#ffd700";
  if (partLabel.trim()) context.fillText(partLabel.toUpperCase(), width / 2, layout.partTop);

  context.font = `900 ${layout.titleFontSize}px "Arial Black", Arial, sans-serif`;
  context.shadowColor = "rgba(0, 0, 0, 0.7)";
  context.shadowBlur = 4;
  const words = parseHookWords(hookWords);
  context.textAlign = "left";
  layout.lines.forEach((line, index) => {
    const runs = splitTitleLine(line, words);
    let x = width / 2 - context.measureText(line).width / 2;
    for (const run of runs) {
      context.fillStyle = run.highlighted ? "#ffd600" : "#ffffff";
      context.fillText(run.text, x, layout.titleTop + layout.lineHeight * index);
      x += context.measureText(run.text).width;
    }
  });
  context.shadowBlur = 0;
}

function wrapTitle(
  context: CanvasRenderingContext2D,
  title: string,
  maxWidth: number,
  fontSize: number,
): string[] {
  context.font = `900 ${fontSize}px "Arial Black", Arial, sans-serif`;
  const lines: string[] = [];
  let line = "";
  for (const originalWord of title.split(/\s+/).filter(Boolean)) {
    let word = originalWord;
    while (word) {
      const candidate = line ? `${line} ${word}` : word;
      if (context.measureText(candidate).width <= maxWidth) {
        line = candidate;
        break;
      }
      if (line) {
        lines.push(line);
        line = "";
        continue;
      }

      const characters = Array.from(word);
      let chunk = "";
      let consumed = 0;
      while (characters.length > 0) {
        const next = characters[0];
        if (chunk && context.measureText(chunk + next).width > maxWidth) break;
        chunk += characters.shift();
        consumed += 1;
        if (context.measureText(chunk).width > maxWidth) break;
      }
      if (!chunk) {
        chunk = characters.shift() ?? "";
        consumed += chunk ? 1 : 0;
      }
      lines.push(chunk);
      word = Array.from(word).slice(consumed).join("");
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * Build an ordered list of encoder configurations, starting with the best
 * available path based on pre-flight probe results.
 */
function buildEncoderFallbackChain(support: EncoderSupportResult): Array<{
  width: number;
  height: number;
  acceleration: "prefer-hardware" | "no-preference" | "prefer-software";
}> {
  const options: Array<{
    width: number;
    height: number;
    acceleration: "prefer-hardware" | "no-preference" | "prefer-software";
  }> = [];

  // Tier 1: Full resolution (1080x1920) — preferred when hardware is available
  if (support.hardware) {
    options.push({ width: REEL_WIDTH, height: REEL_HEIGHT, acceleration: "prefer-hardware" });
  }
  if (support.software) {
    options.push({ width: REEL_WIDTH, height: REEL_HEIGHT, acceleration: "prefer-software" });
  }
  if (support.preferred === "no-preference") {
    options.push({ width: REEL_WIDTH, height: REEL_HEIGHT, acceleration: "no-preference" });
  }

  // Tier 2: Medium resolution (720x1280) — good balance for weaker devices
  if (support.hardware) {
    options.push({ width: FALLBACK_WIDTH, height: FALLBACK_HEIGHT, acceleration: "prefer-hardware" });
  }
  if (support.software) {
    options.push({ width: FALLBACK_WIDTH, height: FALLBACK_HEIGHT, acceleration: "prefer-software" });
  }
  if (support.preferred === "no-preference") {
    options.push({ width: FALLBACK_WIDTH, height: FALLBACK_HEIGHT, acceleration: "no-preference" });
  }

  // Tier 3: Small resolution (540x960) — last resort for very limited hardware
  if (support.hardware) {
    options.push({ width: SMALL_WIDTH, height: SMALL_HEIGHT, acceleration: "prefer-hardware" });
  }
  if (support.software) {
    options.push({ width: SMALL_WIDTH, height: SMALL_HEIGHT, acceleration: "prefer-software" });
  }
  if (support.preferred === "no-preference") {
    options.push({ width: SMALL_WIDTH, height: SMALL_HEIGHT, acceleration: "no-preference" });
  }

  return options;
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

function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 200);
}

function explainDiscarded(conversion: Conversion): string {
  const video = conversion.discardedTracks.find((entry) => entry.track.type === "video");

  switch (video?.reason) {
    case "undecodable_source_codec":
      return "The browser can't decode this video's codec. Convert it to H.264 and try again.";
    case "unknown_source_codec":
      return "This file's video codec isn't recognised. Convert it to H.264 and try again.";
    case "no_encodable_target_codec":
      return "This browser has no MP4 video encoder available. Try Chrome or Edge.";
    default:
      return "No video could be read from that file.";
  }
}

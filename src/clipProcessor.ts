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
import type { VideoSection } from "./youtube";

const REEL_WIDTH = 720;
const REEL_HEIGHT = 1280;
const REEL_FPS = 30;

/**
 * Cuts one vertical 720×1280 clip out of a source video.
 *
 * Decoding and encoding go through the browser's own codecs (WebCodecs), so
 * AV1 and HEVC sources work and the GPU is used where it exists. Mediabunny
 * demuxes the source, fits each frame into the vertical frame on black and
 * muxes the result into MP4.
 */
export class ReelClipProcessor {
  private conversion: Conversion | null = null;

  async createClip(
    video: File,
    _audio: File | null,
    section: VideoSection,
    onProgress: (progress: number) => void,
  ): Promise<Blob> {
    if (typeof VideoDecoder === "undefined" || typeof VideoEncoder === "undefined") {
      throw new Error(
        "This browser can't decode and encode video in the page. Chrome, Edge, or Safari 16.4+ can.",
      );
    }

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
        video: {
          width: REEL_WIDTH,
          height: REEL_HEIGHT,
          // Everything fits inside the vertical frame, bars filled with black.
          fit: "contain",
          frameRate: REEL_FPS,
          codec: "avc",
          bitrate: new Quality("low"),
          hardwareAcceleration: "prefer-hardware",
        },
        audio: { numberOfChannels: 2, sampleRate: 48000 },
        trim: { start: section.start, end: section.end },
      });
    } catch (error) {
      throw new Error(`This video can't be read. ${message(error)}`.trim());
    }

    if (!conversion.isValid) {
      throw new Error(explainDiscarded(conversion));
    }

    this.conversion = conversion;
    conversion.onProgress = (progress: number) => {
      const percent = Math.round(Math.min(1, Math.max(0, progress)) * 100);
      onProgress(percent);
    };

    try {
      await conversion.execute();
    } catch (error) {
      throw new Error(`Could not cut this clip. ${message(error)}`.trim());
    } finally {
      this.conversion = null;
    }

    const buffer = output.target.buffer;
    if (!buffer || buffer.byteLength === 0) {
      throw new Error("The clip came back empty.");
    }

    onProgress(100);
    return new Blob([buffer], { type: "video/mp4" });
  }

  terminate(): void {
    this.conversion?.cancel();
    this.conversion = null;
  }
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


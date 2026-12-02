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

export async function support() {
  const encoderBase = { codec: "avc1.640028", width: 1080, height: 1920, bitrate: 4_000_000, framerate: 30 };
  const hw = await VideoEncoder.isConfigSupported({ ...encoderBase, hardwareAcceleration: "prefer-hardware" });
  const pref = await VideoEncoder.isConfigSupported(encoderBase);
  const sw = await VideoEncoder.isConfigSupported({ ...encoderBase, hardwareAcceleration: "prefer-software" });
  const decoder = await VideoDecoder.isConfigSupported({
    codec: "av01.0.08M.08",
    codedWidth: 1920,
    codedHeight: 1080,
    hardwareAcceleration: "prefer-hardware",
  });
  return {
    encodeHardware: hw.supported ? hw.config?.hardwareAcceleration : false,
    encodeDefault: pref.supported ? pref.config?.hardwareAcceleration : false,
    encodeSoftware: sw.supported ? sw.config?.hardwareAcceleration : false,
    decodeAv1Hardware: decoder.supported ? decoder.config?.hardwareAcceleration : false,
  };
}

export async function bench(
  file: File,
  start: number,
  end: number,
  variant: "baseline" | "hardware" | "copyAudio" | "lowQuality",
) {
  const video: Record<string, unknown> = {
    width: 1080,
    height: 1920,
    fit: "contain",
    frameRate: 30,
    codec: "avc",
    bitrate: new Quality("medium"),
  };
  const audio: Record<string, unknown> = { numberOfChannels: 2, sampleRate: 48000 };

  if (variant === "hardware") video.hardwareAcceleration = "prefer-hardware";
  if (variant === "lowQuality") video.bitrate = new Quality("low");

  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: "in-memory" }),
    target: new BufferTarget(),
  });

  const started = performance.now();
  const options: Record<string, unknown> = {
    input,
    output,
    tracks: "primary",
    video,
    trim: { start, end },
  };
  if (variant !== "copyAudio") options.audio = audio;

  const conversion = await Conversion.init(options as never);
  if (!conversion.isValid) {
    return { error: conversion.discardedTracks.map((entry) => entry.reason) };
  }
  await conversion.execute();
  return {
    ms: Math.round(performance.now() - started),
    size: output.target.buffer?.byteLength ?? 0,
  };
}

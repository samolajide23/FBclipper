import { describe, expect, it } from "vitest";
import { buildEncoderFallbackChain } from "./clipProcessor";

describe("buildEncoderFallbackChain", () => {
  it("tries the default encoder mode after a probed hardware path", () => {
    const options = buildEncoderFallbackChain({
      hardware: true,
      software: false,
      preferred: "hardware",
    });

    expect(options.slice(0, 2)).toEqual([
      { width: 1080, height: 1920, acceleration: "prefer-hardware" },
      { width: 1080, height: 1920, acceleration: "no-preference" },
    ]);
    expect(options).toHaveLength(6);
  });

  it("tries the browser default before explicitly preferring software", () => {
    const options = buildEncoderFallbackChain({
      hardware: true,
      software: true,
      preferred: "hardware",
    });

    expect(options.slice(0, 3)).toEqual([
      { width: 1080, height: 1920, acceleration: "prefer-hardware" },
      { width: 1080, height: 1920, acceleration: "no-preference" },
      { width: 1080, height: 1920, acceleration: "prefer-software" },
    ]);
  });

  it("still tries the default encoder mode when neither preference probes successfully", () => {
    const options = buildEncoderFallbackChain({
      hardware: false,
      software: false,
      preferred: "no-preference",
    });

    expect(options).toEqual([
      { width: 1080, height: 1920, acceleration: "no-preference" },
      { width: 720, height: 1280, acceleration: "no-preference" },
      { width: 540, height: 960, acceleration: "no-preference" },
    ]);
  });
});

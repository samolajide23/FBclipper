import { describe, expect, it } from "vitest";
import {
  createVideoSections,
  formatTimestamp,
  getYouTubeVideoId,
  suggestClipLength,
} from "./youtube";

describe("getYouTubeVideoId", () => {
  it.each([
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://youtu.be/dQw4w9WgXcQ?t=42", "dQw4w9WgXcQ"],
    ["https://m.youtube.com/shorts/dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://www.youtube.com/embed/dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["dQw4w9WgXcQ", "dQw4w9WgXcQ"],
  ])("extracts a video ID from %s", (input, expected) => {
    expect(getYouTubeVideoId(input)).toBe(expected);
  });

  it.each([
    "https://notyoutube.com/watch?v=dQw4w9WgXcQ",
    "javascript:alert(1)",
    "https://youtube.com/watch?v=short",
    "not a video URL",
  ])("rejects invalid input %s", (input) => {
    expect(getYouTubeVideoId(input)).toBeNull();
  });
});

describe("createVideoSections", () => {
  it("creates equal sections and shortens the final section", () => {
    expect(createVideoSections(725, 300)).toEqual([
      { index: 1, start: 0, end: 300 },
      { index: 2, start: 300, end: 600 },
      { index: 3, start: 600, end: 725 },
    ]);
  });

  it("returns no sections for invalid durations", () => {
    expect(createVideoSections(0, 300)).toEqual([]);
    expect(createVideoSections(100, 0)).toEqual([]);
  });
});

describe("suggestClipLength", () => {
  it("keeps clips between 4 and 5 minutes", () => {
    for (const duration of [305, 600, 725, 890, 1200, 3600]) {
      const length = suggestClipLength(duration);
      expect(length).toBeGreaterThanOrEqual(240);
      expect(length).toBeLessThanOrEqual(300);
    }
  });

  it("avoids leaving a sliver at the end", () => {
    // 14:50 — three 5-minute parts, the last one nearly full.
    expect(suggestClipLength(890)).toBe(300);
    // 8:00 — two 4-minute parts, no remainder at all.
    expect(suggestClipLength(480)).toBe(240);
  });

  it("falls back to a single clip for short or invalid input", () => {
    expect(suggestClipLength(90)).toBe(240);
    expect(suggestClipLength(0)).toBe(300);
  });
});

describe("formatTimestamp", () => {
  it("formats timestamps with hours when needed", () => {
    expect(formatTimestamp(305)).toBe("5:05");
    expect(formatTimestamp(3661)).toBe("1:01:01");
  });
});


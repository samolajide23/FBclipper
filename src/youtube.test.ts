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
  it("splits the source into equal sections using the selected target", () => {
    expect(createVideoSections(725, 300)).toEqual([
      { index: 1, start: 0, end: 725 / 3 },
      { index: 2, start: 725 / 3, end: (725 * 2) / 3 },
      { index: 3, start: (725 * 2) / 3, end: 725 },
    ]);
  });

  it("returns no sections for invalid durations", () => {
    expect(createVideoSections(0, 300)).toEqual([]);
    expect(createVideoSections(100, 0)).toEqual([]);
  });

  it("keeps every generated YouTube clip under three minutes", () => {
    const sections = createVideoSections(240, 179);

    expect(sections).toHaveLength(2);
    expect(sections.every((section) => section.end - section.start < 180)).toBe(true);
    expect(sections[sections.length - 1]?.end).toBe(240);
  });
});

describe("suggestClipLength", () => {
  it("chooses targets from 2 minutes to 2:59", () => {
    for (const duration of [305, 600, 725, 890, 1200, 3600]) {
      const length = suggestClipLength(duration);
      expect(length).toBeGreaterThanOrEqual(120);
      expect(length).toBeLessThanOrEqual(179);
    }
  });

  it("chooses an even split near two and a half minutes", () => {
    expect(suggestClipLength(890)).toBe(150);
    expect(suggestClipLength(480)).toBe(179);
  });

  it("falls back to a single clip for short or invalid input", () => {
    expect(suggestClipLength(90)).toBe(179);
    expect(suggestClipLength(0)).toBe(179);
  });
});

describe("formatTimestamp", () => {
  it("formats timestamps with hours when needed", () => {
    expect(formatTimestamp(305)).toBe("5:05");
    expect(formatTimestamp(3661)).toBe("1:01:01");
  });
});

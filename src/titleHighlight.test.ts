import { describe, expect, it } from "vitest";
import { parseHookWords, splitTitleLine } from "./titleHighlight";

describe("parseHookWords", () => {
  it("trims, normalizes, and deduplicates comma-separated words", () => {
    expect(parseHookWords("  viral, Video, viral,,")).toEqual(["VIRAL", "VIDEO"]);
  });
});

describe("splitTitleLine", () => {
  it("highlights case-insensitive whole words without coloring punctuation", () => {
    expect(splitTitleLine("THIS IS VIRAL!", ["VIRAL"])).toEqual([
      { text: "THIS", highlighted: false },
      { text: " ", highlighted: false },
      { text: "IS", highlighted: false },
      { text: " ", highlighted: false },
      { text: "VIRAL", highlighted: true },
      { text: "!", highlighted: false },
    ]);
  });

  it("does not highlight a match inside another word", () => {
    expect(splitTitleLine("EVERYWHERE", ["EVERY"])).toEqual([
      { text: "EVERYWHERE", highlighted: false },
    ]);
  });

  it("matches apostrophe and hyphenated words as typed", () => {
    expect(splitTitleLine("IT'S A LIFE-CHANGING DAY", ["it's", "life-changing"])).toEqual([
      { text: "IT'S", highlighted: true },
      { text: " ", highlighted: false },
      { text: "A", highlighted: false },
      { text: " ", highlighted: false },
      { text: "LIFE-CHANGING", highlighted: true },
      { text: " ", highlighted: false },
      { text: "DAY", highlighted: false },
    ]);
  });
});

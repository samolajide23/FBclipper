import { describe, expect, it } from "vitest";
import { normalizeProjectTitles } from "./projectTypes";

describe("normalizeProjectTitles", () => {
  it("keeps new project names and captions within their storage limits", () => {
    const titles = normalizeProjectTitles("x".repeat(240));

    expect(titles.name).toHaveLength(120);
    expect(titles.caption).toHaveLength(200);
  });

  it("provides a valid project name when the source title is empty", () => {
    expect(normalizeProjectTitles("   ")).toEqual({
      name: "Untitled project",
      caption: "",
    });
  });
});

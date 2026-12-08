import { describe, expect, it } from "vitest";
import { clipPublicUrl, projectClipKey } from "./core.js";
import { isProjectRecord, mergeProjectUpdate } from "./projectHandlers.js";
import { normalizeProjectTitles } from "../src/projectTypes.js";
import type { ProjectRecord } from "../src/projectTypes.js";

function createProject(): ProjectRecord {
  return {
    id: "87654321-4321-4321-8321-abcdef123456",
    fingerprint: "a".repeat(64),
    name: "Test project",
    status: "in_progress",
    updatedAt: 1,
    sourceName: "source.mp4",
    sourceSize: 1024,
    duration: 180,
    sourceWidth: 1920,
    sourceHeight: 1080,
    sectionLength: 90,
    caption: "Test",
    captionTouched: false,
    hookWords: "",
    scheduleAt: "",
    youtubePrivacy: "private",
    clips: {},
  };
}

describe("project manifest validation", () => {
  it("accepts normalized titles derived from long video filenames", () => {
    const titles = normalizeProjectTitles("x".repeat(240));

    expect(isProjectRecord({ ...createProject(), ...titles })).toBe(true);
  });

  it("accepts valid project metadata and rejects clip keys outside the project", () => {
    const project = createProject();
    expect(isProjectRecord(project)).toBe(true);

    project.clips[1] = {
      key: "clips/reel-aabbccdd11223344.mp4",
      publicUrl: "https://example.test/other-project.mp4",
      start: 0,
      end: 90,
      bufferDeliveries: [],
    };
    expect(isProjectRecord(project)).toBe(false);
  });

  it("merges settings and delivery updates without discarding other clip records", () => {
    const project = createProject();
    const firstKey = projectClipKey(project.id, 1);
    project.clips[1] = {
      key: firstKey,
      publicUrl: clipPublicUrl(firstKey),
      start: 0,
      end: 90,
      bufferDeliveries: [],
    };
    const secondKey = projectClipKey(project.id, 2);
    const nextAsset = {
      key: secondKey,
      publicUrl: clipPublicUrl(secondKey),
      start: 90,
      end: 180,
      bufferDeliveries: [{
        channelId: "facebook-page",
        channelName: "Facebook Page",
        postId: "post-1",
        status: "scheduled" as const,
        createdAt: 2,
      }],
    };

    const updated = mergeProjectUpdate(project, {
      caption: "Updated caption",
      clip: { index: 2, asset: nextAsset },
    });

    expect(updated?.caption).toBe("Updated caption");
    expect(updated?.clips[1]).toEqual(project.clips[1]);
    expect(updated?.clips[2]).toEqual(nextAsset);
    expect(updated?.updatedAt).toBeGreaterThanOrEqual(project.updatedAt);
  });

  it("rejects out-of-range clip indexes and invalid metadata", () => {
    const project = createProject();
    expect(mergeProjectUpdate(project, { sectionLength: 0 })).toBeNull();
    expect(mergeProjectUpdate(project, { clip: { index: 1001, asset: {} } })).toBeNull();
  });
});

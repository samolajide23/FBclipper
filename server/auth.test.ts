import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyYoutubeUploadSession } from "./auth.js";

const uploadUrl = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&upload_id=test-session";

describe("verifyYoutubeUploadSession", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns the video ID when YouTube confirms a completed upload", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "youtube-video-id" }), { status: 200 }),
    ));

    await expect(verifyYoutubeUploadSession(uploadUrl, "access-token", 1024))
      .resolves.toEqual({ id: "youtube-video-id" });
  });

  it("reports resumable uploads that are not complete yet", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 308 })));

    await expect(verifyYoutubeUploadSession(uploadUrl, "access-token", 1024))
      .resolves.toEqual({
        status: 409,
        error: "YouTube hasn't completed this upload yet. Retry the video.",
      });
  });

  it("rejects upload URLs outside Google's exact origin without requesting them", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(verifyYoutubeUploadSession(
      "https://www.googleapis.com.attacker.test/upload/youtube/v3/videos?uploadType=resumable&upload_id=test",
      "access-token",
      1024,
    )).resolves.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

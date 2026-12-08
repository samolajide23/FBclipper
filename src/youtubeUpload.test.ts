import { describe, expect, it, vi } from "vitest";
import {
  createYoutubeUploadMetadata,
  uploadYoutubeBlob,
  YoutubeUploadNetworkError,
} from "./youtubeUpload";

describe("createYoutubeUploadMetadata", () => {
  it("limits the title and description to YouTube field sizes", () => {
    const metadata = createYoutubeUploadMetadata("a".repeat(120), "b".repeat(6000), "unlisted");

    expect(metadata.snippet.title).toHaveLength(100);
    expect(metadata.snippet.description).toHaveLength(5000);
    expect(metadata.status.privacyStatus).toBe("unlisted");
  });

  it("keeps scheduled videos private until their publish time", () => {
    const metadata = createYoutubeUploadMetadata(
      "Clip",
      "Description",
      "public",
      "2027-01-02T03:04:00.000Z",
    );

    expect(metadata.status).toEqual({
      privacyStatus: "private",
      publishAt: "2027-01-02T03:04:00.000Z",
    });
  });

  it("rejects upload URLs outside Google's upload host", async () => {
    await expect(uploadYoutubeBlob(
      "https://attacker.example/upload",
      "token",
      new Blob(["video"]),
      () => {},
    )).rejects.toThrow("invalid upload URL");
  });

  it("does not send Content-Range for a whole-file resumable PUT", async () => {
    const headers = new Map<string, string>();
    class MockXMLHttpRequest {
      upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
      status = 201;
      responseText = JSON.stringify({ id: "video-id" });
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      open() {}
      setRequestHeader(name: string, value: string) { headers.set(name, value); }
      send() { this.onload?.(); }
    }

    vi.stubGlobal("XMLHttpRequest", MockXMLHttpRequest);
    try {
      await uploadYoutubeBlob(
        "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test",
        "token",
        new Blob(["video"]),
        () => {},
      );
      expect(headers.has("Content-Range")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("distinguishes browser CORS/network failures for server-side verification", async () => {
    class MockXMLHttpRequest {
      upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
      status = 0;
      responseText = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;

      open() {}
      setRequestHeader() {}
      send() { this.onerror?.(); }
    }

    vi.stubGlobal("XMLHttpRequest", MockXMLHttpRequest);
    try {
      await expect(uploadYoutubeBlob(
        "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test",
        "token",
        new Blob(["video"]),
        () => {},
      )).rejects.toBeInstanceOf(YoutubeUploadNetworkError);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

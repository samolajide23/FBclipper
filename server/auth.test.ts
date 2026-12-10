import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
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
});

describe("app password authentication", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  function setAppPasswordEnvironment(): void {
    vi.stubEnv("APP_ACCESS_PASSWORD", "a".repeat(32));
    vi.stubEnv("APP_SESSION_SECRET", "s".repeat(48));
    vi.stubEnv("APP_ORIGIN", "https://studio.example.com");
    vi.stubEnv("GOOGLE_CLIENT_ID", "");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "");
    vi.stubEnv("YOUTUBE_OWNER_CHANNEL_ID", "");
    vi.stubEnv("YOUTUBE_TOKEN_ENCRYPTION_KEY", "");
    vi.stubEnv("YOUTUBE_TOKEN_BUCKET_NAME", "");
    vi.stubEnv("R2_BUCKET_NAME", "");
    vi.stubEnv("R2_ACCOUNT_ID", "");
    vi.stubEnv("R2_ACCESS_KEY_ID", "");
    vi.stubEnv("R2_SECRET_ACCESS_KEY", "");
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("VERCEL_URL", "");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "");
  }

  function mockRequest(body: object, cookie?: string): IncomingMessage {
    const request = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(request, {
      method: "POST",
      url: "/api/auth/password",
      headers: {
        origin: "https://studio.example.com",
        ...(cookie ? { cookie } : {}),
      },
    });
    return request as IncomingMessage;
  }

  function mockResponse(): { response: ServerResponse; headers: Map<string, string>; body: () => string } {
    const headers = new Map<string, string>();
    let responseBody = "";
    const response = {
      statusCode: 0,
      setHeader: (name: string, value: string) => headers.set(name.toLowerCase(), value),
      getHeader: (name: string) => headers.get(name.toLowerCase()),
      end: (body?: string) => { responseBody = body ?? ""; },
    } as unknown as ServerResponse;
    return { response, headers, body: () => responseBody };
  }

  it("creates an app session with the configured password and does not authorize YouTube", async () => {
    setAppPasswordEnvironment();
    vi.resetModules();
    const { handleAuthPassword, handleYoutubeUploadSession } = await import("./auth.js");
    const passwordResponse = mockResponse();

    await handleAuthPassword(
      mockRequest({ password: "a".repeat(32) }),
      passwordResponse.response,
    );

    expect(passwordResponse.response.statusCode).toBe(200);
    const setCookies = passwordResponse.headers.get("set-cookie");
    const sessionCookie = Array.isArray(setCookies)
      ? setCookies.find((value) => value.startsWith("still_app_session="))
      : setCookies;
    expect(sessionCookie).toContain("still_app_session=");
    expect(sessionCookie).toContain("Max-Age=2592000");

    const youtubeResponse = mockResponse();
    await handleYoutubeUploadSession(
      mockRequest({}, sessionCookie),
      youtubeResponse.response,
    );
    expect(youtubeResponse.response.statusCode).toBe(403);
    expect(youtubeResponse.body()).toContain("Connect Google");
  });

  it("rejects an incorrect app password", async () => {
    setAppPasswordEnvironment();
    vi.resetModules();
    const { handleAuthPassword } = await import("./auth.js");
    const response = mockResponse();

    await handleAuthPassword(mockRequest({ password: "wrong-password" }), response.response);

    expect(response.response.statusCode).toBe(401);
    expect(response.headers.has("set-cookie")).toBe(false);
  });
});

describe("Vercel OAuth callback origin", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("uses the Vercel production domain for OAuth when APP_ORIGIN is localhost", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "fbclipper.vercel.app");
    vi.stubEnv("VERCEL_URL", "fbclipper-abc123.vercel.app");
    vi.stubEnv("APP_ORIGIN", "http://localhost:5173");
    vi.stubEnv("GOOGLE_CLIENT_ID", "client-id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "client-secret");
    vi.stubEnv("YOUTUBE_OWNER_CHANNEL_ID", `UC${"a".repeat(22)}`);
    vi.stubEnv("APP_SESSION_SECRET", "s".repeat(48));
    vi.stubEnv("YOUTUBE_TOKEN_ENCRYPTION_KEY", Buffer.alloc(32).toString("base64"));
    vi.stubEnv("R2_BUCKET_NAME", "test-bucket");
    vi.stubEnv("R2_ACCOUNT_ID", "account");
    vi.stubEnv("R2_ACCESS_KEY_ID", "access-key");
    vi.stubEnv("R2_SECRET_ACCESS_KEY", "secret-key");
    vi.stubEnv("YOUTUBE_TOKEN_BUCKET_NAME", "");
    vi.resetModules();
    const { handleAuthStart } = await import("./auth.js");
    const response = {
      statusCode: 0,
      setHeader: vi.fn(),
      end: vi.fn(),
    } as unknown as ServerResponse;
    const request = {
      url: "/api/auth/start",
      headers: {},
    } as IncomingMessage;

    handleAuthStart(request, response);

    const location = new URL(String(vi.mocked(response.setHeader).mock.calls
      .find(([name]) => name === "Location")?.[1]));
    expect(location.searchParams.get("redirect_uri"))
      .toBe("https://fbclipper.vercel.app/api/auth/callback");
    expect(location.searchParams.has("prompt")).toBe(false);

    const reconnectResponse = {
      statusCode: 0,
      setHeader: vi.fn(),
      end: vi.fn(),
    } as unknown as ServerResponse;
    handleAuthStart({
      url: "/api/auth/start?consent=1",
      headers: {},
    } as IncomingMessage, reconnectResponse);
    const reconnectLocation = new URL(String(vi.mocked(reconnectResponse.setHeader).mock.calls
      .find(([name]) => name === "Location")?.[1]));
    expect(reconnectLocation.searchParams.get("prompt")).toBe("consent");
  });
});

describe("YouTube upload URL validation", () => {
  afterEach(() => vi.unstubAllGlobals());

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

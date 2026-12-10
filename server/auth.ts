import {
  createHash,
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  readJsonBody,
  readYoutubeTokenCiphertext,
  saveYoutubeTokenCiphertext,
  sendJson,
  youtubeTokenStorageConfigured,
} from "./core.js";
import { matchesYoutubeChannel } from "./youtubeChannel.js";

const SESSION_COOKIE = "still_app_session";
const OAUTH_STATE_COOKIE = "still_google_oauth_state";
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
const YOUTUBE_CHANNELS_URL = "https://youtube.googleapis.com/youtube/v3/channels";
const YOUTUBE_UPLOAD_SCOPE = "https://www.googleapis.com/auth/youtube.upload";
const YOUTUBE_READONLY_SCOPE = "https://www.googleapis.com/auth/youtube.readonly";
const CLIENT_ID = process.env.GOOGLE_CLIENT_ID ?? "";
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET ?? "";
const OWNER_CHANNEL_ID = (process.env.YOUTUBE_OWNER_CHANNEL_ID ?? "").trim();
const SESSION_SECRET = process.env.APP_SESSION_SECRET ?? "";
const APP_ACCESS_PASSWORD = process.env.APP_ACCESS_PASSWORD ?? "";
const APP_ORIGIN_VALUE = process.env.APP_ORIGIN ?? "";
const TOKEN_ENCRYPTION_KEY = Buffer.from(process.env.YOUTUBE_TOKEN_ENCRYPTION_KEY ?? "", "base64");
const configuredAppOrigin = parseOrigin(APP_ORIGIN_VALUE);
const vercelHost = process.env.VERCEL_ENV === "production"
  ? process.env.VERCEL_PROJECT_PRODUCTION_URL ?? process.env.VERCEL_URL
  : process.env.VERCEL_URL ?? process.env.VERCEL_PROJECT_PRODUCTION_URL;
const vercelAppOrigin = vercelHost ? parseOrigin(`https://${vercelHost}`) : null;
const APP_ORIGIN = process.env.VERCEL === "1"
  ? configuredAppOrigin && !isLocalOrigin(configuredAppOrigin)
    ? configuredAppOrigin
    : vercelAppOrigin ?? configuredAppOrigin
  : configuredAppOrigin;
const SECURE_COOKIE = APP_ORIGIN?.startsWith("https://") ?? true;

export const appAuthConfigured = Boolean(
  CLIENT_ID
  && CLIENT_SECRET
  && /^UC[\w-]{22}$/.test(OWNER_CHANNEL_ID)
  && SESSION_SECRET.length >= 32
  && APP_ORIGIN
  && youtubeTokenStorageConfigured
  && TOKEN_ENCRYPTION_KEY.length === 32,
);

const appPasswordConfigured = Boolean(
  APP_ACCESS_PASSWORD.length >= 24
  && SESSION_SECRET.length >= 32
  && APP_ORIGIN,
);
const appAccessConfigured = appAuthConfigured || appPasswordConfigured;

interface AppSession {
  authType: "google" | "password";
  email: string | null;
  channelId: string | null;
  expiresAt: number;
}

function parseOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

function isLocalOrigin(origin: string): boolean {
  const hostname = new URL(origin).hostname;
  return hostname === "localhost" || hostname === "127.0.0.1";
}

function sign(value: string): string {
  return createHmac("sha256", SESSION_SECRET).update(value).digest("base64url");
}

function timingSafeStringEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function cookieValue(req: IncomingMessage, name: string): string | null {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return null;
  for (const cookie of cookieHeader.split(";")) {
    const separator = cookie.indexOf("=");
    if (separator < 0 || cookie.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(cookie.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

function cookie(name: string, value: string, maxAge: number): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${SECURE_COOKIE ? "; Secure" : ""}`;
}

function clearCookie(name: string): string {
  return cookie(name, "", 0);
}

function appendCookie(res: ServerResponse, value: string): void {
  const current = res.getHeader("Set-Cookie");
  const cookies = Array.isArray(current) ? current.map(String) : current ? [String(current)] : [];
  res.setHeader("Set-Cookie", [...cookies, value]);
}

function setSessionCookie(
  res: ServerResponse,
  authType: AppSession["authType"],
  email: string | null,
  channelId: string | null,
): void {
  const payload = Buffer.from(JSON.stringify({
    authType,
    email,
    channelId,
    expiresAt: Date.now() + SESSION_MAX_AGE_SECONDS * 1000,
  } satisfies AppSession)).toString("base64url");
  appendCookie(res, cookie(SESSION_COOKIE, `${payload}.${sign(payload)}`, SESSION_MAX_AGE_SECONDS));
}

export function getAppSession(req: IncomingMessage): AppSession | null {
  if (!SESSION_SECRET) return null;
  const value = cookieValue(req, SESSION_COOKIE);
  if (!value) return null;
  const separator = value.lastIndexOf(".");
  if (separator < 1) return null;

  const payload = value.slice(0, separator);
  if (!timingSafeStringEqual(value.slice(separator + 1), sign(payload))) return null;

  try {
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as AppSession;
    if (!Number.isFinite(session.expiresAt) || session.expiresAt <= Date.now()) return null;
    if (
      session.authType === "google"
      && appAuthConfigured
      && typeof session.email === "string"
      && session.channelId === OWNER_CHANNEL_ID
    ) return session;
    if (
      session.authType === "password"
      && appPasswordConfigured
      && session.email === null
      && session.channelId === null
    ) return session;
    return null;
  } catch {
    return null;
  }
}

export function requireAppSession(req: IncomingMessage, res: ServerResponse): boolean {
  if (!appAccessConfigured) {
    sendJson(res, 503, { error: "App sign-in is not configured." });
    return false;
  }
  if (!getAppSession(req)) {
    sendJson(res, 401, { error: "Sign in to continue." });
    return false;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    if (req.headers.origin !== APP_ORIGIN) {
      sendJson(res, 403, { error: "This request origin isn't allowed." });
      return false;
    }
  }
  return true;
}

function requireGoogleSession(req: IncomingMessage, res: ServerResponse): boolean {
  if (!requireAppSession(req, res)) return false;
  if (getAppSession(req)?.authType !== "google") {
    sendJson(res, 403, { error: "Connect Google to upload videos to YouTube." });
    return false;
  }
  return true;
}

export async function getYoutubeRefreshToken(): Promise<string | null> {
  const ciphertext = await readYoutubeTokenCiphertext();
  if (!ciphertext) return null;

  try {
    const iv = ciphertext.subarray(0, 12);
    const authTag = ciphertext.subarray(12, 28);
    const encrypted = ciphertext.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", TOKEN_ENCRYPTION_KEY, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("The stored YouTube connection could not be decrypted. Reconnect YouTube.");
  }
}

async function saveYoutubeRefreshToken(refreshToken: string): Promise<void> {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", TOKEN_ENCRYPTION_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(refreshToken, "utf8"), cipher.final()]);
  const ciphertext = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
  await saveYoutubeTokenCiphertext(ciphertext);
}

async function selectedYoutubeChannelMatchesOwner(accessToken: string): Promise<boolean> {
  const response = await fetch(`${YOUTUBE_CHANNELS_URL}?part=id&mine=true`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    console.error("YouTube channel verification request failed:", { status: response.status });
    throw new Error("Could not verify the selected YouTube channel.");
  }
  const channels: unknown = await response.json();
  return matchesYoutubeChannel(channels, OWNER_CHANNEL_ID);
}

function redirectToApp(res: ServerResponse, result: "connected" | "failed"): void {
  const location = new URL("/", APP_ORIGIN ?? "http://localhost");
  location.searchParams.set("googleAuth", result);
  res.statusCode = 303;
  res.setHeader("Location", location.toString());
  res.setHeader("Cache-Control", "no-store");
  res.end();
}

export function handleAuthStatus(req: IncomingMessage, res: ServerResponse): void {
  const session = appAccessConfigured ? getAppSession(req) : null;
  sendJson(res, 200, {
    googleConfigured: appAuthConfigured,
    passwordConfigured: appPasswordConfigured,
    authenticated: Boolean(session),
    googleAuthenticated: session?.authType === "google",
    email: session?.authType === "google" ? session.email : null,
  });
}

export async function handleAuthPassword(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!appPasswordConfigured || !appAccessConfigured) {
    sendJson(res, 503, { error: "App password sign-in is not configured." });
    return;
  }
  if (req.headers.origin !== APP_ORIGIN) {
    sendJson(res, 403, { error: "This request origin isn't allowed." });
    return;
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: "The sign-in request is invalid." });
    return;
  }
  const password = typeof body.password === "string" && body.password.length <= 256
    ? body.password
    : "";
  const passwordHash = createHash("sha256").update(password).digest();
  const configuredHash = createHash("sha256").update(APP_ACCESS_PASSWORD).digest();
  if (!timingSafeEqual(passwordHash, configuredHash)) {
    sendJson(res, 401, { error: "The app password is incorrect." });
    return;
  }

  setSessionCookie(res, "password", null, null);
  sendJson(res, 200, { success: true });
}

export function handleAuthStart(req: IncomingMessage, res: ServerResponse): void {
  if (!appAuthConfigured || !APP_ORIGIN) {
    sendJson(res, 503, { error: "Google sign-in is not configured." });
    return;
  }

  const consent = new URL(req.url ?? "/", APP_ORIGIN).searchParams.get("consent") === "1";
  const state = randomBytes(32).toString("base64url");
  const redirectUri = new URL("/api/auth/callback", APP_ORIGIN).toString();
  const authorization = new URL(GOOGLE_AUTH_URL);
  const authorizationParams = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: `openid email ${YOUTUBE_UPLOAD_SCOPE} ${YOUTUBE_READONLY_SCOPE}`,
    access_type: "offline",
    state,
  });
  if (consent) authorizationParams.set("prompt", "consent");
  authorization.search = authorizationParams.toString();

  res.statusCode = 302;
  res.setHeader("Location", authorization.toString());
  res.setHeader("Set-Cookie", cookie(OAUTH_STATE_COOKIE, state, 10 * 60));
  res.setHeader("Cache-Control", "no-store");
  res.end();
}

export async function handleAuthCallback(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const requestUrl = new URL(req.url ?? "/", APP_ORIGIN ?? "http://localhost");
  const returnedState = requestUrl.searchParams.get("state") ?? "";
  const savedState = cookieValue(req, OAUTH_STATE_COOKIE) ?? "";
  appendCookie(res, clearCookie(OAUTH_STATE_COOKIE));

  if (
    !appAuthConfigured
    || !returnedState
    || !savedState
    || !timingSafeStringEqual(returnedState, savedState)
  ) {
    console.warn("Google OAuth callback rejected: configuration or state validation failed.");
    redirectToApp(res, "failed");
    return;
  }

  const code = requestUrl.searchParams.get("code");
  if (!code || requestUrl.searchParams.has("error")) {
    const googleError = requestUrl.searchParams.get("error");
    console.warn("Google OAuth callback rejected:", googleError
      ? "Google returned an OAuth error."
      : "authorization code missing.");
    redirectToApp(res, "failed");
    return;
  }

  try {
    const redirectUri = new URL("/api/auth/callback", APP_ORIGIN!).toString();
    const tokenResponse = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const tokenData = await tokenResponse.json() as {
      access_token?: string;
      refresh_token?: string;
      scope?: string;
      error?: string;
    };
    if (!tokenResponse.ok || !tokenData.access_token) {
      console.error("Google OAuth token exchange failed:", {
        status: tokenResponse.status,
        error: tokenData.error ?? "access token missing",
      });
      throw new Error("Google token exchange failed.");
    }
    const grantedScopes = tokenData.scope?.split(/\s+/) ?? [];
    if (!grantedScopes.includes(YOUTUBE_UPLOAD_SCOPE) || !grantedScopes.includes(YOUTUBE_READONLY_SCOPE)) {
      console.warn("Google OAuth callback rejected: YouTube upload or channel verification permission was not granted.");
      throw new Error("YouTube upload and channel verification permissions are required.");
    }

    const profileResponse = await fetch(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
      signal: AbortSignal.timeout(15_000),
    });
    const profile = await profileResponse.json() as {
      email?: string;
      email_verified?: boolean;
    };
    const email = profile.email?.trim().toLowerCase();
    if (!profileResponse.ok || !profile.email_verified || !email) {
      console.warn("Google OAuth callback rejected: account verification failed.", {
        status: profileResponse.status,
        emailVerified: Boolean(profile.email_verified),
      });
      redirectToApp(res, "failed");
      return;
    }

    if (!(await selectedYoutubeChannelMatchesOwner(tokenData.access_token))) {
      console.warn("Google OAuth callback rejected: selected YouTube channel isn't the configured owner channel.", {
        profileEmailPresent: Boolean(email),
      });
      redirectToApp(res, "failed");
      return;
    }

    const refreshToken = tokenData.refresh_token ?? await getYoutubeRefreshToken();
    if (!refreshToken) throw new Error("Google did not return a refresh token. Reconnect with consent.");

    if (!tokenData.refresh_token) {
      const existingTokenResponse = await fetch(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
          refresh_token: refreshToken,
          grant_type: "refresh_token",
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const existingTokenData = await existingTokenResponse.json() as { access_token?: string };
      if (
        !existingTokenResponse.ok
        || !existingTokenData.access_token
        || !(await selectedYoutubeChannelMatchesOwner(existingTokenData.access_token))
      ) {
        throw new Error("The stored YouTube connection belongs to a different channel. Reconnect with consent.");
      }
    }

    await saveYoutubeRefreshToken(refreshToken);
    setSessionCookie(res, "google", email, OWNER_CHANNEL_ID);
    redirectToApp(res, "connected");
  } catch (error) {
    console.error("Google OAuth callback failed:", error instanceof Error ? error.message : "Unknown");
    redirectToApp(res, "failed");
  }
}

export function handleAuthLogout(req: IncomingMessage, res: ServerResponse): void {
  if (!requireAppSession(req, res)) return;
  appendCookie(res, clearCookie(SESSION_COOKIE));
  sendJson(res, 200, { success: true });
}

export async function handleYoutubeUploadSession(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireGoogleSession(req, res)) return;
  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: "The YouTube upload request is invalid." });
    return;
  }
  if (body.action === "verify") {
    const result = await verifyYoutubeUploadSession(
      body.uploadUrl,
      body.accessToken,
      body.fileSize,
    );
    if ("id" in result) {
      sendJson(res, 200, { id: result.id });
    } else {
      sendJson(res, result.status, { error: result.error });
    }
    return;
  }
  await createYoutubeUploadSession(res, body);
}

export async function verifyYoutubeUploadSession(
  uploadUrlValue: unknown,
  accessTokenValue: unknown,
  fileSizeValue: unknown,
): Promise<{ id: string } | { status: number; error: string }> {
  const uploadUrl = typeof uploadUrlValue === "string" ? uploadUrlValue : "";
  const accessToken = typeof accessTokenValue === "string" ? accessTokenValue : "";
  const fileSize = Number(fileSizeValue);
  let url: URL | null = null;
  try {
    url = new URL(uploadUrl);
  } catch {
    url = null;
  }
  if (
    !url
    || url.origin !== "https://www.googleapis.com"
    || url.pathname !== "/upload/youtube/v3/videos"
    || url.searchParams.get("uploadType") !== "resumable"
    || !url.searchParams.get("upload_id")
    || !accessToken
    || accessToken.length > 4096
    || !Number.isSafeInteger(fileSize)
    || fileSize < 1
    || fileSize > 500 * 1024 * 1024
  ) {
    return { status: 400, error: "The YouTube upload session is invalid." };
  }

  try {
    const response = await fetch(url, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Length": "0",
        "Content-Range": `bytes */${fileSize}`,
      },
      body: new Uint8Array(),
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 308) {
      return { status: 409, error: "YouTube hasn't completed this upload yet. Retry the video." };
    }

    const data = await response.json().catch(() => null) as
      | { id?: unknown; error?: { message?: unknown } }
      | null;
    if (!response.ok) {
      const message = typeof data?.error?.message === "string"
        ? data.error.message
        : "YouTube couldn't verify the upload.";
      return { status: response.status === 404 ? 410 : 502, error: message };
    }
    if (typeof data?.id !== "string" || !data.id) {
      return { status: 502, error: "YouTube returned no video ID for the completed upload." };
    }
    return { id: data.id };
  } catch (error) {
    console.error("YouTube upload verification failed:", error instanceof Error ? error.name : "Unknown");
    return { status: 502, error: "Could not verify whether YouTube received this video." };
  }
}

async function createYoutubeUploadSession(
  res: ServerResponse,
  body: Record<string, unknown>,
): Promise<void> {
  if (!youtubeTokenStorageConfigured || TOKEN_ENCRYPTION_KEY.length !== 32) {
    sendJson(res, 503, { error: "YouTube token storage is not configured." });
    return;
  }

  const title = typeof body.title === "string" ? body.title.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const privacyStatus = body.privacyStatus;
  const fileSize = Number(body.fileSize);
  const publishAt = typeof body.publishAt === "string" ? body.publishAt : "";
  if (!title || title.length > 100 || description.length > 5000) {
    sendJson(res, 400, { error: "Enter a YouTube title of 1–100 characters and a description under 5,000 characters." });
    return;
  }
  if (!["private", "unlisted", "public"].includes(String(privacyStatus))) {
    sendJson(res, 400, { error: "Choose a valid YouTube visibility setting." });
    return;
  }
  if (!Number.isSafeInteger(fileSize) || fileSize < 1 || fileSize > 500 * 1024 * 1024) {
    sendJson(res, 400, { error: "The video file size is invalid or exceeds 500 MB." });
    return;
  }

  let scheduledAt: string | null = null;
  if (publishAt) {
    const scheduleDate = new Date(publishAt);
    if (Number.isNaN(scheduleDate.getTime()) || scheduleDate.getTime() < Date.now() + 5 * 60_000) {
      sendJson(res, 400, { error: "Choose a YouTube publish time at least five minutes from now." });
      return;
    }
    scheduledAt = scheduleDate.toISOString();
  }

  try {
    const refreshToken = await getYoutubeRefreshToken();
    if (!refreshToken) {
      sendJson(res, 409, { error: "YouTube isn't connected. Sign in again to authorize uploads." });
      return;
    }

    const accessResponse = await fetch(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const accessData = await accessResponse.json() as {
      access_token?: string;
      refresh_token?: string;
    };
    if (!accessResponse.ok || !accessData.access_token) {
      sendJson(res, 401, { error: "YouTube authorization expired. Sign in again to reconnect." });
      return;
    }
    if (accessData.refresh_token) await saveYoutubeRefreshToken(accessData.refresh_token);

    const status: Record<string, string> = {
      privacyStatus: scheduledAt ? "private" : String(privacyStatus),
    };
    if (scheduledAt) status.publishAt = scheduledAt;
    const metadata = {
      snippet: { title, description, categoryId: "22" },
      status,
    };
    const youtubeResponse = await fetch(
      "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessData.access_token}`,
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Length": String(fileSize),
          "X-Upload-Content-Type": "video/mp4",
        },
        body: JSON.stringify(metadata),
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!youtubeResponse.ok) {
      const errorBody = await youtubeResponse.json().catch(() => null) as
        | { error?: { message?: string } }
        | null;
      sendJson(res, youtubeResponse.status === 401 ? 401 : 502, {
        error: errorBody?.error?.message ?? "YouTube refused the upload request.",
      });
      return;
    }

    const uploadUrl = youtubeResponse.headers.get("location");
    if (!uploadUrl || new URL(uploadUrl).origin !== "https://www.googleapis.com") {
      throw new Error("YouTube returned an invalid resumable upload URL.");
    }
    res.setHeader("Cache-Control", "no-store");
    sendJson(res, 200, {
      uploadUrl,
      accessToken: accessData.access_token,
      publishAt: scheduledAt,
    });
  } catch (error) {
    console.error("YouTube upload session error:", error instanceof Error ? error.message : "Unknown");
    sendJson(res, 502, { error: "Could not start the YouTube upload." });
  }
}

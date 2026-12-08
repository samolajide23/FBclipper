import type { IncomingMessage, ServerResponse } from "node:http";
import {
  handleAuthCallback,
  handleAuthLogout,
  handleAuthStart,
  handleAuthStatus,
  handleYoutubeUploadSession,
  requireAppSession,
} from "./auth.js";
import {
  MEDIA_CONFIG_ERROR,
  bufferApiKey,
  callDownloader,
  downloaderConfigured,
  downloaderBaseUrl,
  clipExists,
  clipPublicUrl,
  createBufferPost,
  getBufferChannels,
  getBufferOrgs,
  isClipKey,
  mediaConfigured,
  presignClipUpload,
  readJsonBody,
  readString,
  sendJson,
} from "./core.js";
export {
  handleProject,
  handleProjectClipUpload,
  handleProjects,
} from "./projectHandlers.js";

export function handleHealth(_req: IncomingMessage, res: ServerResponse): void {
  sendJson(res, 200, {
    ok: true,
    mediaConfigured,
    bufferConfigured: Boolean(bufferApiKey),
    downloaderConfigured,
  });
}

export {
  handleAuthCallback,
  handleAuthLogout,
  handleAuthStart,
  handleAuthStatus,
  handleYoutubeUploadSession,
};

const YOUTUBE_URL = /^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i;
const DOWNLOADER_OFF = "Link downloads aren't configured. Set DOWNLOADER_URL to your downloader service.";
const CLIP_WORKER_OFF = "Fast clip processing isn't configured. Set DOWNLOADER_URL to your Render worker.";

export async function handleYouTubeStart(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireAppSession(req, res)) return;
  if (!downloaderConfigured) {
    sendJson(res, 503, { error: DOWNLOADER_OFF });
    return;
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: "The request body is too large." });
    return;
  }

  const url = readString(body.url);
  if (!YOUTUBE_URL.test(url)) {
    sendJson(res, 400, { error: "That isn't a YouTube link." });
    return;
  }

  try {
    const response = await callDownloader("/download", {
      method: "POST",
      body: JSON.stringify({ url }),
    });
    const data = (await response.json().catch(() => null)) as
      | { jobId?: string; error?: string }
      | null;

    if (!response.ok || !data?.jobId) {
      sendJson(res, response.status === 400 ? 400 : 502, {
        error: data?.error ?? "The download service refused that link.",
      });
      return;
    }

    sendJson(res, 202, { jobId: data.jobId });
  } catch {
    console.error("Download service unreachable");
    sendJson(res, 502, { error: "Could not reach the download service." });
  }
}

export async function handleClipWorkerSession(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireAppSession(req, res)) return;
  if (!downloaderConfigured) {
    sendJson(res, 503, { error: CLIP_WORKER_OFF });
    return;
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: "The clip-worker session request is invalid." });
    return;
  }
  const expectedCuts = Number(body.expectedCuts);
  if (!Number.isInteger(expectedCuts) || expectedCuts < 1 || expectedCuts > 100) {
    sendJson(res, 400, { error: "The number of clips is invalid." });
    return;
  }

  try {
    const response = await callDownloader("/clip/session", {
      method: "POST",
      body: JSON.stringify({ expectedCuts }),
    }, 60_000);
    const data = (await response.json().catch(() => null)) as
      | { sessionId?: string; sessionToken?: string; error?: string }
      | null;
    if (!response.ok || !data?.sessionId || !data.sessionToken) {
      sendJson(res, response.status >= 400 ? response.status : 502, {
        error: data?.error ?? "The clip worker could not start a session.",
      });
      return;
    }

    sendJson(res, 201, {
      workerUrl: downloaderBaseUrl,
      sessionId: data.sessionId,
      sessionToken: data.sessionToken,
    });
  } catch (error) {
    console.error("Clip worker unreachable:", error instanceof Error ? error.message : "Unknown");
    sendJson(res, 502, { error: "Could not reach the clip worker." });
  }
}

export async function handleYouTubeJob(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireAppSession(req, res)) return;
  if (!downloaderConfigured) {
    sendJson(res, 503, { error: DOWNLOADER_OFF });
    return;
  }

  const requestUrl = new URL(req.url ?? "/", "http://localhost");
  const id = requestUrl.searchParams.get("id") ?? "";
  if (!/^[a-f0-9-]{36}$/i.test(id)) {
    sendJson(res, 400, { error: "Unknown download." });
    return;
  }

  try {
    const response = await callDownloader(`/job/${id}`);
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      sendJson(res, response.status, data ?? { error: "Unknown download." });
      return;
    }
    sendJson(res, 200, data);
  } catch {
    console.error("Download service unreachable");
    sendJson(res, 502, { error: "Could not reach the download service." });
  }
}

export async function handleStatus(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireAppSession(req, res)) return;
  if (!bufferApiKey) {
    sendJson(res, 503, { error: "Buffer API key not configured." });
    return;
  }

  try {
    const orgs = await getBufferOrgs();
    if (orgs.length === 0) {
      sendJson(res, 200, {
        connected: false,
        channels: [],
        selectedChannelId: null,
        mediaConfigured,
        downloaderConfigured,
      });
      return;
    }

    const channels = await getBufferChannels(orgs[0].id);
    const supportedChannels = channels.filter((channel) => channel.service === "facebook");

    sendJson(res, 200, {
      connected: true,
      channels: supportedChannels.map((channel) => ({
        id: channel.id,
        name: channel.displayName || channel.name,
        displayName: channel.displayName ?? channel.name,
        service: channel.service,
      })),
      selectedChannelId: supportedChannels[0]?.id ?? null,
      mediaConfigured,
      downloaderConfigured,
    });
  } catch (error) {
    console.error("Buffer status error:", error instanceof Error ? error.message : "Unknown");
    sendJson(res, 502, { error: "Could not reach the Buffer API." });
  }
}

export async function handlePresign(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireAppSession(req, res)) return;
  if (!mediaConfigured) {
    sendJson(res, 503, { error: MEDIA_CONFIG_ERROR });
    return;
  }

  try {
    sendJson(res, 200, await presignClipUpload());
  } catch (error) {
    console.error("Presign error:", error instanceof Error ? error.message : "Unknown");
    sendJson(res, 502, { error: "Could not prepare the clip upload." });
  }
}

export async function handlePublish(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireAppSession(req, res)) return;
  if (!bufferApiKey) {
    sendJson(res, 503, { error: "Buffer API key not configured." });
    return;
  }
  if (!mediaConfigured) {
    sendJson(res, 503, { error: MEDIA_CONFIG_ERROR });
    return;
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: "The request body is too large." });
    return;
  }

  const key = readString(body.key);
  const channelId = readString(body.channelId);
  const service = readString(body.service);
  const text = readString(body.text) || "New reel";
  const scheduleAt = readString(body.scheduleAt);
  const saveToDraft = body.saveToDraft === true || readString(body.saveToDraft) === "true";

  if (!isClipKey(key)) {
    sendJson(res, 400, { error: "That clip reference isn't valid." });
    return;
  }
  if (!channelId) {
    sendJson(res, 400, { error: "Select a supported Buffer channel to publish to." });
    return;
  }
  if (service !== "facebook") {
    sendJson(res, 400, { error: "Choose a Facebook channel." });
    return;
  }

  let dueAt: string | null = null;
  if (scheduleAt) {
    const when = new Date(scheduleAt);
    if (Number.isNaN(when.getTime())) {
      sendJson(res, 400, { error: "That schedule time isn't a valid date." });
      return;
    }
    if (when.getTime() < Date.now() + 60_000) {
      sendJson(res, 400, { error: "Pick a schedule time at least a minute from now." });
      return;
    }
    dueAt = when.toISOString();
  }

  try {
    if (!(await clipExists(key))) {
      sendJson(res, 400, { error: "The clip hasn't finished uploading yet." });
      return;
    }

    const result = await createBufferPost({
      channelId,
      service,
      text,
      mediaUrl: clipPublicUrl(key),
      dueAt,
      saveToDraft,
    });

    if (result.error) {
      sendJson(res, 400, { error: result.error });
      return;
    }

    // The object is kept: Buffer downloads the file after the mutation returns.
    sendJson(res, 200, { success: true, postId: result.postId, scheduledFor: dueAt });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Publishing failed.";
    console.error("Buffer publish error:", message);
    sendJson(res, 502, { error: message });
  }
}

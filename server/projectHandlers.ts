import type { IncomingMessage, ServerResponse } from "node:http";
import { requireAppSession } from "./auth.js";
import {
  clipPublicUrl,
  deleteProjectObjects,
  isProjectId,
  isProjectClipKey,
  listProjectManifests,
  presignProjectClipUpload,
  readJsonBody,
  readProjectManifest,
  sendJson,
  writeProjectManifest,
} from "./core.js";
import {
  PROJECT_CAPTION_MAX_LENGTH,
  PROJECT_NAME_MAX_LENGTH,
  PROJECT_SOURCE_NAME_MAX_LENGTH,
} from "../src/projectTypes.js";
import type { ProjectClipRecord, ProjectMetadataUpdate, ProjectRecord } from "../src/projectTypes.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length <= maxLength;
}

function isFiniteNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function isDelivery(value: unknown): boolean {
  return isRecord(value)
    && isString(value.channelId, 300)
    && isString(value.channelName, 300)
    && (value.postId === null || isString(value.postId, 300))
    && ["draft", "scheduled", "queued"].includes(String(value.status))
    && isFiniteNumber(value.createdAt, 0, Number.MAX_SAFE_INTEGER);
}

function isProjectClip(value: unknown, projectId: string, index: number): value is ProjectClipRecord {
  return isRecord(value)
    && isString(value.key, 500)
    && isProjectClipKey(value.key, projectId, index)
    && value.publicUrl === clipPublicUrl(value.key)
    && isFiniteNumber(value.start, 0, 24 * 60 * 60)
    && isFiniteNumber(value.end, value.start, 24 * 60 * 60)
    && Array.isArray(value.bufferDeliveries)
    && value.bufferDeliveries.every(isDelivery)
    && (value.youtubeVideoId === undefined || isString(value.youtubeVideoId, 300));
}

export function isProjectRecord(value: unknown): value is ProjectRecord {
  if (!isRecord(value) || typeof value.id !== "string" || !isProjectId(value.id)) return false;
  const projectId = value.id;
  return isString(value.fingerprint, 128)
    && isString(value.name, PROJECT_NAME_MAX_LENGTH)
    && value.name.trim().length > 0
    && ["in_progress", "done"].includes(String(value.status))
    && isFiniteNumber(value.updatedAt, 0, Number.MAX_SAFE_INTEGER)
    && isString(value.sourceName, PROJECT_SOURCE_NAME_MAX_LENGTH)
    && isFiniteNumber(value.sourceSize, 0, 500 * 1024 * 1024)
    && isFiniteNumber(value.duration, 0, 24 * 60 * 60)
    && isFiniteNumber(value.sourceWidth, 0, 100_000)
    && isFiniteNumber(value.sourceHeight, 0, 100_000)
    && isFiniteNumber(value.sectionLength, 1, 3600)
    && isString(value.caption, PROJECT_CAPTION_MAX_LENGTH)
    && typeof value.captionTouched === "boolean"
    && isString(value.hookWords, 200)
    && isString(value.scheduleAt, 64)
    && ["private", "unlisted", "public"].includes(String(value.youtubePrivacy))
    && isRecord(value.clips)
    && Object.entries(value.clips).every(([index, clip]) =>
      /^[1-9]\d{0,2}$/.test(index) && isProjectClip(clip, projectId, Number(index)))
    && (value.legacy === undefined || typeof value.legacy === "boolean");
}

async function getStoredProject(projectId: string): Promise<ProjectRecord | null> {
  const project = await readProjectManifest(projectId);
  if (project && (!isProjectRecord(project) || project.id !== projectId)) {
    throw new Error("The stored project manifest is invalid.");
  }
  return project;
}

export function mergeProjectUpdate(
  project: ProjectRecord,
  update: Record<string, unknown>,
): ProjectRecord | null {
  const metadataKeys: (keyof ProjectMetadataUpdate)[] = [
    "name", "status", "sourceName", "sourceSize", "duration", "sourceWidth",
    "sourceHeight", "sectionLength", "caption", "captionTouched", "hookWords",
    "scheduleAt", "youtubePrivacy", "legacy",
  ];
  const metadata: Record<string, unknown> = {};
  for (const key of metadataKeys) {
    if (key in update) metadata[key] = update[key];
  }
  const next = { ...project, ...metadata, updatedAt: Date.now() };

  if ("clip" in update) {
    if (!isRecord(update.clip) || !Number.isSafeInteger(update.clip.index)) return null;
    const index = Number(update.clip.index);
    if (index < 1 || index > 1000 || !isProjectClip(update.clip.asset, project.id, index)) return null;
    next.clips = { ...project.clips, [index]: update.clip.asset };
  }

  return isProjectRecord(next) ? next : null;
}

export async function handleProjects(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!requireAppSession(req, res)) return;
  if (req.method === "GET") {
    try {
      const projects = await listProjectManifests();
      if (!projects.every(isProjectRecord)) throw new Error("A stored project manifest is invalid.");
      sendJson(res, 200, { projects });
    } catch (error) {
      console.error("Project listing failed:", error instanceof Error ? error.message : "Unknown");
      sendJson(res, 502, { error: "Could not load projects from cloud storage. Check R2 list and read permissions." });
    }
    return;
  }
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "Method not allowed." });
    return;
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: "The project request is too large or invalid." });
    return;
  }
  switch (body.action) {
    case "create":
      await createProject(body.project, res);
      return;
    case "update":
      await updateProject(body, res);
      return;
    case "delete":
      await removeProject(body.projectId, res);
      return;
    case "clip-upload-url":
      await createProjectClipUploadUrl(body.projectId, body.index, res);
      return;
    default:
      sendJson(res, 400, { error: "Choose a valid project operation." });
  }
}

async function createProject(value: unknown, res: ServerResponse): Promise<void> {
  if (!isProjectRecord(value)) {
    sendJson(res, 400, { error: "The project details are invalid." });
    return;
  }
  try {
    if (await getStoredProject(value.id)) {
      sendJson(res, 409, { error: "A project with that ID already exists." });
      return;
    }
    await writeProjectManifest(value);
    sendJson(res, 201, { project: value });
  } catch (error) {
    console.error("Project creation failed:", error instanceof Error ? error.message : "Unknown");
    sendJson(res, 502, { error: "Could not save this project to cloud storage." });
  }
}

async function updateProject(body: Record<string, unknown>, res: ServerResponse): Promise<void> {
  const projectId = typeof body.projectId === "string" ? body.projectId : "";
  if (!isProjectId(projectId) || !isRecord(body.update)) {
    sendJson(res, 400, { error: "The project update is invalid." });
    return;
  }
  try {
    const project = await getStoredProject(projectId);
    if (!project) {
      sendJson(res, 404, { error: "Project not found." });
      return;
    }
    const updated = mergeProjectUpdate(project, body.update);
    if (!updated) {
      sendJson(res, 400, { error: "The project update is invalid." });
      return;
    }
    await writeProjectManifest(updated);
    sendJson(res, 200, { project: updated });
  } catch (error) {
    console.error("Project update failed:", error instanceof Error ? error.message : "Unknown");
    sendJson(res, 502, { error: "Could not save the project update to cloud storage." });
  }
}

async function removeProject(value: unknown, res: ServerResponse): Promise<void> {
  const projectId = typeof value === "string" ? value : "";
  if (!isProjectId(projectId)) {
    sendJson(res, 400, { error: "The project ID is invalid." });
    return;
  }
  try {
    if (!(await getStoredProject(projectId))) {
      sendJson(res, 404, { error: "Project not found." });
      return;
    }
    await deleteProjectObjects(projectId);
    sendJson(res, 200, { success: true });
  } catch (error) {
    console.error("Project deletion failed:", error instanceof Error ? error.message : "Unknown");
    sendJson(res, 502, { error: "Could not delete the project from cloud storage." });
  }
}

async function createProjectClipUploadUrl(
  projectValue: unknown,
  indexValue: unknown,
  res: ServerResponse,
): Promise<void> {
  const projectId = typeof projectValue === "string" ? projectValue : "";
  const index = Number(indexValue);
  if (!isProjectId(projectId) || !Number.isSafeInteger(index) || index < 1 || index > 1000) {
    sendJson(res, 400, { error: "The project clip reference is invalid." });
    return;
  }
  try {
    if (!(await getStoredProject(projectId))) {
      sendJson(res, 404, { error: "Project not found." });
      return;
    }
    sendJson(res, 200, await presignProjectClipUpload(projectId, index));
  } catch (error) {
    console.error("Project clip upload URL failed:", error instanceof Error ? error.message : "Unknown");
    sendJson(res, 502, { error: "Could not prepare cloud storage for this clip." });
  }
}

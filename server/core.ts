import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import dotenv from "dotenv";
import type { ProjectRecord } from "../src/projectTypes.js";

dotenv.config({ path: ".env.local" });

export const bufferApiKey = process.env.BUFFER_API_KEY ?? "";
const r2AccountId = process.env.R2_ACCOUNT_ID ?? "";
const r2BucketName = process.env.R2_BUCKET_NAME ?? "";
const r2AccessKeyId = process.env.R2_ACCESS_KEY_ID ?? "";
const r2SecretAccessKey = process.env.R2_SECRET_ACCESS_KEY ?? "";
const r2PublicBaseUrl = (process.env.R2_PUBLIC_BASE_URL ?? "").replace(/\/+$/, "");

export const downloaderBaseUrl = (process.env.DOWNLOADER_URL ?? "").replace(/\/+$/, "");
const downloaderToken = process.env.DOWNLOADER_TOKEN ?? "";

/** The yt-dlp service is optional: without it the app only takes uploaded files. */
export const downloaderConfigured = Boolean(downloaderBaseUrl);

const CLIP_KEY_PATTERN = /^clips\/reel-[a-f0-9]{16}\.mp4$/;

const missingMediaVars = [
  { name: "R2_ACCOUNT_ID", value: r2AccountId },
  { name: "R2_BUCKET_NAME", value: r2BucketName },
  { name: "R2_ACCESS_KEY_ID", value: r2AccessKeyId },
  { name: "R2_SECRET_ACCESS_KEY", value: r2SecretAccessKey },
  { name: "R2_PUBLIC_BASE_URL", value: r2PublicBaseUrl },
]
  .filter(({ value }) => !value)
  .map(({ name }) => name);

export const mediaConfigured = missingMediaVars.length === 0;
export const MEDIA_CONFIG_ERROR = `Clip hosting is not configured. Add ${missingMediaVars.join(", ")} to the environment.`;
const youtubeTokenBucketName = process.env.YOUTUBE_TOKEN_BUCKET_NAME || r2BucketName;

const r2Client = new S3Client({
  region: "auto",
  endpoint: `https://${r2AccountId}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: r2AccessKeyId,
    secretAccessKey: r2SecretAccessKey,
  },
});

/* ─── HTTP helpers ─── */

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > 64 * 1024) throw new Error("Request body too large.");
    chunks.push(buffer);
  }

  if (size === 0) return {};

  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/* ─── Download service ─── */

export async function callDownloader(
  path: string,
  init: RequestInit = {},
  timeoutMs = 25_000,
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  if (downloaderToken) headers.set("Authorization", `Bearer ${downloaderToken}`);

  return fetch(`${downloaderBaseUrl}${path}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/* ─── R2 ─── */

/**
 * Hands the browser a one-shot PUT URL so a multi-megabyte clip never passes
 * through a serverless function (Vercel caps request bodies at 4.5 MB).
 * The bucket needs a CORS rule allowing PUT from the site origin.
 */
export async function presignClipUpload(): Promise<{
  key: string;
  uploadUrl: string;
  publicUrl: string;
}> {
  const key = `clips/reel-${randomBytes(8).toString("hex")}.mp4`;
  const uploadUrl = await getSignedUrl(
    r2Client,
    new PutObjectCommand({
      Bucket: r2BucketName,
      Key: key,
      ContentType: "video/mp4",
    }),
    { expiresIn: 900 },
  );

  return { key, uploadUrl, publicUrl: `${r2PublicBaseUrl}/${key}` };
}

const PROJECT_ID_PATTERN = /^[a-f0-9-]{36}$/i;

export function isProjectId(value: string): boolean {
  return PROJECT_ID_PATTERN.test(value);
}

function projectPrefix(projectId: string): string {
  if (!isProjectId(projectId)) throw new Error("The project ID is invalid.");
  return `projects/${projectId}/`;
}

export function projectClipKey(projectId: string, index: number): string {
  if (!Number.isSafeInteger(index) || index < 1 || index > 1000) {
    throw new Error("The clip number is invalid.");
  }
  return `${projectPrefix(projectId)}clips/${index}-${randomBytes(8).toString("hex")}.mp4`;
}

export function isProjectClipKey(value: string, projectId: string, index: number): boolean {
  if (!isProjectId(projectId) || !Number.isSafeInteger(index) || index < 1 || index > 1000) return false;
  return new RegExp(`^projects/${projectId}/clips/${index}-[a-f0-9]{16}\\.mp4$`, "i").test(value);
}

function projectManifestKey(projectId: string): string {
  return `${projectPrefix(projectId)}manifest.json`;
}

export async function listProjectManifests(): Promise<ProjectRecord[]> {
  if (!mediaConfigured) throw new Error(MEDIA_CONFIG_ERROR);
  const projects: ProjectRecord[] = [];
  let continuationToken: string | undefined;
  do {
    const page = await r2Client.send(new ListObjectsV2Command({
      Bucket: r2BucketName,
      Prefix: "projects/",
      ContinuationToken: continuationToken,
    }));
    for (const object of page.Contents ?? []) {
      if (!object.Key?.match(/^projects\/[a-f0-9-]{36}\/manifest\.json$/i)) continue;
      const projectId = object.Key.split("/")[1];
      if (!projectId) continue;
      const project = await readProjectManifest(projectId);
      if (project) {
        if (project.id !== projectId) throw new Error("The project manifest ID does not match its storage path.");
        projects.push(project);
      }
    }
    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (continuationToken);
  return projects.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function readProjectManifest(projectId: string): Promise<ProjectRecord | null> {
  if (!mediaConfigured) throw new Error(MEDIA_CONFIG_ERROR);
  try {
    const result = await r2Client.send(new GetObjectCommand({
      Bucket: r2BucketName,
      Key: projectManifestKey(projectId),
    }));
    if (!result.Body) throw new Error("The saved project manifest is empty.");
    return JSON.parse(await result.Body.transformToString()) as ProjectRecord;
  } catch (error) {
    if (error instanceof NoSuchKey) return null;
    throw error;
  }
}

export async function writeProjectManifest(project: ProjectRecord): Promise<void> {
  if (!mediaConfigured) throw new Error(MEDIA_CONFIG_ERROR);
  await r2Client.send(new PutObjectCommand({
    Bucket: r2BucketName,
    Key: projectManifestKey(project.id),
    Body: JSON.stringify(project),
    ContentType: "application/json",
    CacheControl: "no-store",
  }));
}

export async function deleteProjectObjects(projectId: string): Promise<void> {
  if (!mediaConfigured) throw new Error(MEDIA_CONFIG_ERROR);
  const prefix = projectPrefix(projectId);
  let continuationToken: string | undefined;
  do {
    const page = await r2Client.send(new ListObjectsV2Command({
      Bucket: r2BucketName,
      Prefix: prefix,
      ContinuationToken: continuationToken,
    }));
    const objects = (page.Contents ?? [])
      .filter((object): object is typeof object & { Key: string } => Boolean(object.Key))
      .map(({ Key }) => ({ Key }));
    for (let offset = 0; offset < objects.length; offset += 1000) {
      const deleted = await r2Client.send(new DeleteObjectsCommand({
        Bucket: r2BucketName,
        Delete: { Objects: objects.slice(offset, offset + 1000), Quiet: true },
      }));
      if (deleted.Errors?.length) throw new Error("R2 could not delete every project object.");
    }
    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (continuationToken);
}

export async function presignProjectClipUpload(
  projectId: string,
  index: number,
): Promise<{ key: string; uploadUrl: string; publicUrl: string }> {
  if (!mediaConfigured) throw new Error(MEDIA_CONFIG_ERROR);
  const key = projectClipKey(projectId, index);
  const uploadUrl = await getSignedUrl(
    r2Client,
    new PutObjectCommand({ Bucket: r2BucketName, Key: key, ContentType: "video/mp4" }),
    { expiresIn: 900 },
  );
  return { key, uploadUrl, publicUrl: clipPublicUrl(key) };
}

export function isClipKey(value: string): boolean {
  return CLIP_KEY_PATTERN.test(value);
}

export async function clipExists(key: string): Promise<boolean> {
  try {
    const head = await r2Client.send(new HeadObjectCommand({ Bucket: r2BucketName, Key: key }));
    return (head.ContentLength ?? 0) > 0;
  } catch {
    return false;
  }
}

export function clipPublicUrl(key: string): string {
  return `${r2PublicBaseUrl}/${key}`;
}

export const youtubeTokenStorageConfigured = Boolean(
  youtubeTokenBucketName && r2AccountId && r2AccessKeyId && r2SecretAccessKey,
);

export async function saveYoutubeTokenCiphertext(ciphertext: Uint8Array): Promise<void> {
  if (!youtubeTokenStorageConfigured) {
    throw new Error("YouTube token storage is not configured.");
  }
  await r2Client.send(new PutObjectCommand({
    Bucket: youtubeTokenBucketName,
    Key: "oauth/refresh-token.enc",
    Body: ciphertext,
    ContentType: "application/octet-stream",
    CacheControl: "no-store",
  }));
}

export async function readYoutubeTokenCiphertext(): Promise<Uint8Array | null> {
  if (!youtubeTokenStorageConfigured) {
    throw new Error("YouTube token storage is not configured.");
  }
  try {
    const result = await r2Client.send(new GetObjectCommand({
      Bucket: youtubeTokenBucketName,
      Key: "oauth/refresh-token.enc",
    }));
    return result.Body ? await result.Body.transformToByteArray() : null;
  } catch (error) {
    if (error instanceof NoSuchKey) return null;
    throw error;
  }
}

/* ─── Buffer (GraphQL) ─── */

export interface BufferChannel {
  id: string;
  name: string;
  displayName?: string;
  service: string;
}

interface BufferGraphQLResponse {
  data?: Record<string, unknown>;
  errors?: { message?: string }[];
}

export async function bufferGraphQL(
  query: string,
  variables?: Record<string, unknown>,
): Promise<BufferGraphQLResponse> {
  const response = await fetch("https://api.buffer.com", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bufferApiKey}`,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Buffer API error (${response.status}): ${text.slice(0, 200)}`);
  }

  return (await response.json()) as BufferGraphQLResponse;
}

export async function getBufferOrgs(): Promise<{ id: string; name: string }[]> {
  const result = await bufferGraphQL(`
    query GetOrganizations {
      account {
        organizations {
          id
          name
        }
      }
    }
  `);

  const account = result.data?.account as
    | { organizations?: { id: string; name: string }[] }
    | undefined;
  return Array.isArray(account?.organizations) ? account.organizations : [];
}

export async function getBufferChannels(orgId: string): Promise<BufferChannel[]> {
  const result = await bufferGraphQL(
    `query GetChannels($organizationId: OrganizationId!) {
      channels(input: { organizationId: $organizationId }) {
        id
        name
        displayName
        service
      }
    }`,
    { organizationId: orgId },
  );

  const channels = result.data?.channels;
  return Array.isArray(channels) ? (channels as BufferChannel[]) : [];
}

const CREATE_POST_MUTATION = `
  mutation CreatePost($input: CreatePostInput!) {
    createPost(input: $input) {
      ... on PostActionSuccess {
        post {
          id
        }
      }
      ... on MutationError {
        message
      }
    }
  }
`;

export async function createBufferPost(params: {
  channelId: string;
  service: string;
  text: string;
  mediaUrl: string;
  dueAt: string | null;
  saveToDraft?: boolean;
}): Promise<{ postId: string | null; error: string | null }> {
  const input: Record<string, unknown> = {
    channelId: params.channelId,
    text: params.text,
    schedulingType: "automatic",
    mode: params.dueAt ? "customScheduled" : "addToQueue",
    assets: [{ video: { url: params.mediaUrl } }],
  };
  if (params.service === "facebook") {
    input.metadata = { facebook: { type: "post" } };
  }
  if (params.dueAt) input.dueAt = params.dueAt;
  if (params.saveToDraft) input.saveToDraft = true;

  const result = await bufferGraphQL(CREATE_POST_MUTATION, { input });

  const graphQLError = result.errors?.[0]?.message;
  if (graphQLError) return { postId: null, error: graphQLError };

  const action = result.data?.createPost as
    | { message?: string; post?: { id?: string } }
    | undefined;

  if (action?.message) return { postId: null, error: action.message };
  return { postId: action?.post?.id ?? null, error: null };
}

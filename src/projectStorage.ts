import type { ProjectMetadataUpdate, ProjectRecord } from "./projectTypes";

async function readJson<T>(response: Response): Promise<T> {
  const body: unknown = await response.json().catch(() => null);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("The project service returned an invalid response.");
  }
  if (!response.ok) {
    const message = (body as { error?: string }).error;
    throw new Error(message ?? "The project request failed.");
  }
  return body as T;
}

export async function listProjects(): Promise<ProjectRecord[]> {
  const result = await readJson<{ projects?: unknown }>(await fetch("/api/projects"));
  if (!Array.isArray(result.projects)) {
    throw new Error("The project service returned an invalid project list.");
  }
  return result.projects as ProjectRecord[];
}

export async function createProjectRecord(project: ProjectRecord): Promise<ProjectRecord> {
  const result = await readJson<{ project?: ProjectRecord }>(await fetch("/api/projects", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "create", project }),
  }));
  if (!result.project) throw new Error("The project service didn't save the project.");
  return result.project;
}

export async function updateProjectRecord(
  projectId: string,
  update: ProjectMetadataUpdate | { clip: { index: number; asset: ProjectRecord["clips"][number] } },
): Promise<ProjectRecord> {
  const result = await readJson<{ project?: ProjectRecord }>(await fetch("/api/projects", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "update", projectId, update }),
  }));
  if (!result.project) throw new Error("The project service didn't save the update.");
  return result.project;
}

export async function deleteProjectRecord(projectId: string): Promise<void> {
  await readJson<{ success?: boolean }>(await fetch("/api/projects", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "delete", projectId }),
  }));
}

export async function saveProjectClip(
  projectId: string,
  index: number,
  blob: Blob,
  section: { start: number; end: number },
): Promise<ProjectRecord["clips"][number]> {
  const result = await readJson<{ key?: string; uploadUrl?: string; publicUrl?: string }>(
    await fetch("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "clip-upload-url", projectId, index }),
    }),
  );
  if (!result.key || !result.uploadUrl || !result.publicUrl) {
    throw new Error("The project service didn't return a valid clip upload URL.");
  }
  let uploaded: Response;
  try {
    uploaded = await fetch(result.uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "video/mp4" },
      body: blob,
    });
  } catch {
    throw new Error("The browser couldn't archive the clip. Check the R2 bucket's CORS settings.");
  }
  if (!uploaded.ok) throw new Error(`Could not archive clip ${index} (${uploaded.status}).`);

  return {
    key: result.key,
    publicUrl: result.publicUrl,
    start: section.start,
    end: section.end,
    bufferDeliveries: [],
  };
}

export async function getProjectClipBlob(clip: ProjectRecord["clips"][number]): Promise<Blob> {
  let response: Response;
  try {
    response = await fetch(clip.publicUrl);
  } catch {
    throw new Error("The browser couldn't restore the saved clip. Check the R2 bucket's CORS settings.");
  }
  if (!response.ok) throw new Error(`Could not restore a saved clip (${response.status}).`);
  const blob = await response.blob();
  if (blob.size === 0) throw new Error("The saved clip is empty.");
  return blob;
}

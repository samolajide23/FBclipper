export type ProjectYoutubePrivacy = "private" | "unlisted" | "public";

export const PROJECT_NAME_MAX_LENGTH = 120;
export const PROJECT_CAPTION_MAX_LENGTH = 200;
export const PROJECT_SOURCE_NAME_MAX_LENGTH = 255;

export function normalizeProjectTitles(value: string): { name: string; caption: string } {
  const caption = value.trim().slice(0, PROJECT_CAPTION_MAX_LENGTH).trim();
  return {
    name: caption.slice(0, PROJECT_NAME_MAX_LENGTH).trim() || "Untitled project",
    caption,
  };
}

export interface ProjectBufferDelivery {
  channelId: string;
  channelName: string;
  postId: string | null;
  status: "draft" | "scheduled" | "queued";
  createdAt: number;
}

export interface ProjectClipRecord {
  key: string;
  publicUrl: string;
  start: number;
  end: number;
  bufferDeliveries: ProjectBufferDelivery[];
  youtubeVideoId?: string;
}

export interface ProjectRecord {
  id: string;
  fingerprint: string;
  name: string;
  status: "in_progress" | "done";
  updatedAt: number;
  sourceName: string;
  sourceSize: number;
  duration: number;
  sourceWidth: number;
  sourceHeight: number;
  sectionLength: number;
  caption: string;
  captionTouched: boolean;
  hookWords: string;
  scheduleAt: string;
  youtubePrivacy: ProjectYoutubePrivacy;
  clips: Record<number, ProjectClipRecord>;
  legacy?: boolean;
}

export type ProjectMetadataUpdate = Partial<Pick<
  ProjectRecord,
  "name" | "status" | "sourceName" | "sourceSize" | "duration" | "sourceWidth" |
  "sourceHeight" | "sectionLength" | "caption" | "captionTouched" | "hookWords" |
  "scheduleAt" | "youtubePrivacy" | "legacy"
>>;

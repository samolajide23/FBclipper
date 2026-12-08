export type ProjectYoutubePrivacy = "private" | "unlisted" | "public";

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

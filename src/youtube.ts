const VIDEO_ID_PATTERN = /^[\w-]{11}$/;
const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
]);

export function getYouTubeVideoId(input: string): string | null {
  const value = input.trim();
  if (VIDEO_ID_PATTERN.test(value)) {
    return value;
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return null;
  }

  const host = url.hostname.toLowerCase();
  if (!YOUTUBE_HOSTS.has(host)) {
    return null;
  }

  const segments = url.pathname.split("/").filter(Boolean);
  let videoId: string | null = null;

  if (host === "youtu.be" || host === "www.youtu.be") {
    videoId = segments[0] ?? null;
  } else if (url.pathname === "/watch") {
    videoId = url.searchParams.get("v");
  } else if (["shorts", "embed", "live", "v"].includes(segments[0] ?? "")) {
    videoId = segments[1] ?? null;
  }

  return videoId && VIDEO_ID_PATTERN.test(videoId) ? videoId : null;
}

export interface VideoSection {
  index: number;
  start: number;
  end: number;
}

export function createVideoSections(
  durationSeconds: number,
  sectionLengthSeconds: number,
): VideoSection[] {
  if (
    !Number.isFinite(durationSeconds) ||
    !Number.isFinite(sectionLengthSeconds) ||
    durationSeconds <= 0 ||
    sectionLengthSeconds <= 0
  ) {
    return [];
  }

  const sections: VideoSection[] = [];
  for (let start = 0; start < durationSeconds; start += sectionLengthSeconds) {
    sections.push({
      index: sections.length + 1,
      start,
      end: Math.min(start + sectionLengthSeconds, durationSeconds),
    });
  }
  return sections;
}

/** Clip lengths offered in the UI, in seconds (4, 4½ and 5 minutes). */
export const CLIP_LENGTH_OPTIONS = [240, 270, 300];

const CLIP_LENGTH_MIN = CLIP_LENGTH_OPTIONS[0];
const CLIP_LENGTH_MAX = CLIP_LENGTH_OPTIONS[CLIP_LENGTH_OPTIONS.length - 1];

/**
 * Picks a 4–5 minute clip length for a given video, so the split isn't left
 * with a sliver at the end: the option whose final section comes closest to a
 * full clip wins, and the longer clip wins a tie (fewer parts).
 *
 * A video no longer than one clip becomes a single clip of its own length.
 */
export function suggestClipLength(durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return CLIP_LENGTH_MAX;
  }
  if (durationSeconds <= CLIP_LENGTH_MAX) {
    return Math.round(Math.max(durationSeconds, CLIP_LENGTH_MIN));
  }

  let best = CLIP_LENGTH_MAX;
  let bestTail = -1;
  for (const option of [...CLIP_LENGTH_OPTIONS].reverse()) {
    const parts = Math.ceil(durationSeconds / option);
    const tail = durationSeconds - (parts - 1) * option;
    const tailFraction = tail / option;
    if (tailFraction > bestTail) {
      best = option;
      bestTail = tailFraction;
    }
  }
  return best;
}

export function formatTimestamp(seconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const remainder = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
  }
  return `${minutes}:${String(remainder).padStart(2, "0")}`;
}


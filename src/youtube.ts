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

  const count = Math.ceil(durationSeconds / sectionLengthSeconds);
  const equalLength = durationSeconds / count;
  return Array.from({ length: count }, (_, index) => ({
    index: index + 1,
    start: index * equalLength,
    end: (index + 1) * equalLength,
  }));
}

/** Target lengths offered in the UI, capped at 2:59 for YouTube Shorts. */
export const CLIP_LENGTH_OPTIONS = [120, 150, 179];

const CLIP_LENGTH_MAX = CLIP_LENGTH_OPTIONS[CLIP_LENGTH_OPTIONS.length - 1];

/**
 * Chooses the target that produces equal parts closest to two and a half minutes.
 *
 * A video no longer than one clip becomes a single clip of its own length.
 */
export function suggestClipLength(durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return CLIP_LENGTH_MAX;
  }
  if (durationSeconds <= CLIP_LENGTH_MAX) {
    return CLIP_LENGTH_MAX;
  }

  let best = CLIP_LENGTH_MAX;
  let bestTail = -1;
  for (const option of [...CLIP_LENGTH_OPTIONS].reverse()) {
    const parts = Math.ceil(durationSeconds / option);
    const equalPart = durationSeconds / parts;
    const score = Math.abs(equalPart - 150);
    if (bestTail < 0 || score < bestTail) {
      best = option;
      bestTail = score;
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

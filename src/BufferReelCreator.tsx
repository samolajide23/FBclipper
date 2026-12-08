import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  createTitleOverlayPngDataUrl,
  drawTitlePreview,
  probeEncoderSupport,
  ReelClipProcessor,
} from "./clipProcessor";
import type { ClipEncodingInfo } from "./clipProcessor";
import {
  CLIP_LENGTH_OPTIONS,
  createVideoSections,
  formatTimestamp,
  suggestClipLength,
} from "./youtube";
import type { VideoSection } from "./youtube";
import {
  CLIP_SCHEDULE_INTERVAL_MS,
  CLIP_SCHEDULE_START_DELAY_MS,
  createSameDayClipSchedule,
} from "./schedule";
import {
  createYoutubeUploadMetadata,
  uploadYoutubeBlob,
  YoutubeUploadNetworkError,
  type YoutubePrivacy,
} from "./youtubeUpload";
import {
  getProjectClipBlob,
  saveProjectClip,
  updateProjectRecord,
} from "./projectStorage";
import {
  PROJECT_CAPTION_MAX_LENGTH,
  type ProjectClipRecord,
  type ProjectMetadataUpdate,
  type ProjectRecord,
} from "./projectTypes";

/* ─── Types ─── */

interface BufferChannel {
  id: string;
  name: string;
  displayName: string;
  service: string;
}

interface BufferStatus {
  connected: boolean;
  channels: BufferChannel[];
  mediaConfigured: boolean;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBufferStatus(value: unknown): value is BufferStatus {
  return isRecord(value)
    && typeof value.connected === "boolean"
    && typeof value.mediaConfigured === "boolean"
    && Array.isArray(value.channels)
    && value.channels.every((channel) => isRecord(channel)
      && typeof channel.id === "string"
      && typeof channel.name === "string"
      && typeof channel.displayName === "string"
      && typeof channel.service === "string");
}

interface BusyState {
  index: number;
  label: string;
  progress: number;
}

interface SendState {
  position: number;
  total: number;
  progress?: number;
}

interface ProjectOutcome {
  duplicate: boolean;
  project: ProjectRecord;
}

export interface ProjectSource {
  file: File;
  duration: number;
  width: number;
  height: number;
}

interface BufferReelCreatorProps {
  ownerEmail: string;
  projectId: string | null;
  projectDone: boolean;
  savedProject?: ProjectRecord | null;
  initialSource?: ProjectSource | null;
  onCreateProject: (name: string, fingerprint: string, source: ProjectSource) => Promise<ProjectOutcome>;
  onMarkDone: () => void | Promise<void>;
  onProjectUpdate: (project: ProjectRecord) => void;
}

/* ─── Helpers ─── */

const MAX_SOURCE_BYTES = 500 * 1024 * 1024;

async function readJson<T>(response: Response): Promise<T> {
  const body: unknown = await response.json().catch(() => null);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("The app server returned an invalid response.");
  }
  if (!response.ok) {
    const message = (body as { error?: string }).error;
    throw new Error(message ?? "The request failed.");
  }
  return body as T;
}

interface VideoMetadata {
  duration: number;
  width: number;
  height: number;
}

function readVideoMetadata(file: File): Promise<VideoMetadata> {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.preload = "metadata";

  return new Promise<VideoMetadata>((resolve, reject) => {
    video.onloadedmetadata = () => {
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      const width = video.videoWidth;
      const height = video.videoHeight;
      URL.revokeObjectURL(url);
      if (duration > 0 && width > 0 && height > 0) {
        resolve({ duration, width, height });
      } else {
        reject(new Error("Incomplete video metadata"));
      }
    };
    video.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("No duration"));
    };
    video.src = url;
  });
}

function titleFromFile(name: string): string {
  const title = name
    .replace(/\.[a-z0-9]{1,8}$/i, "")
    .replace(/[._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!title) return "";
  return `${title[0].toUpperCase()}${title.slice(1)}`.slice(0, PROJECT_CAPTION_MAX_LENGTH);
}

async function fingerprintVideo(file: File): Promise<string> {
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi?.subtle) throw new Error("This browser can't identify duplicate videos securely.");
  const chunkSize = 4 * 1024 * 1024;
  const first = await file.slice(0, Math.min(chunkSize, file.size)).arrayBuffer();
  const last = file.size > chunkSize ? await file.slice(Math.max(chunkSize, file.size - chunkSize)).arrayBuffer() : new ArrayBuffer(0);
  const name = new TextEncoder().encode(`${file.size}:`);
  const data = new Uint8Array(name.byteLength + first.byteLength + last.byteLength);
  data.set(name);
  data.set(new Uint8Array(first), name.byteLength);
  data.set(new Uint8Array(last), name.byteLength + first.byteLength);
  const hash = await cryptoApi.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function minuteLabel(seconds: number): string {
  const totalSeconds = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(totalSeconds / 60);
  const remainder = totalSeconds % 60;
  if (remainder === 0) return `${minutes} min`;
  return minutes > 0 ? `${minutes} min ${remainder} sec` : `${remainder} sec`;
}

/* ─── Component ─── */

export default function BufferReelCreator({
  ownerEmail,
  projectId,
  projectDone,
  savedProject = null,
  initialSource,
  onCreateProject,
  onMarkDone,
  onProjectUpdate,
}: BufferReelCreatorProps) {
  const [file, setFile] = useState<File | null>(() => initialSource?.file ?? null);
  const [duration, setDuration] = useState(() => initialSource?.duration ?? savedProject?.duration ?? 0);
  const [sourceDimensions, setSourceDimensions] = useState<{ width: number; height: number } | null>(
    () => initialSource ? { width: initialSource.width, height: initialSource.height }
      : savedProject && savedProject.sourceWidth > 0 && savedProject.sourceHeight > 0
        ? { width: savedProject.sourceWidth, height: savedProject.sourceHeight } : null,
  );
  const [clips, setClips] = useState<Record<number, Blob>>({});
  const [savedClips, setSavedClips] = useState<Record<number, ProjectClipRecord>>(() => savedProject?.clips ?? {});
  const [clipUrls, setClipUrls] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState<BusyState | null>(null);
  const [cuttingAll, setCuttingAll] = useState(false);
  const [sent, setSent] = useState<number[]>(() => Object.entries(savedProject?.clips ?? {})
    .filter(([, clip]) => clip.bufferDeliveries.length > 0).map(([index]) => Number(index)));
  const [youtubeSent, setYoutubeSent] = useState<Record<number, string>>(() => Object.fromEntries(
    Object.entries(savedProject?.clips ?? {}).flatMap(([index, clip]) =>
      clip.youtubeVideoId ? [[Number(index), clip.youtubeVideoId]] : []),
  ));
  const [sending, setSending] = useState<SendState | null>(null);

  const [caption, setCaption] = useState(savedProject?.caption ?? "");
  const [captionTouched, setCaptionTouched] = useState(savedProject?.captionTouched ?? false);
  const [hookWords, setHookWords] = useState(savedProject?.hookWords ?? "");
  const [scheduleAt, setScheduleAt] = useState(savedProject?.scheduleAt ?? "");
  const [youtubePrivacy, setYoutubePrivacy] = useState<YoutubePrivacy>(savedProject?.youtubePrivacy ?? "private");
  const [sectionLength, setSectionLength] = useState(savedProject?.sectionLength ?? 90);
  const [activePublisher, setActivePublisher] = useState<"facebook" | "youtube">("facebook");

  const [buffer, setBuffer] = useState<BufferStatus | null>(null);
  const [encoderSupport, setEncoderSupport] = useState<{ hardware: boolean; software: boolean } | null>(null);
  const [lastEncoderInfo, setLastEncoderInfo] = useState<ClipEncodingInfo | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [projectError, setProjectError] = useState("");

  const processorRef = useRef<ReelClipProcessor | null>(null);
  const titlePreviewRef = useRef<HTMLCanvasElement | null>(null);
  const fastCutSourceRef = useRef<{ file: File; sourceId: string } | null>(null);
  const videoMetadataRef = useRef<{ file: File; width: number; height: number } | null>(null);
  const projectRef = useRef<ProjectRecord | null>(savedProject);
  const projectSaveQueue = useRef<Promise<void>>(Promise.resolve());
  const metadataSnapshot = useRef(JSON.stringify({
    sectionLength: savedProject?.sectionLength,
    caption: savedProject?.caption,
    captionTouched: savedProject?.captionTouched,
    hookWords: savedProject?.hookWords,
    scheduleAt: savedProject?.scheduleAt,
    youtubePrivacy: savedProject?.youtubePrivacy,
  }));

  useEffect(() => {
    projectRef.current = savedProject;
  }, [savedProject]);

  async function persistProject(update: ProjectMetadataUpdate | { clip: { index: number; asset: ProjectClipRecord } }) {
    if (!projectId) throw new Error("Save this project before updating it.");
    const save = projectSaveQueue.current.then(() => updateProjectRecord(projectId, update));
    projectSaveQueue.current = save.then(() => {}, () => {});
    const updated = await save;
    projectRef.current = updated;
    setSavedClips(updated.clips);
    onProjectUpdate(updated);
    return updated;
  }

  async function persistClip(index: number, patch: Partial<ProjectClipRecord>) {
    const existing = projectRef.current?.clips[index] ?? {
      key: "",
      publicUrl: "",
      start: 0,
      end: 0,
      bufferDeliveries: [],
    };
    const updated = await persistProject({ clip: { index, asset: { ...existing, ...patch } } });
    return updated.clips[index];
  }

  useEffect(() => {
    const processor = new ReelClipProcessor();
    processorRef.current = processor;
    return () => {
      processor.terminate();
      processorRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!file || videoMetadataRef.current?.file === file) return;
    let active = true;
    void readVideoMetadata(file)
      .then((metadata) => {
        if (!active) return;
        videoMetadataRef.current = { file, width: metadata.width, height: metadata.height };
        setSourceDimensions({ width: metadata.width, height: metadata.height });
      })
      .catch((caught: unknown) => {
        if (active) setError(caught instanceof Error ? caught.message : "Could not read video metadata.");
      });
    return () => {
      active = false;
    };
  }, [file]);

  useEffect(() => {
    let active = true;
    fetch("/api/status")
      .then((response) => readJson<unknown>(response))
      .then((result: unknown) => {
        if (!active) return;
        if (!isBufferStatus(result)) {
          throw new Error("The app server returned an invalid Buffer status.");
        }
        setBuffer(result);
      })
      .catch((caught: unknown) => {
        if (active) setError(caught instanceof Error ? caught.message : "Could not reach the app server.");
      });
    return () => {
      active = false;
    };
  }, []);

  // Probe WebCodecs hardware acceleration on mount.
  useEffect(() => {
    let active = true;
    void probeEncoderSupport().then((support) => {
      if (!active) return;
      setEncoderSupport({
        hardware: support.hardware,
        software: support.software,
      });
    }).catch(() => {
      // Probe failed — state stays null, no error shown.
    });
    return () => { active = false; };
  }, []);

  // One object URL per finished clip.
  useEffect(() => {
    const urls: Record<number, string> = {};
    for (const [index, blob] of Object.entries(clips)) {
      urls[Number(index)] = URL.createObjectURL(blob);
    }
    setClipUrls(urls);
    return () => {
      for (const url of Object.values(urls)) URL.revokeObjectURL(url);
    };
  }, [clips]);

  const suggestedCaption = file ? titleFromFile(file.name) : "";

  // Until the caption is edited, keep it in step with the file name.
  useEffect(() => {
    if (captionTouched || !suggestedCaption) return;
    setCaption(suggestedCaption);
  }, [captionTouched, suggestedCaption]);

  const sectionList = createVideoSections(duration, sectionLength);

  useEffect(() => {
    const canvas = titlePreviewRef.current;
    if (!canvas) return;
    drawTitlePreview(
      canvas,
      caption.trim(),
      `PART 1/${Math.max(sectionList.length, 1)}`,
      sourceDimensions ?? { width: 16, height: 9 },
      hookWords,
    );
  }, [caption, hookWords, sectionList.length, sourceDimensions]);

  // A new video picks a target that creates equal parts near five minutes.
  useEffect(() => {
    if (!savedProject && duration > 0) setSectionLength(suggestClipLength(duration));
  }, [duration, savedProject]);

  useEffect(() => {
    if (!projectId) return;
    const update: ProjectMetadataUpdate = {
      sectionLength,
      caption,
      captionTouched,
      hookWords,
      scheduleAt,
      youtubePrivacy,
    };
    const serialized = JSON.stringify(update);
    if (serialized === metadataSnapshot.current) return;
    const timeout = window.setTimeout(() => {
      metadataSnapshot.current = serialized;
      void persistProject(update).catch((caught: unknown) => {
        setProjectError(caught instanceof Error ? caught.message : "Could not save project settings.");
      });
    }, 500);
    return () => window.clearTimeout(timeout);
  }, [projectId, sectionLength, caption, captionTouched, hookWords, scheduleAt, youtubePrivacy]);

  const lengthOptions = CLIP_LENGTH_OPTIONS.includes(sectionLength)
    ? CLIP_LENGTH_OPTIONS
    : [sectionLength, ...CLIP_LENGTH_OPTIONS].sort((a, b) => a - b);
  const readySections = sectionList.filter((section) => clips[section.index] || savedClips[section.index]);
  const allCut = sectionList.length > 0 && readySections.length === sectionList.length;
  const activeClipProgress = busy?.progress ?? -1;
  const cutProgress = sectionList.length > 0
    ? Math.round(((readySections.length + (cuttingAll && activeClipProgress >= 0 ? activeClipProgress / 100 : 0)) / sectionList.length) * 100)
    : 0;
  const channels = buffer?.channels.filter((item) => item.service === "facebook") ?? [];
  const platformGroups = ["facebook"].map((service) => ({
    service,
    channels: channels.filter((item) => item.service === service),
  })).filter((group) => group.channels.length > 0);
  const serviceLabel = (service: string) => ({ facebook: "Facebook Reels portrait" }[service] ?? service);
  const clipSeconds = sectionList[0] ? sectionList[0].end - sectionList[0].start : 0;
  const platformEligible = (service: string) => service === "facebook" && clipSeconds <= 14400;
  const locked = Boolean(busy) || cuttingAll || Boolean(sending);
  const queueButtonLabel = scheduleAt
    ? `Schedule from ${new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(new Date(scheduleAt))}`
    : "Schedule now";

  function clipText(index: number): string {
    const base = caption.trim();
    return base ? `${base} — Part ${index}` : `Part ${index}`;
  }

  async function getClipBlob(index: number): Promise<Blob> {
    const localClip = clips[index];
    if (localClip) return localClip;
    const archivedClip = projectRef.current?.clips[index] ?? savedClips[index];
    if (!archivedClip) throw new Error(`Clip ${index} has not been saved.`);
    return getProjectClipBlob(archivedClip);
  }

  async function handleFile(next: File | undefined) {
    if (!next) return;
    fastCutSourceRef.current = null;
    setProjectError("");
    setError("");
    if (!next.type.startsWith("video/")) {
      setError("Choose a video file.");
      return;
    }
    if (next.size > MAX_SOURCE_BYTES) {
      setError("Keep the source video under 500 MB.");
      return;
    }

    try {
      const metadata = await readVideoMetadata(next);
      const identity = await fingerprintVideo(next);
      if (!projectId) {
        const source = {
          file: next,
          duration: metadata.duration,
          width: metadata.width,
          height: metadata.height,
        };
        const result = await onCreateProject(titleFromFile(next.name), identity, source);
        if (result.duplicate) {
          setProjectError(`This video is already done: “${result.project.name}”. Choose a different video to start another project.`);
          return;
        }
        setFile(next);
        setDuration(metadata.duration);
        setSourceDimensions({ width: metadata.width, height: metadata.height });
        videoMetadataRef.current = { file: next, width: metadata.width, height: metadata.height };
        return;
      }
      if (identity !== savedProject?.fingerprint) {
        setProjectError("This video doesn't match the open project. Open a new project for this video.");
        return;
      }
      setFile(next);
      setDuration(metadata.duration);
      setSourceDimensions({ width: metadata.width, height: metadata.height });
      videoMetadataRef.current = { file: next, width: metadata.width, height: metadata.height };
      if (savedProject?.legacy) {
        const nextSectionLength = suggestClipLength(metadata.duration);
        setSectionLength(nextSectionLength);
        await persistProject({
          sourceName: next.name,
          sourceSize: next.size,
          duration: metadata.duration,
          sourceWidth: metadata.width,
          sourceHeight: metadata.height,
          sectionLength: nextSectionLength,
          status: "in_progress",
          legacy: false,
        });
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "That file couldn't be read as a video.");
    }
  }

  async function saveCutClip(section: VideoSection, blob: Blob) {
    if (!projectId) throw new Error("Save this project before archiving clips.");
    const asset = await saveProjectClip(projectId, section.index, blob, section);
    await persistProject({ clip: { index: section.index, asset } });
    setClips((current) => ({ ...current, [section.index]: blob }));
  }

  async function cutClip(section: VideoSection): Promise<void> {
    const processor = processorRef.current;
    if (!processor || !file) throw new Error("Choose a video first.");
    setLastEncoderInfo(null);

    let videoMetadata = videoMetadataRef.current;
    if (videoMetadata?.file !== file) {
      const metadata = await readVideoMetadata(file);
      videoMetadata = { file, width: metadata.width, height: metadata.height };
      videoMetadataRef.current = videoMetadata;
      setSourceDimensions({ width: metadata.width, height: metadata.height });
    }

    const partLabel = `PART ${section.index}/${sectionList.length}`;
    const localFastCut = window.location.hostname === "localhost"
      || window.location.hostname === "127.0.0.1";
    let localClip: Blob | null = null;
    if (localFastCut) {
      try {
        const titleOverlayPng = await createTitleOverlayPngDataUrl(
          caption.trim(),
          partLabel,
          videoMetadata,
          hookWords,
        );
        let cachedSource = fastCutSourceRef.current;
        if (!cachedSource || cachedSource.file !== file) {
          setBusy({ index: section.index, label: "Loading local source", progress: -1 });
          const upload = await fetch("/api/fast-cut/source", {
            method: "POST",
            headers: { "Content-Type": file.type || "application/octet-stream" },
            body: file,
          });
          if (!upload.ok) throw new Error("Local FFmpeg is unavailable.");
          const uploaded = await upload.json() as { sourceId?: string };
          if (!uploaded.sourceId) throw new Error("The local encoder didn't keep the source video.");
          cachedSource = { file, sourceId: uploaded.sourceId };
          fastCutSourceRef.current = cachedSource;
        }

        setBusy({ index: section.index, label: "Fast local portrait cut", progress: -1 });
        const response = await fetch("/api/fast-cut", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sourceId: cachedSource.sourceId,
            start: section.start,
            end: section.end,
            title: caption.trim(),
            sourceWidth: videoMetadata.width,
            sourceHeight: videoMetadata.height,
            partIndex: section.index,
            partCount: sectionList.length,
            titleOverlayPng,
          }),
        });
        if (!response.ok) throw new Error("Local FFmpeg couldn't create the clip.");
        localClip = await response.blob();
        if (localClip.size === 0) throw new Error("The local encoder returned an empty clip.");
      } catch {
        // Keep the browser path as a fallback if local FFmpeg isn't available.
        localClip = null;
        fastCutSourceRef.current = null;
      }
    }
    if (localClip) {
      await saveCutClip(section, localClip);
      return;
    }

    setBusy({ index: section.index, label: "Preparing vertical clip", progress: 0 });
    const vertical = await processor.createClip(file, null, section, (progress) => {
      setBusy({ index: section.index, label: "Vertical export", progress });
    }, "vertical", caption.trim(), partLabel, {
      width: videoMetadata.width,
      height: videoMetadata.height,
    }, hookWords);
    setLastEncoderInfo(processor.lastEncodingInfo);
    await saveCutClip(section, vertical);
  }

  async function handleCutAll() {
    if (cuttingAll || locked || sectionList.length === 0) return;

    const pending = sectionList.filter((section) => !clips[section.index] && !savedClips[section.index]);
    if (pending.length === 0) return;

    setError("");
    setNotice("");
    setCuttingAll(true);

    try {
      for (const section of pending) {
        await cutClip(section);
      }
      setNotice("All clips ready.");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not cut the clips.");
    } finally {
      setBusy(null);
      setCuttingAll(false);
    }
  }

  async function handleCutOne(section: VideoSection, recut = false) {
    if (locked) return;

    if ((clips[section.index] || savedClips[section.index]) && !recut) {
      return;
    }

    setError("");
    setNotice("");
    try {
      await cutClip(section);
      setNotice(`Clip ${section.index} is ready.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not cut that clip.");
    } finally {
      setBusy(null);
    }
  }

  async function handleSendAll(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    const saveToDraft = submitter?.value === "draft";
    if (channels.length === 0) {
      setError("Connect a Facebook channel in Buffer first.");
      return;
    }

    const pending = readySections.filter((section) => {
      const deliveries = projectRef.current?.clips[section.index]?.bufferDeliveries ?? [];
      return channels.some((channel) => !deliveries.some((delivery) => delivery.channelId === channel.id));
    });
    if (pending.length === 0) {
      setNotice("Those clips have already been sent to Buffer.");
      return;
    }

    const submittedAt = new Date();
    let firstAt: Date | null = null;
    if (scheduleAt) {
      const parsed = new Date(scheduleAt);
      if (Number.isNaN(parsed.getTime())) {
        setError("That schedule time isn't valid.");
        return;
      }
      firstAt = parsed;
    }

    if (!saveToDraft) {
      const expectedStart = firstAt ?? new Date(submittedAt.getTime() + CLIP_SCHEDULE_START_DELAY_MS);
      if (firstAt && firstAt.getTime() < submittedAt.getTime() + CLIP_SCHEDULE_START_DELAY_MS) {
        setError("Choose a start time at least five minutes from now so uploads can finish first.");
        return;
      }
      if (!firstAt && expectedStart.toDateString() !== submittedAt.toDateString()) {
        setError("There isn't enough time left today to schedule every clip. Choose a future start time or try again tomorrow.");
        return;
      }
      try {
        createSameDayClipSchedule(expectedStart, pending.length);
      } catch {
        setError("All pending clips must fit on the selected day at two-minute intervals.");
        return;
      }
    }

    setError("");
    setNotice("");
    const pendingDeliveries = pending.reduce((total, section) => {
      const deliveries = projectRef.current?.clips[section.index]?.bufferDeliveries ?? [];
      return total + channels.filter((channel) =>
        !deliveries.some((delivery) => delivery.channelId === channel.id),
      ).length;
    }, 0);
    setSending({ position: 0, total: pendingDeliveries });

    try {
      let position = 0;
      const uploadedKeys = new Map<number, string>();
      for (const section of pending) {
        const clipBlob = await getClipBlob(section.index);
        const presign = await readJson<{ key: string; uploadUrl: string }>(
          await fetch("/api/presign", { method: "POST" }),
        );
        let upload: Response;
        try {
          upload = await fetch(presign.uploadUrl, {
            method: "PUT",
            headers: { "Content-Type": "video/mp4" },
            body: clipBlob,
          });
        } catch {
          throw new Error("The browser couldn't upload the clip. Check the R2 bucket's CORS settings.");
        }
        if (!upload.ok) throw new Error(`The clip upload was refused (${upload.status}).`);
        uploadedKeys.set(section.index, presign.key);
      }

      let scheduledTimes: Date[] | null = null;
      if (!saveToDraft) {
        firstAt ??= new Date(Date.now() + CLIP_SCHEDULE_START_DELAY_MS);
        if (!scheduleAt && firstAt.toDateString() !== submittedAt.toDateString()) {
          throw new Error("The upload took past midnight, so the clips can't be scheduled for today. Try again.");
        }
        if (firstAt.getTime() < Date.now() + 60_000) {
          throw new Error("The selected start time passed while the clips were uploading. Choose a later time.");
        }
        try {
          scheduledTimes = createSameDayClipSchedule(firstAt, pending.length);
        } catch {
          throw new Error("All pending clips must fit on the selected day at two-minute intervals. Choose an earlier start time or send fewer clips.");
        }
      }

      for (const [pendingIndex, section] of pending.entries()) {
        const key = uploadedKeys.get(section.index);
        if (!key) throw new Error("The clip upload didn't return a valid reference.");
        for (const channel of channels) {
          const currentDeliveries = projectRef.current?.clips[section.index]?.bufferDeliveries ?? [];
          if (currentDeliveries.some((delivery) => delivery.channelId === channel.id)) continue;
          position += 1;
          setSending({ position, total: pendingDeliveries });
          const body: Record<string, string> = {
            key,
            channelId: channel.id,
            service: channel.service,
            text: clipText(section.index),
          };
          if (saveToDraft) body.saveToDraft = "true";
          if (saveToDraft && firstAt) {
            const when = new Date(firstAt.getTime() + (section.index - 1) * (section.end - section.start) * 1000);
            body.scheduleAt = when.toISOString();
          } else if (scheduledTimes) {
            const when = scheduledTimes[pendingIndex];
            if (!when) throw new Error("A clip schedule could not be calculated.");
            body.scheduleAt = when.toISOString();
          }
          const published = await readJson<{ success?: boolean; postId?: string | null; scheduledFor?: string | null }>(
            await fetch("/api/publish", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            }),
          );
          if (!published.success) throw new Error(`Buffer did not confirm clip ${section.index}.`);
          const delivery = {
            channelId: channel.id,
            channelName: channel.displayName || channel.name,
            postId: published.postId ?? null,
            status: saveToDraft ? "draft" as const : body.scheduleAt ? "scheduled" as const : "queued" as const,
            createdAt: Date.now(),
          };
          const updatedClip = await persistClip(section.index, {
            bufferDeliveries: [...currentDeliveries, delivery],
          });
          if (channels.every((item) => updatedClip.bufferDeliveries.some((saved) => saved.channelId === item.id))) {
            setSent((current) => current.includes(section.index) ? current : [...current, section.index]);
          }
        }
      }

      setNotice(
        saveToDraft
          ? `${pending.length} clips saved as drafts across ${channels.length} Buffer channels.`
          : `${pending.length} clips scheduled across ${channels.length} Buffer channels, starting ${firstAt?.toLocaleString()} at ${CLIP_SCHEDULE_INTERVAL_MS / 60_000}-minute intervals.`,
      );
      if (saveToDraft) {
        await projectSaveQueue.current;
        await onMarkDone();
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not send the clips to Buffer.");
    } finally {
      setSending(null);
    }
  }

  async function handleSendYoutubeAll() {
    if (locked) return;
    const pending = readySections.filter((section) =>
      !youtubeSent[section.index] && !projectRef.current?.clips[section.index]?.youtubeVideoId,
    );
    if (pending.length === 0) {
      setNotice("Those clips have already been uploaded to YouTube.");
      return;
    }

    let scheduledTimes: Date[] | null = null;
    if (scheduleAt) {
      const start = new Date(scheduleAt);
      if (Number.isNaN(start.getTime()) || start.getTime() < Date.now() + 5 * 60_000) {
        setError("Choose a YouTube publish time at least five minutes from now.");
        return;
      }
      try {
        scheduledTimes = createSameDayClipSchedule(start, pending.length);
      } catch {
        setError("All pending YouTube clips must fit on the selected day at two-minute intervals.");
        return;
      }
    }

    setError("");
    setNotice("");
    setSending({ position: 0, total: pending.length });
    try {
      for (const [pendingIndex, section] of pending.entries()) {
        const publishAt = scheduledTimes?.[pendingIndex]?.toISOString();
        if (scheduledTimes && !publishAt) throw new Error("A YouTube publish time could not be calculated.");
        const clipBlob = await getClipBlob(section.index);
        const metadata = createYoutubeUploadMetadata(
          clipText(section.index),
          caption.trim(),
          youtubePrivacy,
          publishAt,
        );
        const uploadSession = await readJson<{ uploadUrl?: string; accessToken?: string }>(
          await fetch("/api/youtube-upload-session", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              title: metadata.snippet.title,
              description: metadata.snippet.description,
              privacyStatus: youtubePrivacy,
              publishAt: metadata.status.publishAt ?? "",
              fileSize: clipBlob.size,
            }),
          }),
        );
        if (!uploadSession.uploadUrl || !uploadSession.accessToken) {
          throw new Error("YouTube didn't return a valid upload session.");
        }

        let uploaded: { id: string };
        try {
          uploaded = await uploadYoutubeBlob(
            uploadSession.uploadUrl,
            uploadSession.accessToken,
            clipBlob,
            (progress) => setSending({ position: pendingIndex + 1, total: pending.length, progress }),
          );
        } catch (error) {
          // A CORS error can hide a completed upload response from the browser.
          if (!(error instanceof YoutubeUploadNetworkError)) throw error;
          const verifiedUpload = await readJson<{ id?: string }>(
            await fetch("/api/youtube-upload-session", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "verify",
                uploadUrl: uploadSession.uploadUrl,
                accessToken: uploadSession.accessToken,
                fileSize: clipBlob.size,
              }),
            }),
          );
          if (!verifiedUpload.id) {
            throw new Error("YouTube couldn't confirm the completed upload.");
          }
          uploaded = { id: verifiedUpload.id };
        }
        setYoutubeSent((current) => ({ ...current, [section.index]: uploaded.id }));
        await persistClip(section.index, { youtubeVideoId: uploaded.id });
      }

      setNotice(scheduledTimes
        ? `${pending.length} clips uploaded and scheduled directly with YouTube.`
        : `${pending.length} clips uploaded directly to YouTube as ${youtubePrivacy}.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not upload the clips to YouTube.");
    } finally {
      setSending(null);
    }
  }

  return (
    <div className="reel-creator">
      {projectError && <div className="creator-message creator-message-error" role="alert">{projectError}</div>}
      {!projectDone && <label className="file-picker reel-form" style={projectId && file ? { display: "none" } : undefined}>
        <span className="file-picker-icon" aria-hidden="true">＋</span>
        <span><strong>{file ? file.name : savedProject?.sourceName || "Choose a video"}</strong><small>{file ? `${formatTimestamp(duration)} · ${(file.size / 1048576).toFixed(1)} MB` : savedProject?.duration ? "Choose the original source to create or re-cut clips" : "MP4, MOV or WebM · up to 500 MB"}</small></span>
        <input type="file" accept="video/*" onChange={(event) => void handleFile(event.target.files?.[0])} />
      </label>}

      {projectId && sectionList.length === 0 && (
        <div className="creator-message">
          {savedProject?.legacy
            ? "This older project only saved its name and status; its clips were never archived and cannot be restored. Choose the original source video to rebuild it."
            : "This project has no archived clips yet. Choose its original source video to create clips."}
        </div>
      )}

      {sectionList.length > 0 && (
        <section className="reel-source" aria-label="Clips">
          <div className="reel-source-head">
            <div>
              <h2>Clips <span className="reel-ready-count">{readySections.length}/{sectionList.length} ready</span></h2>
              <p>{formatTimestamp(duration)} · {file ? `${(file.size / 1048576).toFixed(1)} MB source` : `${Object.keys(savedClips).length} archived · choose source to re-cut`} · portrait, full frame with black bars</p>
            </div>
            {encoderSupport && (
              <div className={`encoder-status${encoderSupport.hardware ? " encoder-status-hw" : encoderSupport.software ? " encoder-status-sw" : " encoder-status-none"}`} title={
                encoderSupport.hardware
                  ? "The browser reports hardware acceleration support; actual encoder use is not exposed."
                  : encoderSupport.software
                    ? "The browser reports software encoding support."
                    : "WebCodecs unavailable — clips may fail"
              }>
                <span className="encoder-status-dot" />
                <span className="encoder-status-label">
                  {encoderSupport.hardware ? "HW available" : encoderSupport.software ? "SW available" : "No encoder"}
                </span>
              </div>
            )}
            {lastEncoderInfo && (
              <>
                <span className="encoder-status-detail" title="This is the successful WebCodecs configuration requested by the app. Browsers do not reveal whether the actual encoder used hardware.">
                  Last export: {lastEncoderInfo.width}x{lastEncoderInfo.height}, {lastEncoderInfo.acceleration} requested, {(lastEncoderInfo.elapsedMs / 1000).toFixed(1)}s
                </span>
                {lastEncoderInfo.failedAttempts.length > 0 && (
                  <span className="encoder-status-detail" title={lastEncoderInfo.failedAttempts.join("; ")}>
                    Fallbacks: {lastEncoderInfo.failedAttempts.map((attempt) => attempt.slice(0, 80)).join("; ")}
                  </span>
                )}
              </>
            )}
            <div className="reel-source-actions">
              <label className="section-length" title="Set the length of each clip">
                <select
                  value={sectionLength}
                  onChange={(event) => setSectionLength(Number(event.target.value))}
                  aria-label="Clip duration"
                  disabled={locked || projectDone || Object.keys(savedClips).length > 0}
                >
                  {lengthOptions.map((option) => (
                    <option key={option} value={option}>
                      {minuteLabel(option)} target
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          <div className="reel-caption-layout">
            <div className="reel-caption-field">
              <label htmlFor="reel-caption">Caption for all clips</label>
              <input
                id="reel-caption"
                type="text"
                maxLength={PROJECT_CAPTION_MAX_LENGTH}
                placeholder="Add a caption"
                value={caption}
                disabled={projectDone}
                aria-describedby="reel-caption-help"
                onChange={(event) => {
                  setCaption(event.target.value);
                  setCaptionTouched(true);
                }}
              />
              <small id="reel-caption-help">White (#FFFFFF) is the main headline; hook words are bright yellow (#FFD600). Re-cut ready clips after changing the caption or hook words.</small>
              <label htmlFor="reel-hook-words">Highlight hook words (comma-separated)</label>
              <input
                id="reel-hook-words"
                type="text"
                placeholder="e.g. suddenly, important"
                maxLength={200}
                value={hookWords}
                disabled={projectDone}
                aria-describedby="reel-hook-words-help"
                onChange={(event) => setHookWords(event.target.value)}
              />
              <small id="reel-hook-words-help">Matching whole words are highlighted; other title text stays white.</small>
            </div>
            <aside className="reel-title-preview">
              <strong>Live preview · clip 1</strong>
              <canvas
                ref={titlePreviewRef}
                width={540}
                height={960}
                role="img"
                aria-label={`Preview of the clip title: ${caption.trim() || "no title"}; part 1 of ${sectionList.length}`}
              />
              <small>9:16 layout · sample video frame</small>
            </aside>
          </div>

          <div className="reel-cut-actions">
            <button
              type="button"
              className="reel-button-ghost"
              onClick={() => void handleCutAll()}
              disabled={locked || projectDone || !file || allCut}
            >
              {cuttingAll ? `Cutting ${readySections.length + 1}/${sectionList.length}` : allCut ? "All cut" : "Cut all"}
            </button>
          </div>

          {busy && (
            <div className="reel-progress reel-cut-progress" role="status" aria-live="polite">
              <div className="reel-progress-head">
                <span>{cuttingAll ? `Cutting all clips · Clip ${readySections.length + 1} of ${sectionList.length}` : `Cutting clip ${busy.index} of ${sectionList.length}`}</span>
                <span>{activeClipProgress >= 0 ? `${cuttingAll ? cutProgress : activeClipProgress}%` : "Working"}</span>
              </div>
              <div
                className={`reel-progress-bar${activeClipProgress < 0 ? " is-indeterminate" : ""}`}
                role="progressbar"
                aria-label={cuttingAll ? "Cut all progress" : `Clip ${busy.index} progress`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={activeClipProgress >= 0 ? (cuttingAll ? cutProgress : activeClipProgress) : undefined}
                aria-valuetext={activeClipProgress < 0 ? `${busy.label}. ${readySections.length} of ${sectionList.length} clips ready.` : undefined}
              >
                <span style={activeClipProgress >= 0 ? { width: `${cuttingAll ? cutProgress : activeClipProgress}%` } : undefined} />
              </div>
              <p className="reel-progress-detail">{busy.label}{activeClipProgress >= 0 ? ` · ${activeClipProgress}% for this clip` : ""}</p>
            </div>
          )}

          <div className="reel-clips">
            {sectionList.map((section) => {
              const archivedClip = savedClips[section.index];
              const ready = Boolean(clips[section.index] || archivedClip);
              const working = busy?.index === section.index;
              const inBuffer = sent.includes(section.index) || Boolean(archivedClip?.bufferDeliveries.length);
              const youtubeVideoId = youtubeSent[section.index] || archivedClip?.youtubeVideoId;
              const onYoutube = Boolean(youtubeVideoId);
              const done = inBuffer || onYoutube;
              const latestDelivery = archivedClip?.bufferDeliveries.at(-1);

              return (
                <div
                  key={section.index}
                  className={`reel-clip${ready ? " reel-clip-ready" : ""}${done ? " reel-clip-sent" : ""}`}
                >
                  <div className="reel-clip-top">
                    <span className="reel-clip-index">CLIP {String(section.index).padStart(2, "0")}</span>
                    <span className={`reel-clip-state${done ? " is-sent" : ready ? " is-ready" : ""}`}>{ready ? "Ready" : "Not cut"}</span>
                    {onYoutube && <a className="reel-youtube-link" href={`https://www.youtube.com/watch?v=${encodeURIComponent(youtubeVideoId ?? "")}`} target="_blank" rel="noopener noreferrer">Watch</a>}
                  </div>
                  {ready ? (
                    <div className="reel-clip-wrapper">
                      <video className="reel-clip-preview" src={clipUrls[section.index] ?? archivedClip?.publicUrl} controls playsInline preload="metadata" aria-label={`Vertical preview for clip ${section.index}`} />
                    </div>
                  ) : (
                    <div className="reel-clip-placeholder" aria-hidden="true"><span><svg viewBox="0 0 24 24"><path d="m9 6.75 9 5.25-9 5.25V6.75Z" /></svg></span></div>
                  )}
                  <div className="reel-clip-bottom">
                    <span>{formatTimestamp(section.start)}–{formatTimestamp(section.end)} · {minuteLabel(section.end - section.start)}</span>
                    <div className="clip-platform-status" aria-label={`Clip ${section.index} delivery status`}>
                      <span className={inBuffer ? "is-delivered" : ""}><b>Facebook</b> {inBuffer ? latestDelivery?.status ?? "Sent" : "Not sent"}</span>
                      <span className={onYoutube ? "is-delivered" : ""}><b>YouTube</b> {onYoutube ? "Uploaded" : "Not uploaded"}</span>
                    </div>
                    <button
                      type="button"
                      className="reel-clip-action"
                      onClick={() => void handleCutOne(section, ready)}
                      disabled={done || locked || projectDone || !file}
                    >
                      {working
                        ? `${busy.label}${busy.progress >= 0 ? ` ${busy.progress}%` : ""}`
                        : done ? "Published" : !file ? "Select source" : ready ? "Re-cut" : "Cut clip"}
                    </button>
                  </div>
                </div>
              )}
            )}
          </div>
        </section>
      )}

      {readySections.length > 0 && (
        <section className="publish-destinations" aria-label="Choose a publishing destination">
          <div className="publish-destination-options" role="group" aria-label="Publishing platform">
            <button
              type="button"
              className={`publish-destination-option${activePublisher === "facebook" ? " is-active" : ""}`}
              aria-pressed={activePublisher === "facebook"}
              onClick={() => setActivePublisher("facebook")}
            >
              <span className="publish-destination-mark facebook-mark">f</span>
              <span><strong>Facebook</strong><small>Publish through Buffer · {sent.length}/{readySections.length} clips sent</small></span>
            </button>
            <button
              type="button"
              className={`publish-destination-option${activePublisher === "youtube" ? " is-active" : ""}`}
              aria-pressed={activePublisher === "youtube"}
              onClick={() => setActivePublisher("youtube")}
            >
              <span className="publish-destination-mark youtube-mark">▶</span>
              <span><strong>YouTube</strong><small>Upload directly · {Object.keys(youtubeSent).length}/{readySections.length} clips uploaded</small></span>
            </button>
          </div>

          {activePublisher === "facebook" ? (
            <section className="reel-publish publish-panel" aria-label="Publish to Facebook through Buffer">
              <form className="reel-publish-form" onSubmit={handleSendAll}>
                <div className="reel-send-heading"><div><h2>Facebook via Buffer</h2><p>{readySections.length} clips · {channels.length} Facebook channels{sent.length > 0 ? ` · ${sent.length} sent` : ""}</p></div><span className={`reel-connection${channels.length ? " reel-connection-on" : ""}`}><i />{channels.length ? "Buffer connected" : "Buffer offline"}</span></div>
                <div className="reel-platform-fit">{platformGroups.map((group) => <p key={group.service}>{serviceLabel(group.service)} · {group.channels.length} channel{group.channels.length === 1 ? "" : "s"} · {platformEligible(group.service) ? "clip length fits" : "Facebook video limit"}</p>)}</div>
                <details className="reel-schedule">
                  <summary>Schedule for later</summary>
                  <label htmlFor="reel-schedule">Start time</label>
                  <input id="reel-schedule" type="datetime-local" value={scheduleAt} onChange={(event) => setScheduleAt(event.target.value)} />
                  <small>Parts are scheduled two minutes apart and stay on the selected date.</small>
                </details>
                <div className="reel-send-actions">
                  <button type="submit" name="bufferAction" value="draft" className="reel-button-primary" disabled={Boolean(sending) || locked || !channels.length}>
                    {sending ? "Saving…" : `Save ${readySections.length} as drafts`}
                  </button>
                  <button type="submit" name="bufferAction" value="queue" className="reel-button-queue" disabled={Boolean(sending) || locked || !channels.length}>
                    {sending ? `Sending ${sending.position}/${sending.total}` : queueButtonLabel}
                  </button>
                </div>
              </form>
            </section>
          ) : (
            <section className="reel-publish publish-panel youtube-direct" aria-label="Upload directly to YouTube">
              <div className="reel-publish-form">
                <div className="reel-send-heading">
                  <div><h2>Direct YouTube upload</h2><p>{readySections.length} clips · {Object.keys(youtubeSent).length} uploaded</p></div>
                  <span className={`reel-connection${ownerEmail ? " reel-connection-on" : ""}`}><i />{ownerEmail || "Google disconnected"}</span>
                </div>
                {ownerEmail && <a className="reel-youtube-reconnect" href="/api/auth/start?consent=1" target="_blank" rel="noopener noreferrer">Reconnect Google / YouTube</a>}
                <label htmlFor="youtube-privacy">Visibility when uploaded now</label>
                <select
                  id="youtube-privacy"
                  value={youtubePrivacy}
                  onChange={(event) => setYoutubePrivacy(event.target.value as YoutubePrivacy)}
                  disabled={locked || projectDone}
                >
                  <option value="private">Private</option>
                  <option value="unlisted">Unlisted</option>
                  <option value="public">Public now</option>
                </select>
                <small>
                  {scheduleAt
                    ? "The selected start time schedules videos privately until YouTube publishes them."
                    : "Uploads use the selected visibility. Choose a start time above to schedule videos privately for later publication."}
                </small>
                <div className="reel-send-actions">
                  <button
                    type="button"
                    className="reel-button-queue"
                    onClick={() => void handleSendYoutubeAll()}
                    disabled={Boolean(sending) || locked || readySections.length === 0 || !ownerEmail}
                  >
                    {sending
                      ? `Uploading ${sending.position}/${sending.total}${sending.progress !== undefined ? ` · ${sending.progress}%` : ""}`
                      : scheduleAt ? "Schedule with YouTube" : `Upload ${readySections.length} to YouTube`}
                  </button>
                </div>
              </div>
            </section>
          )}
        </section>
      )}

      {error && (
        <div className="creator-message creator-message-error" role="alert">
          {error}
        </div>
      )}
      {notice && !error && <div className="creator-message">{notice}</div>}
    </div>
  );
}


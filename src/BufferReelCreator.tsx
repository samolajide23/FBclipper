import { useEffect, useRef, useState, type FormEvent } from "react";
import { ReelClipProcessor } from "./clipProcessor";
import {
  CLIP_LENGTH_OPTIONS,
  createVideoSections,
  formatTimestamp,
  suggestClipLength,
} from "./youtube";
import type { VideoSection } from "./youtube";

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

interface BusyState {
  index: number;
  label: string;
  progress: number;
}

interface SendState {
  position: number;
  total: number;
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

function readVideoDuration(file: File): Promise<number> {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.preload = "metadata";

  return new Promise<number>((resolve, reject) => {
    video.onloadedmetadata = () => {
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      URL.revokeObjectURL(url);
      if (duration > 0) {
        resolve(duration);
      } else {
        reject(new Error("No duration"));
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
  return name.replace(/\.[a-z0-9]{1,8}$/i, "");
}

function minuteLabel(seconds: number): string {
  const minutes = Math.round((seconds / 60) * 10) / 10;
  return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} min`;
}

/* ─── Component ─── */

export default function BufferReelCreator() {
  const [file, setFile] = useState<File | null>(null);
  const [duration, setDuration] = useState(0);

  const [clips, setClips] = useState<Record<number, Blob>>({});
  const [clipUrls, setClipUrls] = useState<Record<number, string>>({});
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState<BusyState | null>(null);
  const [cuttingAll, setCuttingAll] = useState(false);
  const [sent, setSent] = useState<number[]>([]);
  const [sending, setSending] = useState<SendState | null>(null);

  const [caption, setCaption] = useState("");
  const [captionTouched, setCaptionTouched] = useState(false);
  const [scheduleAt, setScheduleAt] = useState("");

  const [buffer, setBuffer] = useState<BufferStatus | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const processorRef = useRef<ReelClipProcessor | null>(null);

  useEffect(() => {
    const processor = new ReelClipProcessor();
    processorRef.current = processor;
    return () => {
      processor.terminate();
      processorRef.current = null;
    };
  }, []);

  useEffect(() => {
    let active = true;
    fetch("/api/status")
      .then((response) => response.json())
      .then((result: unknown) => {
        if (!active || typeof result !== "object" || result === null) return;
        setBuffer(result as BufferStatus);
      })
      .catch(() => {
        if (active) setError("Could not reach the app server.");
      });
    return () => {
      active = false;
    };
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

  const [sectionLength, setSectionLength] = useState(300);
  const sectionList = createVideoSections(duration, sectionLength);

  // A new video picks its own 4–5 minute clip length.
  useEffect(() => {
    if (duration > 0) setSectionLength(suggestClipLength(duration));
  }, [duration]);

  const lengthOptions = CLIP_LENGTH_OPTIONS.includes(sectionLength)
    ? CLIP_LENGTH_OPTIONS
    : [sectionLength, ...CLIP_LENGTH_OPTIONS].sort((a, b) => a - b);
  const readySections = sectionList.filter((section) => clips[section.index]);
  const allCut = sectionList.length > 0 && readySections.length === sectionList.length;
  const selectedUrl = selected === null ? undefined : clipUrls[selected];
  const channel = buffer?.channels[0] ?? null;
  const locked = Boolean(busy) || cuttingAll || Boolean(sending);

  function resetAll() {
    setClips({});
    setSelected(null);
    setSent([]);
    setCaptionTouched(false);
    setError("");
    setNotice("");
  }

  function clipText(index: number): string {
    const base = caption.trim();
    return base ? `${base} — Part ${index}` : `Part ${index}`;
  }

  async function handleFile(next: File | undefined) {
    resetAll();
    setFile(null);
    setDuration(0);

    if (!next) return;
    if (!next.type.startsWith("video/")) {
      setError("Choose a video file.");
      return;
    }
    if (next.size > MAX_SOURCE_BYTES) {
      setError("Keep the source video under 500 MB.");
      return;
    }

    try {
      const seconds = await readVideoDuration(next);
      setFile(next);
      setDuration(seconds);
    } catch {
      setError("That file couldn't be read as a video.");
    }
  }

  async function cutClip(section: VideoSection): Promise<void> {
    const processor = processorRef.current;
    if (!processor || !file) throw new Error("Choose a video first.");

    setBusy({ index: section.index, label: "Cutting", progress: 0 });
    const blob = await processor.createClip(file, null, section, (progress) => {
      setBusy({ index: section.index, label: "Cutting", progress });
    });
    setClips((current) => ({ ...current, [section.index]: blob }));
  }

  async function handleCutAll() {
    if (cuttingAll || locked || sectionList.length === 0) return;

    const pending = sectionList.filter((section) => !clips[section.index]);
    if (pending.length === 0) return;

    setError("");
    setNotice("");
    setCuttingAll(true);

    try {
      for (const section of pending) {
        await cutClip(section);
        setSelected((current) => current ?? section.index);
      }
      setNotice("Every clip is cut. Check the caption, then send the batch to Buffer.");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not cut the clips.");
    } finally {
      setBusy(null);
      setCuttingAll(false);
    }
  }

  async function handleCutOne(section: VideoSection) {
    if (locked) return;

    if (clips[section.index]) {
      setSelected(section.index);
      return;
    }

    setError("");
    setNotice("");
    try {
      await cutClip(section);
      setSelected(section.index);
      setNotice(`Clip ${section.index} is ready.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not cut that clip.");
    } finally {
      setBusy(null);
    }
  }

  async function handleSendAll(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!channel) {
      setError("Connect a Facebook Page in Buffer first.");
      return;
    }

    const pending = readySections.filter((section) => !sent.includes(section.index));
    if (pending.length === 0) {
      setNotice("Those clips have already been sent to Buffer.");
      return;
    }

    let firstAt: Date | null = null;
    if (scheduleAt) {
      const parsed = new Date(scheduleAt);
      if (Number.isNaN(parsed.getTime())) {
        setError("That schedule time isn't valid.");
        return;
      }
      firstAt = parsed;
    }

    setError("");
    setNotice("");
    setSending({ position: 0, total: pending.length });

    try {
      for (const [position, section] of pending.entries()) {
        setSending({ position: position + 1, total: pending.length });

        const presign = await readJson<{ key: string; uploadUrl: string; publicUrl: string }>(
          await fetch("/api/presign", { method: "POST" }),
        );

        let upload: Response;
        try {
          upload = await fetch(presign.uploadUrl, {
            method: "PUT",
            headers: { "Content-Type": "video/mp4" },
            body: clips[section.index],
          });
        } catch {
          // A blocked cross-origin PUT rejects instead of answering.
          throw new Error(
            "The browser couldn't upload the clip. Add a CORS rule to the R2 bucket allowing PUT from this site.",
          );
        }
        if (!upload.ok) {
          throw new Error(`The clip upload was refused (${upload.status}).`);
        }

        const body: Record<string, string> = {
          key: presign.key,
          channelId: channel.id,
          text: clipText(section.index),
        };
        if (firstAt) {
          // Each part follows the previous one by its own length.
          const when = new Date(firstAt.getTime() + position * (section.end - section.start) * 1000);
          body.scheduleAt = when.toISOString();
        }

        await readJson<{ success?: boolean }>(
          await fetch("/api/publish", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }),
        );

        setSent((current) => [...current, section.index]);
      }

      setNotice(
        firstAt
          ? `${pending.length} clips scheduled with Buffer, starting ${firstAt.toLocaleString()} and one clip-length apart.`
          : `${pending.length} clips added to your ${channel.name} queue in Buffer.`,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not send the clips to Buffer.");
    } finally {
      setSending(null);
    }
  }

  return (
    <div className="reel-creator">
      <header className="reel-head">
        <div>
          <h1>Facebook Reels from your video</h1>
          <p>
            Choose a video, cut it into {minuteLabel(sectionLength)} vertical clips, and send every
            part to Buffer in one go. Clips export at 720p for quicker cutting.
          </p>
        </div>
        <span className={`reel-connection${channel ? " reel-connection-on" : ""}`}>
          <span className="reel-connection-dot" aria-hidden="true" />
          {channel ? `Connected to ${channel.name}` : "No Facebook Page connected"}
        </span>
      </header>

      <label className="file-picker reel-form">
        <span className="file-picker-icon" aria-hidden="true">
          +
        </span>
        <span>
          <strong>{file ? file.name : "Choose a video file"}</strong>
          <small>
            {file ? `${formatTimestamp(duration)} · ${(file.size / 1048576).toFixed(0)} MB` : "MP4, MOV or WebM, up to 500 MB"}
          </small>
        </span>
        <input
          type="file"
          accept="video/*"
          onChange={(event) => void handleFile(event.target.files?.[0])}
        />
      </label>

      {sectionList.length > 0 && (
        <section className="reel-source" aria-label="Clips">
          <div className="reel-source-head">
            <div>
              <h2>{titleFromFile(file?.name ?? "Video")}</h2>
              <p>
                {formatTimestamp(duration)} long · {sectionList.length} clips · every{" "}
                {minuteLabel(sectionLength)} · {readySections.length} cut
              </p>
            </div>
            <div className="reel-source-actions">
              <label className="section-length">
                Clip length
                <select
                  value={sectionLength}
                  onChange={(event) => setSectionLength(Number(event.target.value))}
                  aria-label="Clip length"
                  disabled={locked}
                >
                  {lengthOptions.map((option) => (
                    <option key={option} value={option}>
                      {minuteLabel(option)}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="reel-button-ghost"
                onClick={() => void handleCutAll()}
                disabled={locked || allCut}
              >
                {cuttingAll
                  ? `Cutting ${readySections.length + 1} of ${sectionList.length}…`
                  : allCut
                    ? `All ${sectionList.length} clips cut`
                    : `Cut all ${sectionList.length} clips`}
              </button>
            </div>
          </div>

          <div className="reel-clips">
            {sectionList.map((section) => {
              const ready = Boolean(clips[section.index]);
              const working = busy?.index === section.index;
              const done = sent.includes(section.index);

              return (
                <div
                  key={section.index}
                  className={`reel-clip${ready ? " reel-clip-ready" : ""}${done ? " reel-clip-sent" : ""}`}
                >
                  <div className="reel-clip-top">
                    <span className="reel-clip-index">
                      {String(section.index).padStart(2, "0")}
                    </span>
                    <span className="reel-clip-time">
                      {formatTimestamp(section.start)}–{formatTimestamp(section.end)}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="reel-clip-action"
                    onClick={() => void handleCutOne(section)}
                    disabled={locked && !working}
                  >
                    {working
                      ? `${busy.label}${busy.progress >= 0 ? ` ${busy.progress}%` : ""}`
                      : done
                        ? "Sent to Buffer"
                        : ready
                          ? "Preview clip"
                          : "Cut this clip"}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {readySections.length > 0 && (
        <section className="reel-publish" aria-label="Send clips to Buffer">
          <div className="reel-publish-preview">
            {selectedUrl ? (
              <video src={selectedUrl} controls playsInline />
            ) : (
              <div className="reel-preview-empty">
                <strong>{readySections.length}</strong>
                clip{readySections.length === 1 ? "" : "s"} cut
              </div>
            )}
          </div>

          <form className="reel-publish-form" onSubmit={handleSendAll}>
            <h2>
              Send {readySections.length} of {sectionList.length} clips
              <span>
                {sent.length > 0
                  ? `${sent.length} already sent to Buffer`
                  : "Buffer publishes them one after another"}
              </span>
            </h2>

            <label htmlFor="reel-caption">Caption</label>
            <input
              id="reel-caption"
              type="text"
              placeholder="Caption for the batch"
              value={caption}
              onChange={(event) => {
                setCaption(event.target.value);
                setCaptionTouched(true);
              }}
            />
            <p className="reel-hint">
              Each post is numbered: “{clipText(readySections[0]?.index ?? 1)}”, “
              {clipText((readySections[0]?.index ?? 1) + 1)}”…
            </p>

            <label htmlFor="reel-schedule">First part (optional)</label>
            <input
              id="reel-schedule"
              type="datetime-local"
              value={scheduleAt}
              onChange={(event) => setScheduleAt(event.target.value)}
            />
            <p className="reel-hint">
              {scheduleAt
                ? `Part 1 at ${new Date(scheduleAt).toLocaleString()}, each next part one clip-length later.`
                : "Leave empty to add every clip to the next free slots in your Buffer queue."}
            </p>

            <button
              type="submit"
              className="watch-button reel-publish-btn"
              disabled={Boolean(sending) || locked || !channel}
            >
              {sending
                ? `Sending ${sending.position} of ${sending.total}…`
                : `Send ${readySections.length} clip${readySections.length === 1 ? "" : "s"} to ${channel?.name ?? "Buffer"}`}
            </button>
          </form>
        </section>
      )}

      {!file && (
        <div className="reel-empty">
          <PasteIcon />
          <p>Choose a video file to cut it into Reels and send them to Buffer.</p>
        </div>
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

/* ─── Icons ─── */

function PasteIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 48 48" strokeLinecap="round" strokeLinejoin="round">
      <rect x="12" y="6" width="24" height="36" rx="3" />
      <path d="M20 6V3a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v3" />
      <line x1="18" y1="18" x2="30" y2="18" />
      <line x1="18" y1="24" x2="30" y2="24" />
      <line x1="18" y1="30" x2="26" y2="30" />
    </svg>
  );
}


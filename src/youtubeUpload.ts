export type YoutubePrivacy = "private" | "unlisted" | "public";

export interface YoutubeUploadMetadata {
  snippet: {
    title: string;
    description: string;
    categoryId: "22";
  };
  status: {
    privacyStatus: YoutubePrivacy;
    publishAt?: string;
  };
}

export class YoutubeUploadNetworkError extends Error {
  constructor() {
    super("The browser couldn't reach YouTube's upload service.");
    this.name = "YoutubeUploadNetworkError";
  }
}

export function createYoutubeUploadMetadata(
  title: string,
  description: string,
  privacyStatus: YoutubePrivacy,
  publishAt?: string,
): YoutubeUploadMetadata {
  const metadata: YoutubeUploadMetadata = {
    snippet: { title: title.trim().slice(0, 100), description: description.trim().slice(0, 5000), categoryId: "22" },
    status: { privacyStatus: publishAt ? "private" : privacyStatus },
  };
  if (publishAt) metadata.status.publishAt = new Date(publishAt).toISOString();
  return metadata;
}

export function uploadYoutubeBlob(
  uploadUrl: string,
  accessToken: string,
  blob: Blob,
  onProgress: (progress: number) => void,
): Promise<{ id: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(uploadUrl);
    if (url.origin !== "https://www.googleapis.com") {
      reject(new Error("YouTube returned an invalid upload URL."));
      return;
    }

    const request = new XMLHttpRequest();
    request.open("PUT", url.toString());
    request.setRequestHeader("Authorization", `Bearer ${accessToken}`);
    request.setRequestHeader("Content-Type", "video/mp4");
    request.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };
    request.onerror = () => reject(new YoutubeUploadNetworkError());
    request.onabort = () => reject(new Error("The YouTube upload was canceled."));
    request.onload = () => {
      let response: unknown;
      try {
        response = JSON.parse(request.responseText);
      } catch {
        response = null;
      }
      if (request.status < 200 || request.status >= 300) {
        const errorMessage = typeof response === "object" && response !== null
          && "error" in response && typeof response.error === "object" && response.error !== null
          && "message" in response.error && typeof response.error.message === "string"
          ? response.error.message
          : `YouTube upload failed (${request.status}).`;
        reject(new Error(errorMessage));
        return;
      }
      const id = typeof response === "object" && response !== null
        && "id" in response && typeof response.id === "string"
        ? response.id
        : "";
      if (!id) {
        reject(new Error("YouTube completed the upload but returned no video ID."));
        return;
      }
      onProgress(100);
      resolve({ id });
    };
    request.send(blob);
  });
}

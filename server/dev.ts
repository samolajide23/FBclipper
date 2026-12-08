import { createServer } from "node:http";
import dotenv from "dotenv";
import {
  handleAuthCallback,
  handleAuthLogout,
  handleAuthStart,
  handleAuthStatus,
  handleHealth,
  handlePresign,
  handleProject,
  handleProjectClipUpload,
  handleProjects,
  handlePublish,
  handleStatus,
  handleYouTubeJob,
  handleYouTubeStart,
  handleYoutubeUploadSession,
} from "./handlers.js";
import { sendJson } from "./core.js";
import { cleanupFastCutSources, handleFastCut, handleFastCutSource } from "./fastCut.js";

dotenv.config({ path: ".env.local" });

const apiPort = Number(process.env.API_PORT ?? 3001);

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const route = `${req.method ?? "GET"} ${url.pathname}`;
  const run = (handler: (request: typeof req, response: typeof res) => void | Promise<void>) => {
    void Promise.resolve(handler(req, res)).catch((error: unknown) => {
      console.error(`${route} failed:`, error instanceof Error ? error.message : error);
      if (!res.headersSent) sendJson(res, 500, { error: "Unexpected server error." });
    });
  };

  if (/^\/api\/projects\/[a-f0-9-]{36}\/clips\/\d+\/upload-url$/i.test(url.pathname)) {
    run(handleProjectClipUpload);
    return;
  }
  if (/^\/api\/projects\/[a-f0-9-]{36}$/i.test(url.pathname)) {
    run(handleProject);
    return;
  }

  switch (route) {
    case "GET /api/health":
      run(handleHealth);
      return;
    case "GET /api/auth/status":
      run(handleAuthStatus);
      return;
    case "GET /api/auth/start":
      run(handleAuthStart);
      return;
    case "GET /api/auth/callback":
      run(handleAuthCallback);
      return;
    case "POST /api/auth/logout":
      run(handleAuthLogout);
      return;
    case "GET /api/status":
      run(handleStatus);
      return;
    case "GET /api/projects":
    case "POST /api/projects":
      run(handleProjects);
      return;
    case "POST /api/presign":
      run(handlePresign);
      return;
    case "POST /api/publish":
      run(handlePublish);
      return;
    case "POST /api/youtube-upload-session":
      run(handleYoutubeUploadSession);
      return;
    case "POST /api/youtube":
      run(handleYouTubeStart);
      return;
    case "GET /api/youtube/job":
      run(handleYouTubeJob);
      return;
    case "POST /api/fast-cut/source":
      run(handleFastCutSource);
      return;
    case "POST /api/fast-cut":
      run(handleFastCut);
      return;
    default:
      sendJson(res, 404, { error: "Not found." });
  }
});

server.on("close", () => void cleanupFastCutSources());

server.listen(apiPort, "127.0.0.1", () => {
  console.log(`Still API listening at http://127.0.0.1:${apiPort}`);
});

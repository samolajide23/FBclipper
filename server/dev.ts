import { createServer } from "node:http";
import dotenv from "dotenv";
import {
  handleHealth,
  handlePresign,
  handlePublish,
  handleStatus,
  handleYouTubeJob,
  handleYouTubeStart,
} from "./handlers";
import { sendJson } from "./core";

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

  switch (route) {
    case "GET /api/health":
      run(handleHealth);
      return;
    case "GET /api/status":
      run(handleStatus);
      return;
    case "POST /api/presign":
      run(handlePresign);
      return;
    case "POST /api/publish":
      run(handlePublish);
      return;
    case "POST /api/youtube":
      run(handleYouTubeStart);
      return;
    case "GET /api/youtube/job":
      run(handleYouTubeJob);
      return;
    default:
      sendJson(res, 404, { error: "Not found." });
  }
});

server.listen(apiPort, "127.0.0.1", () => {
  console.log(`Still API listening at http://127.0.0.1:${apiPort}`);
});


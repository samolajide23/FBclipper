import type { IncomingMessage, ServerResponse } from "node:http";
import {
  handleAuthCallback,
  handleAuthLogout,
  handleAuthPassword,
  handleAuthStart,
  handleAuthStatus,
} from "../../server/handlers.js";
import { sendJson } from "../../server/core.js";

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  switch (`${req.method ?? "GET"} ${pathname}`) {
    case "GET /api/auth/callback":
      handleAuthCallback(req, res);
      return;
    case "POST /api/auth/logout":
      handleAuthLogout(req, res);
      return;
    case "POST /api/auth/password":
      handleAuthPassword(req, res);
      return;
    case "GET /api/auth/start":
      handleAuthStart(req, res);
      return;
    case "GET /api/auth/status":
      handleAuthStatus(req, res);
      return;
    default:
      sendJson(res, 404, { error: "Not found." });
  }
}

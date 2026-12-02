import type { IncomingMessage, ServerResponse } from "node:http";
import { handleClipWorkerSession } from "../server/handlers.js";

export const config = { maxDuration: 60 };

export default function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  return handleClipWorkerSession(req, res);
}

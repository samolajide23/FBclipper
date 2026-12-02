import type { IncomingMessage, ServerResponse } from "node:http";
import { handleYouTubeStart } from "../server/handlers.js";

export default function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  return handleYouTubeStart(req, res);
}

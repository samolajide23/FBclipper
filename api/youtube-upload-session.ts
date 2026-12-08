import type { IncomingMessage, ServerResponse } from "node:http";
import { handleYoutubeUploadSession } from "../server/handlers.js";

export default function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  return handleYoutubeUploadSession(req, res);
}

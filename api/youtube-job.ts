import type { IncomingMessage, ServerResponse } from "node:http";
import { handleYouTubeJob } from "../server/handlers";

export default function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  return handleYouTubeJob(req, res);
}


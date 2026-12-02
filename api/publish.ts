import type { IncomingMessage, ServerResponse } from "node:http";
import { handlePublish } from "../server/handlers.js";

export default function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  return handlePublish(req, res);
}

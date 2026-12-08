import type { IncomingMessage, ServerResponse } from "node:http";
import { handleAuthCallback } from "../../server/handlers.js";

export default function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  return handleAuthCallback(req, res);
}

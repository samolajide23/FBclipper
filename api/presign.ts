import type { IncomingMessage, ServerResponse } from "node:http";
import { handlePresign } from "../server/handlers.js";

export default function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  return handlePresign(req, res);
}

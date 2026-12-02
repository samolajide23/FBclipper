import type { IncomingMessage, ServerResponse } from "node:http";
import { handleStatus } from "../server/handlers.js";

export default function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  return handleStatus(req, res);
}

import type { IncomingMessage, ServerResponse } from "node:http";
import { handleProject } from "../../server/handlers.js";

export default function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  return handleProject(req, res);
}

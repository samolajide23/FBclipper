import type { IncomingMessage, ServerResponse } from "node:http";
import { handleProjects } from "../server/handlers.js";

export default function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  return handleProjects(req, res);
}

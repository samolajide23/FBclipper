import type { IncomingMessage, ServerResponse } from "node:http";
import { handleProjectClipUpload } from "../../../../../server/handlers.js";

export default function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  return handleProjectClipUpload(req, res);
}

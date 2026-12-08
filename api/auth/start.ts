import type { IncomingMessage, ServerResponse } from "node:http";
import { handleAuthStart } from "../../server/handlers.js";

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  handleAuthStart(req, res);
}

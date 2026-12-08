import type { IncomingMessage, ServerResponse } from "node:http";
import { handleAuthStatus } from "../../server/handlers.js";

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  handleAuthStatus(req, res);
}

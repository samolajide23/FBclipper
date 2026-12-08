import type { IncomingMessage, ServerResponse } from "node:http";
import { handleAuthLogout } from "../../server/handlers.js";

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  handleAuthLogout(req, res);
}

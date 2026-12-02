import type { IncomingMessage, ServerResponse } from "node:http";
import { handleHealth } from "../server/handlers.js";

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  handleHealth(req, res);
}

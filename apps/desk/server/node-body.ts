// Reading a request body in the Node dev server, with the size limit.
//
// An oversized body is read to its end, discarded, before the 413 answer is
// sent (QA round 3, L-4). Leaving the read loop early destroyed the request,
// and with it the socket, so about one oversized request in three got a
// connection reset instead of the 413.

import type { IncomingMessage } from "node:http";
import { maxBodyBytes } from "./web";

/** The body as text, or "too large" once it passes the route's limit. */
export async function readNodeBody(req: IncomingMessage): Promise<{ text: string } | { tooLarge: true }> {
  const limit = maxBodyBytes(new URL(req.url ?? "/", "http://x").pathname);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size <= limit) chunks.push(chunk as Buffer);
  }
  return size > limit ? { tooLarge: true } : { text: Buffer.concat(chunks).toString("utf8") };
}

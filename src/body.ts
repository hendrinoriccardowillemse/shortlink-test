import type { IncomingMessage } from "node:http";

// A refused body is still read to its end, up to this much, so the client gets the refusal
// instead of a connection reset. Past this the request is dropped.
const MAX_DISCARD_BYTES = 1024 * 1024;

/** The request's media type, lower case and without parameters; empty if it has none. */
export const mediaTypeOf = (request: IncomingMessage) =>
  request.headers["content-type"]?.split(";", 1)[0]!.trim().toLowerCase() ?? "";

/** Reads the whole body, keeping at most `keep` bytes; undefined if it is longer than `keep`. */
export const readBody = (request: IncomingMessage, keep: number) =>
  new Promise<Buffer | undefined>((resolve, reject) => {
    // Declared too big to read even to throw away.
    if (Number(request.headers["content-length"] ?? 0) > MAX_DISCARD_BYTES) return resolve(undefined);
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_DISCARD_BYTES) {
        request.destroy();
        resolve(undefined);
      } else if (size <= keep) chunks.push(chunk);
    });
    request.on("end", () => resolve(size <= keep ? Buffer.concat(chunks) : undefined));
    request.on("error", reject);
  });

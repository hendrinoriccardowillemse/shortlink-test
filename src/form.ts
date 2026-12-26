import type { IncomingMessage } from "node:http";

// Room for a 2,048-character Destination with every character percent-encoded, plus the token.
export const MAX_FORM_BYTES = 8 * 1024;
// A refused body is still read to its end, up to this much, so the client gets the refusal
// instead of a connection reset. Past this the request is dropped.
const MAX_DISCARD_BYTES = 1024 * 1024;

export type FormResult = { form: URLSearchParams } | { problem: "too_large" | "not_a_form" };

/** Reads the whole body, keeping at most `keep` bytes; undefined if it is longer than `keep`. */
const readBody = (request: IncomingMessage, keep: number) =>
  new Promise<Buffer | undefined>((resolve, reject) => {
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

const declaredLength = (request: IncomingMessage) => Number(request.headers["content-length"] ?? 0);

/** Reads an `application/x-www-form-urlencoded` body of at most MAX_FORM_BYTES. */
export async function readForm(request: IncomingMessage): Promise<FormResult> {
  const type = request.headers["content-type"]?.split(";", 1)[0]!.trim().toLowerCase();
  const tooBigToRead = declaredLength(request) > MAX_DISCARD_BYTES;
  if (type !== "application/x-www-form-urlencoded") {
    if (!tooBigToRead) await readBody(request, 0);
    return { problem: "not_a_form" };
  }
  if (tooBigToRead) return { problem: "too_large" };
  const body = await readBody(request, MAX_FORM_BYTES);
  return body === undefined ? { problem: "too_large" } : { form: new URLSearchParams(body.toString("utf8")) };
}

/** The one value of a field, or undefined if it is missing or given more than once. */
export const onlyValue = (form: URLSearchParams, name: string) => {
  const values = form.getAll(name);
  return values.length === 1 ? values[0] : undefined;
};

import type { IncomingMessage } from "node:http";

// Room for a 2,048-character Destination with every character percent-encoded, plus the token.
export const MAX_FORM_BYTES = 8 * 1024;

export type FormResult = { form: URLSearchParams } | { problem: "too_large" | "not_a_form" };

/** Reads an `application/x-www-form-urlencoded` body of at most MAX_FORM_BYTES. */
export async function readForm(request: IncomingMessage): Promise<FormResult> {
  const type = request.headers["content-type"]?.split(";", 1)[0]!.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return { problem: "not_a_form" };
  if (Number(request.headers["content-length"] ?? 0) > MAX_FORM_BYTES) return { problem: "too_large" };
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_FORM_BYTES) return { problem: "too_large" };
    chunks.push(chunk);
  }
  return { form: new URLSearchParams(Buffer.concat(chunks).toString("utf8")) };
}

/** The one value of a field, or undefined if it is missing or given more than once. */
export const onlyValue = (form: URLSearchParams, name: string) => {
  const values = form.getAll(name);
  return values.length === 1 ? values[0] : undefined;
};

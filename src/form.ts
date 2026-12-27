import type { IncomingMessage } from "node:http";
import { mediaTypeOf, readBody } from "./body.ts";

// Room for a 2,048-character Destination with every character percent-encoded, plus the token.
export const MAX_FORM_BYTES = 8 * 1024;
export type FormResult = { form: URLSearchParams } | { problem: "too_large" | "not_a_form" };

/** Reads an `application/x-www-form-urlencoded` body of at most MAX_FORM_BYTES. */
export async function readForm(request: IncomingMessage): Promise<FormResult> {
  const isForm = mediaTypeOf(request) === "application/x-www-form-urlencoded";
  const body = await readBody(request, isForm ? MAX_FORM_BYTES : 0);
  if (!isForm) return { problem: "not_a_form" };
  return body === undefined ? { problem: "too_large" } : { form: new URLSearchParams(body.toString("utf8")) };
}

/** The one value of a field, or undefined if it is missing or given more than once. */
export const onlyValue = (form: URLSearchParams, name: string) => {
  const values = form.getAll(name);
  return values.length === 1 ? values[0] : undefined;
};

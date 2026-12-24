import { randomBytes } from "node:crypto";

// The one place the Short code format lives: 8 characters from the 62 letters and digits.
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const LENGTH = 8;
const SHORT_CODE = /^[A-Za-z0-9]{8}$/;
// Bytes at or above this are rejected, so each of the 62 characters is equally likely (248 = 4 × 62).
const REJECT_AT_OR_ABOVE = 256 - (256 % ALPHABET.length);

export const isShortCode = (text: string): boolean => SHORT_CODE.test(text);

/** A random Short code, from a cryptographically secure source with rejection sampling. */
export function generateShortCode(): string {
  let code = "";
  while (code.length < LENGTH) {
    for (const byte of randomBytes(LENGTH * 2)) {
      if (byte < REJECT_AT_OR_ABOVE) code += ALPHABET[byte % ALPHABET.length];
      if (code.length === LENGTH) break;
    }
  }
  return code;
}

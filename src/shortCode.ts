import { randomBytes } from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const LENGTH = 8;
// Bytes at or above this are rejected, so each of the 62 characters is equally likely (248 = 4 × 62).
const LIMIT = 256 - (256 % ALPHABET.length);

/** A random 8-character Short code of letters and digits, from a cryptographically secure source. */
export function generateShortCode(): string {
  let code = "";
  while (code.length < LENGTH) {
    for (const byte of randomBytes(LENGTH * 2)) {
      if (byte < LIMIT) code += ALPHABET[byte % ALPHABET.length];
      if (code.length === LENGTH) break;
    }
  }
  return code;
}

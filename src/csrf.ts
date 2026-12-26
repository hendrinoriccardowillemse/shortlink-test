// The anti-CSRF token (SR4): a random value in a `__Host-` cookie that the Owner page also
// puts in its form. Another site can neither read the cookie nor set one for this host, so it
// can't make a request that carries the same value in both. It is replaced whenever it is
// missing, expired or malformed. It is tied to the browser, not to the platform's sign-in session.
import { randomBytes, timingSafeEqual } from "node:crypto";

const COOKIE = "__Host-csrf";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const cookieValues = (cookieHeader: string | undefined) =>
  (cookieHeader ?? "")
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${COOKIE}=`))
    .map((pair) => pair.slice(COOKIE.length + 1));

/** The token in the request's cookie, if there is exactly one and it is well-formed. */
export const tokenFrom = (cookieHeader: string | undefined): string | undefined => {
  const values = cookieValues(cookieHeader);
  return values.length === 1 && TOKEN.test(values[0]!) ? values[0] : undefined;
};

export const newToken = () => randomBytes(32).toString("base64url");

// No longer than the platform's 8-hour sign-in session (SR7).
const MAX_AGE_SECONDS = 8 * 60 * 60;

export const cookieFor = (token: string) =>
  `${COOKIE}=${token}; Path=/; Max-Age=${MAX_AGE_SECONDS}; Secure; HttpOnly; SameSite=Strict`;

/** Whether the form's token is the one in the request's cookie. */
export const tokenMatches = (cookieHeader: string | undefined, formToken: string | undefined): formToken is string => {
  const expected = tokenFrom(cookieHeader);
  if (expected === undefined || formToken === undefined || !TOKEN.test(formToken)) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(formToken));
};

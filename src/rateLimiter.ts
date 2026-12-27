// The rate limiter: one budget of requests per client in a fixed window, per replica and in
// memory. A new kind of budget is one more createRateLimiter call. The client address stays
// inside this module and is dropped when the window ends: it is never returned, stored or
// logged (SR6).
import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";
import type { Clock } from "./clock.ts";

const WINDOW_MS = 60_000;
// Bounds the memory a client with many addresses can take, at well under 10 MB a budget.
const MAX_CLIENTS = 10_000;

export type RateLimitDecision =
  | { allowed: true }
  | {
      allowed: false;
      retryAfterSeconds: number;
      /** Whether this is the client's first refusal in this window, so a flood can be recorded once. */
      firstRefusal: boolean;
    };

/** Counts a request against its client's budget, and decides whether it may go ahead. */
export type RateLimiter = (headers: IncomingHttpHeaders) => RateLimitDecision;

export interface RateLimiterOptions {
  /** How many requests one client may make in each one-minute window. */
  perMinute: number;
  clock: Clock;
  /** How many clients are remembered in one window; past that, the one seen first is forgotten. */
  maxClients?: number;
}

// Not an address, so it can't be any real client's key.
const UNKNOWN_CLIENT = "unknown";

// One IPv6 customer holds at least a /64, so a budget per address would be no limit at all.
const ipv6Client = (address: string) => {
  // The URL parser gives the one canonical spelling: lowercase hex, no leading zeros. It takes no zone ID.
  const url = `http://[${address}]`;
  if (!URL.canParse(url)) return UNKNOWN_CLIENT;
  const canonical = new URL(url).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
  if (mapped) {
    return mapped
      .slice(1)
      .map((group) => Number.parseInt(group, 16))
      .flatMap((group) => [group >> 8, group & 0xff])
      .join(".");
  }
  const [head = "", tail = ""] = canonical.split("::");
  const groupsOf = (part: string) => (part === "" ? [] : part.split(":"));
  const omitted = 8 - groupsOf(head).length - groupsOf(tail).length;
  const groups = [...groupsOf(head), ...Array<string>(omitted).fill("0"), ...groupsOf(tail)];
  return `${groups.slice(0, 4).join(":")}::/64`;
};

/**
 * Who a request counts against: the rightmost forwarded address, the one the ingress adds. Every
 * entry before it is the client's own writing and is ignored. When the rightmost entry is missing
 * or isn't an address, the request counts against one budget shared by all such requests: refusing
 * them would turn an ingress fault into an outage, and letting them through would be a way round.
 */
const clientOf = (headers: IncomingHttpHeaders) => {
  // Node joins a repeated X-Forwarded-For with commas, in order, so the last entry is still the ingress's.
  const forwarded = String(headers["x-forwarded-for"] ?? "");
  const address = forwarded.slice(forwarded.lastIndexOf(",") + 1).trim();
  const version = isIP(address);
  if (version === 4) return address;
  return version === 6 ? ipv6Client(address) : UNKNOWN_CLIENT;
};

export function createRateLimiter({ perMinute, clock, maxClients = MAX_CLIENTS }: RateLimiterOptions): RateLimiter {
  // One window for all clients, so ending it forgets every address at once.
  const counts = new Map<string, number>();
  let windowStart = -Infinity;

  return (headers) => {
    const now = clock().getTime();
    // A clock set back also starts a new window, or its clients could wait far longer than one.
    if (now < windowStart || now >= windowStart + WINDOW_MS) {
      counts.clear();
      windowStart = now;
    }

    const client = clientOf(headers);
    const count = (counts.get(client) ?? 0) + 1;
    if (count === 1 && counts.size >= maxClients) {
      // Forgetting a client gives it a fresh budget. Refusing new clients instead would let one
      // sender with many addresses lock every Visitor out.
      const [oldest] = counts.keys();
      if (oldest !== undefined) counts.delete(oldest);
    }
    counts.set(client, count);

    if (count <= perMinute) return { allowed: true };
    return {
      allowed: false,
      retryAfterSeconds: Math.ceil((windowStart + WINDOW_MS - now) / 1000),
      firstRefusal: count === perMinute + 1,
    };
  };
}

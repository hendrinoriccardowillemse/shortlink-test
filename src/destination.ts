// Destination validation (SR3, user stories 5 to 8). The reasons are shown to the Owner,
// and never carry the input: a rejected Destination is never logged (SR5).
const MAX_LENGTH = 2_048;

export const REASONS = {
  empty: "Paste a Destination to shorten.",
  tooLong: "That Destination is over 2,048 characters.",
  notWeb: "Only http and https Destinations can be shortened.",
  malformed: "That is not a complete web address. Check it starts with https:// and has no spaces.",
  ownHost: "That Destination is a Short link on this service. A Short link cannot point at another one.",
} as const;

export type DestinationCheck = { destination: string } | { reason: string };

const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;
// The URL parser quietly drops tabs and line breaks, and trims controls and spaces; refuse them instead.
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f]/;

/**
 * A Destination as it will be stored: the normalised form of an absolute http or https URL
 * that parses cleanly, is at most 2,048 characters and isn't on any of the service's own hosts.
 */
export function checkDestination(input: string, ownHosts: readonly string[]): DestinationCheck {
  const text = input.trim();
  if (text === "") return { reason: REASONS.empty };
  if (text.length > MAX_LENGTH) return { reason: REASONS.tooLong };
  const scheme = SCHEME.exec(text)?.[1]!.toLowerCase();
  if (scheme === undefined) return { reason: REASONS.malformed };
  if (scheme !== "http" && scheme !== "https") return { reason: REASONS.notWeb };
  // Absolute means an authority after the scheme: `http:example.org` is a typo, not a URL.
  if (!/^https?:\/\//i.test(text) || CONTROL_OR_SPACE.test(text)) return { reason: REASONS.malformed };
  const url = URL.parse(text);
  if (!url || url.hostname === "") return { reason: REASONS.malformed };
  if (url.href.length > MAX_LENGTH) return { reason: REASONS.tooLong };
  if (ownHosts.includes(url.hostname.replace(/\.$/, ""))) return { reason: REASONS.ownHost };
  return { destination: url.href };
}

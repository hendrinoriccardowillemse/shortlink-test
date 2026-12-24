// The domain core. Create, list and delete join follow in later chunks.
import type { Clock } from "./clock.js";
import type { LinkStore, StoredLink } from "./linkStore.js";
import { errorFields, type Log } from "./log.js";

export interface LinkServiceDependencies {
  linkStore: LinkStore;
  clock: Clock;
  generateShortCode: () => string;
  log: Log;
}

export interface LinkService {
  /** The Destination of a Short link that works, after adding a Click; undefined if it doesn't work. */
  follow(shortCode: string): Promise<string | undefined>;
  /** The Destination of a Short link that works, without adding a Click. */
  destinationOf(shortCode: string): Promise<string | undefined>;
}

// Checked again on the way out, so a bad row (a restored backup, a bug in create) can
// never send a Visitor to script, data or a local file.
const isWebUrl = (text: string) => {
  const protocol = URL.parse(text)?.protocol;
  return protocol === "https:" || protocol === "http:";
};

/** The Destination of a Short link that works; undefined if it is deleted or its Destination is unusable. */
const workingDestination = (link: StoredLink | undefined) =>
  link && link.deletedAt === undefined && link.destination !== undefined && isWebUrl(link.destination)
    ? link.destination
    : undefined;

export function createLinkService({ linkStore, log }: LinkServiceDependencies): LinkService {
  const destinationOf = async (shortCode: string) => workingDestination(await linkStore.get(shortCode));

  // A Click that can't be counted is dropped: the Visitor is sent on regardless.
  const addClick = async (shortCode: string) => {
    try {
      if (!(await linkStore.addClick(shortCode))) log("click_dropped", { reason: "conflict" });
    } catch (error) {
      log("click_dropped", { reason: "storage_error", ...errorFields(error) });
    }
  };

  return {
    destinationOf,
    async follow(shortCode) {
      const destination = await destinationOf(shortCode);
      if (destination !== undefined) await addClick(shortCode);
      return destination;
    },
  };
}

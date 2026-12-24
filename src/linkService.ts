// The domain core. Create, list and delete join follow in later chunks.
import type { Clock } from "./clock.js";
import type { LinkStore } from "./linkStore.js";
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

export function createLinkService({ linkStore, log }: LinkServiceDependencies): LinkService {
  const destinationOf = async (shortCode: string) => (await linkStore.get(shortCode))?.destination;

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

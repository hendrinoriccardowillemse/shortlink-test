// The domain core: create, list, delete and follow Short links.
import type { Clock } from "./clock.ts";
import { checkDestination } from "./destination.ts";
import { isWorking, type LinkStore, type StoredLink, type WorkingLink } from "./linkStore.ts";
import { errorFields, type Log } from "./log.ts";

export interface LinkServiceDependencies {
  linkStore: LinkStore;
  clock: Clock;
  generateShortCode: () => string;
  /** Every host that reaches the service, lower case; a Destination may not be on any of them. */
  ownHosts: readonly string[];
  log: Log;
}

/** Created; rejected, with the reason to show; or failed, with the error to show. */
export type CreateResult = { created: StoredLink } | { rejected: string } | { failed: string };

/** Deleted; not found, when no Short link with that Short code still works; or failed, with the error to show. */
export type DeleteResult = "deleted" | "not_found" | { failed: string };

// 62⁸ codes make even one collision vanishingly rare, so a few in a row means something is wrong.
const CREATE_ATTEMPTS = 5;

export interface LinkService {
  /**
   * A new Short link to the Destination, under a Short code that has never been used;
   * or, if the Destination can't be shortened, the reason to show the Owner.
   */
  create(destination: string): Promise<CreateResult>;
  /** The Destination of a Short link that works, after adding a Click; undefined if it doesn't work. */
  follow(shortCode: string): Promise<string | undefined>;
  /** The Destination of a Short link that works, without adding a Click. */
  destinationOf(shortCode: string): Promise<string | undefined>;
  /** The Short link, if it still works; undefined if its Short code is unknown or deleted. */
  find(shortCode: string): Promise<WorkingLink | undefined>;
  /** Deletes the Short link: it stops working at once, its Destination is erased and its Short code is kept. */
  delete(shortCode: string): Promise<DeleteResult>;
  /** Every Short link that still works, newest first. */
  list(): Promise<StoredLink[]>;
}

// How long a Visitor waits for their Click to be counted before being sent on anyway.
// The count carries on in the background, so a slow Click is late, not lost.
const CLICK_WAIT_MS = 1_000;

/**
 * The Destination of a Short link that works, as the normalised, percent-encoded URL
 * that was checked; undefined if it is deleted or its Destination is unusable.
 * Checked again on the way out, so a bad row (a restored backup, a bug in create)
 * can never send a Visitor to script, data or a local file.
 */
const workingDestination = (link: StoredLink | undefined) => {
  if (!link || !isWorking(link)) return undefined;
  const url = URL.parse(link.destination);
  return url && (url.protocol === "https:" || url.protocol === "http:") ? url.href : undefined;
};

const waitAtMost = (promise: Promise<void>, ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
    void promise.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });

export function createLinkService({ linkStore, clock, generateShortCode, ownHosts, log }: LinkServiceDependencies): LinkService {
  const destinationOf = async (shortCode: string) => workingDestination(await linkStore.get(shortCode));

  // A Click that can't be counted is dropped: the Visitor is sent on regardless.
  const addClick = async (shortCode: string) => {
    try {
      if (!(await linkStore.addClick(shortCode))) log("click_dropped", { reason: "conflict" });
    } catch (error) {
      log("click_dropped", { reason: "storage_error", ...errorFields(error) });
    }
  };

  // Storage can keep a delete and still lose the answer on the way back, so an error alone doesn't
  // mean nothing was deleted: read the Short link again before saying so, here and in the audit log.
  const wasDeletedAt = async (shortCode: string, deletedAt: Date) => {
    try {
      return (await linkStore.get(shortCode))?.deletedAt?.getTime() === deletedAt.getTime();
    } catch {
      return false;
    }
  };

  return {
    async create(input) {
      const check = checkDestination(input, ownHosts);
      if ("reason" in check) return { rejected: check.reason };
      // A Short code already taken, deleted ones included, is never given out again: draw another.
      for (let attempt = 1; attempt <= CREATE_ATTEMPTS; attempt++) {
        const link: StoredLink = { shortCode: generateShortCode(), destination: check.destination, clickTotal: 0, createdAt: clock() };
        let inserted: boolean;
        try {
          inserted = await linkStore.insertIfAbsent(link);
        } catch (error) {
          log("short_link_not_saved", errorFields(error));
          return { failed: "The Short link could not be saved. Try again." };
        }
        if (inserted) return { created: link };
        log("short_code_taken", { attempt });
      }
      return { failed: "No free Short code was found. Try again." };
    },
    destinationOf,
    async find(shortCode) {
      const link = await linkStore.get(shortCode);
      return link && isWorking(link) ? link : undefined;
    },
    async delete(shortCode) {
      const deletedAt = clock();
      try {
        return (await linkStore.markDeleted(shortCode, deletedAt)) ? "deleted" : "not_found";
      } catch (error) {
        if (await wasDeletedAt(shortCode, deletedAt)) return "deleted";
        log("short_link_not_deleted", errorFields(error));
        return { failed: "The Short link may not have been deleted. Try again." };
      }
    },
    list: () => linkStore.list(),
    async follow(shortCode) {
      const destination = await destinationOf(shortCode);
      if (destination !== undefined) await waitAtMost(addClick(shortCode), CLICK_WAIT_MS);
      return destination;
    },
  };
}

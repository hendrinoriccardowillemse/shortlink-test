/** A Short link as the link store holds it. */
export interface StoredLink {
  shortCode: string;
  /** Absent once the Short link is deleted. */
  destination?: string;
  clickTotal: number;
  createdAt: Date;
  deletedAt?: Date;
}

/** A Short link that still works, so it has its Destination. */
export type WorkingLink = StoredLink & { destination: string };

/** Whether the Short link still works: it isn't deleted, and has a Destination to send a Visitor to. */
export const isWorking = (link: StoredLink): link is WorkingLink =>
  link.deletedAt === undefined && link.destination !== undefined;

export interface LinkStore {
  /**
   * Inserts the Short link; false if its Short code already belongs to another, deleted ones included.
   * True whenever storage kept it, even if storage's answer was lost. Rejects if it wasn't kept, or
   * if storage can't say.
   */
  insertIfAbsent(link: StoredLink): Promise<boolean>;
  get(shortCode: string): Promise<StoredLink | undefined>;
  /** The Short links that still work (not deleted), newest first. */
  list(): Promise<StoredLink[]>;
  /** Adds one Click to the Click total. False if it could not be added (the Click is dropped). */
  addClick(shortCode: string): Promise<boolean>;
  /**
   * Erases the Destination and Click total of a Short link that works and marks it deleted, keeping
   * its Short code so it is never given out again. False if there is no such Short link, or it is already deleted.
   */
  markDeleted(shortCode: string, deletedAt: Date): Promise<boolean>;
  /** Resolves when storage and the links table can be reached; rejects otherwise. */
  ping(): Promise<void>;
}

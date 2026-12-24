/** A Short link as the link store holds it. */
export interface StoredLink {
  shortCode: string;
  /** Absent once the Short link is deleted. */
  destination?: string;
  clickTotal: number;
  createdAt: Date;
  deletedAt?: Date;
}

export interface LinkStore {
  /** Inserts the Short link; false if its Short code already exists, deleted ones included. */
  insertIfAbsent(link: StoredLink): Promise<boolean>;
  get(shortCode: string): Promise<StoredLink | undefined>;
  /** The Short links that still work (not deleted), newest first. */
  list(): Promise<StoredLink[]>;
  /** Adds one Click to the Click total. False if it could not be added (the Click is dropped). */
  addClick(shortCode: string): Promise<boolean>;
  /** Resolves when storage and the links table can be reached; rejects otherwise. */
  ping(): Promise<void>;
}

import { randomUUID } from "node:crypto";
import { RestError, type TableClient } from "@azure/data-tables";
import { isWorking, type LinkStore, type MalformedRow, type StoredLink } from "./linkStore.ts";
import { isShortCode } from "./shortCode.ts";

// One entity per Short code: the Short code is the partition key, so a lookup is a single key read.
const ROW_KEY = "";

interface LinkEntity {
  partitionKey: string;
  rowKey: string;
  destination?: string;
  clickTotal: number;
  createdAt: Date;
  deletedAt?: Date;
  /** Random, new for each insert: tells this insert's row from any other Short link's. Gone once deleted. */
  insertId?: string;
}

const statusOf = (error: unknown) => (error instanceof RestError ? error.statusCode : undefined);

const isValidDate = (value: unknown): value is Date => value instanceof Date && !Number.isNaN(value.getTime());

// Storage is not trusted to hold what the app wrote (a restored backup, a write that bypassed the app):
// a row of the wrong shape is treated as absent, so it can neither be followed nor break the Owner page.
const isWellFormed = (entity: LinkEntity) =>
  isShortCode(entity.partitionKey) &&
  Number.isSafeInteger(entity.clickTotal) &&
  entity.clickTotal >= 0 &&
  isValidDate(entity.createdAt) &&
  (entity.destination === undefined || typeof entity.destination === "string") &&
  (entity.deletedAt === undefined || isValidDate(entity.deletedAt));

const toStoredLink = (entity: LinkEntity): StoredLink | undefined =>
  isWellFormed(entity) ? storedLinkOf(entity) : undefined;

const storedLinkOf = (entity: LinkEntity): StoredLink => ({
  shortCode: entity.partitionKey,
  clickTotal: entity.clickTotal,
  createdAt: entity.createdAt,
  ...(entity.destination !== undefined ? { destination: entity.destination } : {}),
  ...(entity.deletedAt !== undefined ? { deletedAt: entity.deletedAt } : {}),
});

const toRow = (entity: LinkEntity): StoredLink | MalformedRow => {
  // Only a row under ROW_KEY takes up a Short code: that is the key create inserts.
  if (entity.rowKey !== ROW_KEY || !isShortCode(entity.partitionKey)) return { malformed: true };
  return toStoredLink(entity) ?? { malformed: true, shortCode: entity.partitionKey };
};

export interface TableLinkStoreOptions {
  /** How many times one Click tries its ETag-guarded update before it is dropped. */
  clickAttempts?: number;
}

export function createTableLinkStore(table: TableClient, { clickAttempts = 5 }: TableLinkStoreOptions = {}): LinkStore {
  const read = async (shortCode: string) => {
    try {
      return await table.getEntity<LinkEntity>(shortCode, ROW_KEY);
    } catch (error) {
      if (statusOf(error) === 404) return undefined;
      throw error;
    }
  };

  return {
    async insertIfAbsent(link) {
      const insertId = randomUUID();
      try {
        await table.createEntity<LinkEntity>({
          partitionKey: link.shortCode,
          rowKey: ROW_KEY,
          clickTotal: link.clickTotal,
          createdAt: link.createdAt,
          ...(link.destination !== undefined ? { destination: link.destination } : {}),
          ...(link.deletedAt !== undefined ? { deletedAt: link.deletedAt } : {}),
          insertId,
        });
        return true;
      } catch (error) {
        // Storage can keep an insert and lose its answer, and the client's own retry then gets a 409
        // for the row it just made. So neither means "not inserted" until the row says whose it is.
        // If that can't be read, a 409 is an error too: another Short code could make a second Short link.
        const kept = await read(link.shortCode).catch(() => {
          throw error;
        });
        if (kept?.insertId === insertId) return true;
        if (statusOf(error) === 409) return false;
        throw error;
      }
    },

    async get(shortCode) {
      const entity = await read(shortCode);
      return entity && toStoredLink(entity);
    },

    async list() {
      const working: StoredLink[] = [];
      for await (const entity of table.listEntities<LinkEntity>()) {
        const link = toStoredLink(entity);
        if (link && isWorking(link)) working.push(link);
      }
      return working.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    },

    async *rows() {
      for await (const entity of table.listEntities<LinkEntity>()) yield toRow(entity);
    },

    async isEmpty() {
      // Storage may answer an empty page and still have more, so ask for rows, not for the first page.
      for await (const _ of table.listEntities({ queryOptions: { select: ["PartitionKey"] } })) return false;
      return true;
    },

    async addClick(shortCode) {
      // Read-modify-write guarded by the ETag, so concurrent Clicks never overwrite each other. If storage
      // keeps an update but its answer is lost, the client's own retry gets a 412 too, and the Click is
      // counted twice. Telling the two apart would take another field written on every Click, which isn't
      // worth it for a Click total that is only a rough number (GLOSSARY.md).
      for (let attempt = 1; attempt <= clickAttempts; attempt++) {
        const entity = await read(shortCode);
        const link = entity && toStoredLink(entity);
        if (!entity || !link || !isWorking(link)) return false;
        try {
          await table.updateEntity(
            { partitionKey: shortCode, rowKey: ROW_KEY, clickTotal: entity.clickTotal + 1 },
            "Merge",
            { etag: entity.etag },
          );
          return true;
        } catch (error) {
          if (statusOf(error) !== 412) throw error;
        }
      }
      return false;
    },

    async markDeleted(shortCode, deletedAt) {
      const entity = await read(shortCode);
      const link = entity && toStoredLink(entity);
      if (!link || !isWorking(link)) return false;
      try {
        // Replace, not Merge: a merge would leave the Destination in place. The Click total
        // goes too (docs/agents/security.md, Retention). The write is
        // unconditional, so a run of Clicks can't hold a delete off; a Click under way holds the
        // old ETag, so it is refused and can't undo this.
        await table.updateEntity<LinkEntity>(
          { partitionKey: shortCode, rowKey: ROW_KEY, clickTotal: 0, createdAt: link.createdAt, deletedAt },
          "Replace",
          { etag: "*" },
        );
        return true;
      } catch (error) {
        if (statusOf(error) === 404) return false;
        throw error;
      }
    },

    async ping() {
      await table.listEntities({ queryOptions: { select: ["PartitionKey"] } }).byPage({ maxPageSize: 1 }).next();
    },
  };
}

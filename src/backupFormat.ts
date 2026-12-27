// What a backup blob holds: JSON Lines, a header and then one line for each row of the links table.
// A blob is stored data, so reading one trusts nothing in it: a backup is usable whole or not at all.
import { checkDestination } from "./destination.ts";
import type { MalformedRow, StoredLink } from "./linkStore.ts";
import { isShortCode } from "./shortCode.ts";

const FORMAT = "shortlink-backup";
const VERSION = 1;

const BACKUP_NAME = /^links-\d{4}-\d{2}-\d{2}\.jsonl$/;
export const isBackupName = (text: string) => BACKUP_NAME.test(text);
export const backupNameFor = (date: Date) => `links-${date.toISOString().slice(0, 10)}.jsonl`;

/** A failure whose message is safe to log: it never carries anything read from storage or typed in. */
export class BackupError extends Error {
  override name = "BackupError";
}

export interface Backup {
  exportedAt: Date;
  /** Short links, and the Short codes of rows too malformed to back up. */
  rows: (StoredLink | Required<MalformedRow>)[];
}

// Table Storage holds no date before 1601.
const EARLIEST = Date.UTC(1601, 0, 1);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isStorableDate = (date: Date) => date.getTime() >= EARLIEST && ISO_DATE.test(date.toISOString());

/**
 * The Short link as a backup keeps it, or undefined if a restore would refuse it. A deleted one
 * keeps only its Short code and its times: never a Destination (AC25) or a Click total.
 */
export function backedUp(link: StoredLink): StoredLink | undefined {
  const { shortCode, clickTotal, createdAt, deletedAt } = link;
  if (!isStorableDate(createdAt)) return undefined;
  if (deletedAt !== undefined) {
    return isStorableDate(deletedAt) ? { shortCode, clickTotal: 0, createdAt, deletedAt } : undefined;
  }
  if (link.destination === undefined) return { shortCode, clickTotal, createdAt };
  const check = checkDestination(link.destination, []);
  return "destination" in check ? { shortCode, destination: check.destination, clickTotal, createdAt } : undefined;
}

export function encodeBackup({ exportedAt, rows }: Backup): Buffer {
  const header = { format: FORMAT, version: VERSION, exportedAt, rows: rows.length };
  return Buffer.from([header, ...rows].map((line) => JSON.stringify(line) + "\n").join(""));
}

const unusable = (why: string) => new BackupError(`This is not a usable backup: ${why}. Nothing was restored.`);

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

const toDate = (value: unknown) => {
  if (typeof value !== "string" || !ISO_DATE.test(value)) return undefined;
  const date = new Date(value);
  // Parsing rolls 31 February over into March, so check it says the same day back.
  return !Number.isNaN(date.getTime()) && date.toISOString() === value ? date : undefined;
};

/** The line as an object with unknown fields. JSON's own errors quote the text, so they stop here. */
const toFields = (line: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? { ...value } : {};
  } catch {
    return {};
  }
};

function toRow(line: string): Backup["rows"][number] | undefined {
  const { shortCode, malformed, destination, clickTotal, ...dates } = toFields(line);
  if (typeof shortCode !== "string" || !isShortCode(shortCode)) return undefined;
  if (malformed === true) return { shortCode, malformed };
  const createdAt = toDate(dates.createdAt);
  const deletedAt = toDate(dates.deletedAt);
  if (!isCount(clickTotal) || !createdAt) return undefined;
  if (destination !== undefined && typeof destination !== "string") return undefined;
  if (dates.deletedAt !== undefined && (!deletedAt || destination !== undefined)) return undefined;
  return backedUp({
    shortCode,
    clickTotal,
    createdAt,
    ...(destination !== undefined ? { destination } : {}),
    ...(deletedAt ? { deletedAt } : {}),
  });
}

/** The backup in a blob; throws a BackupError if any of it is missing, damaged or not what an export writes. */
export function decodeBackup(blob: Buffer): Backup {
  const lines = blob.toString("utf8").split("\n");
  if (lines.pop() !== "") throw unusable("it is cut short");
  const header = toFields(lines.shift() ?? "");
  const exportedAt = toDate(header.exportedAt);
  if (header.format !== FORMAT || header.version !== VERSION || !exportedAt || !isStorableDate(exportedAt)) {
    throw unusable("it has no header this version knows");
  }
  if (header.rows !== lines.length) throw unusable("its number of rows does not match its header");

  const shortCodes = new Set<string>();
  const rows = lines.map((line, index) => {
    const row = toRow(line);
    if (!row) throw unusable(`line ${index + 2} is malformed`);
    if (shortCodes.has(row.shortCode)) throw unusable(`line ${index + 2} repeats a Short code`);
    shortCodes.add(row.shortCode);
    return row;
  });
  return { exportedAt, rows };
}

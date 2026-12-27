// The backup job: `export` copies every row of the links table to a dated blob, and
// `restore <backup> --deleted=<Short codes>` loads one into an empty links table, except for what was
// deleted since that backup.
import type { TableClient } from "@azure/data-tables";
import type { ContainerClient } from "@azure/storage-blob";
import { createAudit, type AuditAction } from "./audit.ts";
import { BackupError, backedUp, backupNameFor, decodeBackup, encodeBackup, isBackupName, type Backup } from "./backupFormat.ts";
import { createBlobBackupStore, type BackupStore } from "./blobBackupStore.ts";
import type { Clock } from "./clock.ts";
import type { LinkStore, StoredLink } from "./linkStore.ts";
import { errorFields, type Log } from "./log.ts";
import { isShortCode } from "./shortCode.ts";
import { createTableLinkStore } from "./tableLinkStore.ts";

export interface BackupJobDependencies {
  table: TableClient;
  container: ContainerClient;
  clock: Clock;
  log: Log;
}

interface Stores {
  linkStore: LinkStore;
  backupStore: BackupStore;
  clock: Clock;
  log: Log;
}

/** What an export or a restore did; its audit event holds the same. */
interface BackupSummary {
  backup: string;
  rows: number;
  malformedRows: number;
  /** How many Short codes the operator said were deleted since the backup, and how many of them it doesn't hold. */
  deletedSince?: number;
  notInBackup?: number;
}

/**
 * One malformed row must not leave every Short link without a backup, so the rest is backed up all the
 * same. The job then fails, so that someone looks at it.
 *
 * The table may change meanwhile. Rows are never removed and each is read whole, so every Short link
 * there at the start is in the backup, as it was at some moment during the export.
 */
async function exportBackup({ linkStore, backupStore, clock, log }: Stores): Promise<BackupSummary> {
  const exportedAt = clock();
  const backup = backupNameFor(exportedAt);
  const rows: Backup["rows"] = [];
  let malformedRows = 0;
  for await (const row of linkStore.rows()) {
    const link = "malformed" in row ? undefined : backedUp(row);
    if (link) {
      rows.push(link);
      continue;
    }
    malformedRows++;
    // Its Short code may have been shared, so it stays used up after a restore too.
    if (row.shortCode !== undefined) {
      rows.push({ shortCode: row.shortCode, malformed: true });
      log("malformed_row", { shortCode: row.shortCode });
    }
  }

  if (!(await backupStore.save(backup, encodeBackup({ exportedAt, rows })))) {
    throw new BackupError(`The backup ${backup} already exists. It was left as it is, and nothing was written.`);
  }
  const summary = { backup, rows: rows.length, malformedRows };
  log(malformedRows === 0 ? "backup_exported" : "backup_incomplete", { ...summary });
  return summary;
}

const DELETED = "--deleted=";

/** The Short codes deleted since the backup. "none" must be said, so that they can't be forgotten. */
function deletedCodesIn(argument: string): Set<string> {
  const text = argument.slice(DELETED.length);
  const shortCodes = text === "none" ? [] : text.split(",");
  if (!shortCodes.every(isShortCode)) {
    throw new BackupError(`${DELETED} takes Short codes separated by commas, or none. Nothing was restored.`);
  }
  return new Set(shortCodes);
}

const deletedLink = (shortCode: string, createdAt: Date, deletedAt: Date): StoredLink => ({ shortCode, clickTotal: 0, createdAt, deletedAt });

async function restoreBackup(name: string, deleted: string, { linkStore, backupStore, clock, log }: Stores): Promise<BackupSummary> {
  if (!isBackupName(name)) throw new BackupError("A backup is named links-YYYY-MM-DD.jsonl. Nothing was restored.");
  const deletedSince = deletedCodesIn(deleted);
  const blob = await backupStore.load(name);
  if (!blob) throw new BackupError("There is no such backup. Nothing was restored.");
  // The whole backup is checked before the first write, so a damaged one leaves the table empty.
  const { exportedAt, rows } = decodeBackup(blob);
  if (!(await linkStore.isEmpty())) throw new BackupError("The links table is not empty. Nothing was restored.");

  const now = clock();
  const links = rows.map((row) => {
    // A malformed row comes back as a deleted Short link: it stays unusable, and its Short code used up.
    if ("malformed" in row) return deletedLink(row.shortCode, exportedAt, exportedAt);
    // So does one deleted since. When it was deleted is in the audit events; here it is the time of the restore.
    const deletedLater = row.deletedAt === undefined && deletedSince.has(row.shortCode);
    return deletedLater ? deletedLink(row.shortCode, row.createdAt, now) : row;
  });
  // One made and deleted since the backup isn't in it, but its Short code is used up all the same.
  const inBackup = new Set(rows.map(({ shortCode }) => shortCode));
  const missing = [...deletedSince].filter((shortCode) => !inBackup.has(shortCode));
  links.push(...missing.map((shortCode) => deletedLink(shortCode, now, now)));

  let restoredRows = 0;
  try {
    for (const link of links) {
      if (!(await linkStore.insertIfAbsent(link))) {
        throw new BackupError("A Short code in the backup was taken while restoring. Stop the app from creating Short links during a restore.");
      }
      restoredRows++;
    }
  } catch (error) {
    log("restore_stopped", {
      restoredRows,
      rows: links.length,
      reason: "The links table may now hold part of the backup. Empty it before restoring again.",
    });
    throw error;
  }
  const summary = {
    backup: name,
    rows: restoredRows,
    malformedRows: rows.filter((row) => "malformed" in row).length,
    deletedSince: deletedSince.size,
    notInBackup: missing.length,
  };
  log("backup_restored", { ...summary });
  return summary;
}

const ACTIONS: Record<string, AuditAction> = { export: "backup_exported", restore: "backup_restored" };

/** Runs the job with its command-line arguments; resolves to the process's exit code, 0 only if all went well. */
export async function runBackupJob(args: readonly string[], { table, container, clock, log }: BackupJobDependencies): Promise<number> {
  const stores = { linkStore: createTableLinkStore(table), backupStore: createBlobBackupStore(container), clock, log };
  const [mode = "", name = "", deleted = ""] = args;
  const action = Object.hasOwn(ACTIONS, mode) ? ACTIONS[mode] : undefined;
  const audit = createAudit(log, clock);
  try {
    if (mode === "export" && args.length === 1) {
      const summary = await exportBackup(stores);
      const complete = summary.malformedRows === 0;
      audit({ action: "backup_exported", outcome: complete ? "succeeded" : "failed", ...summary });
      return complete ? 0 : 1;
    }
    if (mode === "restore" && args.length === 3 && deleted.startsWith(DELETED)) {
      audit({ action: "backup_restored", outcome: "succeeded", ...(await restoreBackup(name, deleted, stores)) });
      return 0;
    }
    throw new BackupError(`Usage: export | restore links-YYYY-MM-DD.jsonl ${DELETED}none|<Short code>,<Short code>`);
  } catch (error) {
    const backup = mode === "export" ? backupNameFor(clock()) : name;
    if (action) audit({ action, outcome: "failed", ...(isBackupName(backup) ? { backup } : {}) });
    // Only a BackupError's message is known to be safe: a storage error's can quote what was sent.
    log("backup_job_failed", { ...errorFields(error), ...(error instanceof BackupError ? { reason: error.message } : {}) });
    return 1;
  }
}

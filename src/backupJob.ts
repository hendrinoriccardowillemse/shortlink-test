// The backup job: `export` copies every row of the links table to a dated blob, and
// `restore <backup>` loads one into an empty links table.
import type { TableClient } from "@azure/data-tables";
import type { ContainerClient } from "@azure/storage-blob";
import { BackupError, backedUp, decodeBackup, encodeBackup, type Backup } from "./backupFormat.ts";
import { createBlobBackupStore, type BackupStore } from "./blobBackupStore.ts";
import type { Clock } from "./clock.ts";
import type { LinkStore } from "./linkStore.ts";
import { errorFields, type Log } from "./log.ts";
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

const BACKUP_NAME = /^links-\d{4}-\d{2}-\d{2}\.jsonl$/;
const backupNameFor = (date: Date) => `links-${date.toISOString().slice(0, 10)}.jsonl`;

/**
 * False if any row was malformed. The rest is backed up all the same, since one bad row must not
 * leave every Short link without a backup, but the job then fails so that someone looks at it.
 *
 * The table may change meanwhile. Rows are never removed and each is read whole, so every Short link
 * there at the start is in the backup, as it was at some moment during the export.
 */
async function exportBackup({ linkStore, backupStore, clock, log }: Stores): Promise<boolean> {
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
  log(malformedRows === 0 ? "backup_exported" : "backup_incomplete", { backup, rows: rows.length, malformedRows });
  return malformedRows === 0;
}

async function restoreBackup(name: string, { linkStore, backupStore, log }: Stores): Promise<void> {
  if (!BACKUP_NAME.test(name)) throw new BackupError("A backup is named links-YYYY-MM-DD.jsonl. Nothing was restored.");
  const blob = await backupStore.load(name);
  if (!blob) throw new BackupError("There is no such backup. Nothing was restored.");
  // The whole backup is checked before the first write, so a damaged one leaves the table empty.
  const { exportedAt, rows } = decodeBackup(blob);
  if (!(await linkStore.isEmpty())) throw new BackupError("The links table is not empty. Nothing was restored.");

  let restoredRows = 0;
  let malformedRows = 0;
  try {
    for (const row of rows) {
      const malformed = "malformed" in row;
      // A malformed row comes back as a deleted Short link: it stays unusable, and its Short code used up.
      const link = malformed ? { shortCode: row.shortCode, clickTotal: 0, createdAt: exportedAt, deletedAt: exportedAt } : row;
      if (!(await linkStore.insertIfAbsent(link))) {
        throw new BackupError("A Short code in the backup was taken while restoring. Stop the app from creating Short links during a restore.");
      }
      restoredRows++;
      if (malformed) malformedRows++;
    }
  } catch (error) {
    log("restore_stopped", {
      restoredRows,
      rows: rows.length,
      reason: "The links table may now hold part of the backup. Empty it before restoring again.",
    });
    throw error;
  }
  log("backup_restored", { backup: name, rows: restoredRows, malformedRows });
}

/** Runs the job with its command-line arguments; resolves to the process's exit code, 0 only if all went well. */
export async function runBackupJob(args: readonly string[], { table, container, clock, log }: BackupJobDependencies): Promise<number> {
  const stores = { linkStore: createTableLinkStore(table), backupStore: createBlobBackupStore(container), clock, log };
  const [mode, name] = args;
  try {
    if (mode === "export" && args.length === 1) return (await exportBackup(stores)) ? 0 : 1;
    if (mode === "restore" && name !== undefined && args.length === 2) {
      await restoreBackup(name, stores);
      return 0;
    }
    throw new BackupError("Usage: export | restore links-YYYY-MM-DD.jsonl");
  } catch (error) {
    // Only a BackupError's message is known to be safe: a storage error's can quote what was sent.
    log("backup_job_failed", { ...errorFields(error), ...(error instanceof BackupError ? { reason: error.message } : {}) });
    return 1;
  }
}

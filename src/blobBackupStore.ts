// Backups in Blob Storage: one blob for each, written once and never overwritten.
import type { ContainerClient } from "@azure/storage-blob";
import { BackupError } from "./backupFormat.ts";
import { statusCodeOf } from "./log.ts";

/** Held in memory whole, so capped: hundreds of thousands of Short links, inside a small container. */
const MAX_BYTES = 64 * 1024 * 1024;

export interface BackupStore {
  /** Saves the backup; false if there is already another one under that name, which is left as it was. */
  save(name: string, backup: Buffer): Promise<boolean>;
  /** The backup, or undefined if there is none under that name. */
  load(name: string): Promise<Buffer | undefined>;
}

export function createBlobBackupStore(container: ContainerClient): BackupStore {
  const load = async (name: string) => {
    let response;
    try {
      response = await container.getBlobClient(name).download();
    } catch (error) {
      if (statusCodeOf(error) === 404) return undefined;
      throw error;
    }
    const { contentLength, readableStreamBody } = response;
    if (!readableStreamBody || contentLength === undefined || contentLength > MAX_BYTES) {
      (readableStreamBody as { destroy?: () => void } | undefined)?.destroy?.();
      throw new BackupError(`The backup is larger than ${MAX_BYTES} bytes, the most a restore loads.`);
    }
    const chunks: Buffer[] = [];
    for await (const chunk of readableStreamBody) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  };

  return {
    load,
    async save(name, backup) {
      if (backup.length > MAX_BYTES) {
        throw new BackupError(`The backup would be larger than ${MAX_BYTES} bytes, so it could not be restored. Nothing was written.`);
      }
      try {
        await container.getBlockBlobClient(name).upload(backup, backup.length, {
          conditions: { ifNoneMatch: "*" },
          blobHTTPHeaders: { blobContentType: "application/x-ndjson" },
        });
        return true;
      } catch (error) {
        // Storage can keep a blob and lose its answer, and the client's own retry is then refused
        // because of the blob it just made. So look at what is there before calling it a failure.
        const kept = await load(name).catch(() => {
          throw error;
        });
        if (kept?.equals(backup)) return true;
        const status = statusCodeOf(error);
        if (status === 409 || status === 412) return false;
        throw error;
      }
    },
  };
}

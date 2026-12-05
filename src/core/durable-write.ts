import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

/**
 * Replacing an existing file is refused while another process still holds it:
 * Windows reports EPERM/EACCES/EBUSY when antivirus, cloud sync or the indexer
 * has the destination or the fresh temp file open. Those holds last well under
 * a second, so retry instead of failing a write that will succeed next try.
 */
const renameRetryDelays = [10, 20, 50, 100, 200, 400];
const retryCell = new Int32Array(new SharedArrayBuffer(4));

/** Same-directory replacement; never truncate the sole good copy. */
export function durableWrite(file: string, text: string, mode?: number) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", mode);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temp, file);
      return;
    } catch (error) {
      const locked = ["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "");
      if (!locked || attempt === renameRetryDelays.length) {
        // A temp nobody renames is litter; the caller's original error wins.
        try {
          rmSync(temp, { force: true });
        } catch {
          /* report the rename failure */
        }
        throw error;
      }
      Atomics.wait(retryCell, 0, 0, renameRetryDelays[attempt]!);
    }
  }
}

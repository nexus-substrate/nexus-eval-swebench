/**
 * Reading a file that something untrusted may have put there.
 *
 * @module plain-file
 */

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';

/** What opening something that is not a plain file fails with: a link, a socket. */
const NOT_PLAIN = new Set(['ELOOP', 'ENXIO']);
const CHUNK = 1024 * 1024;

/**
 * The bytes of a plain file, at most `maxBytes` of them.
 *
 * The name itself must be a plain file: a link, a pipe or a directory under
 * that name is refused, never followed and never waited on. Links in the
 * directories above it are followed. The limit is enforced on the bytes read,
 * since a file can grow, or report no size, after it is opened.
 *
 * The errors made here name the file by its last part only. An error from the
 * system, such as for a file that is not there, is passed on as it is and
 * carries the path it was given.
 */
export async function readPlainFile(path: string, maxBytes: number): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error('the size limit must be a whole number of bytes');
  }
  const name = basename(path);
  const notPlain = (cause?: unknown): Error => new Error(`${name} is not a plain file`, { cause });
  const over = (): Error => new Error(`${name} is over the size limit`);
  let handle;
  try {
    // Without O_NONBLOCK, opening a pipe would wait for its other end for ever.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (NOT_PLAIN.has((error as NodeJS.ErrnoException).code ?? '')) throw notPlain(error);
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw notPlain();
    if (stat.size > maxBytes) throw over();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      // One byte past the limit is asked for, so a file over it is seen and not cut.
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK, maxBytes + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw over();
      // A short read is copied, so a file read in small pieces does not hold a whole buffer for each.
      chunks.push(bytesRead === chunk.length ? chunk : Buffer.from(chunk.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

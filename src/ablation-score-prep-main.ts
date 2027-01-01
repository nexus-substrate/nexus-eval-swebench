#!/usr/bin/env node
/** Entry script of the scoring preparation. The logic is tested in `ablation-score-prep.test.ts`. */

import { constants, realpathSync } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

import { runScorePrepCli } from './ablation-score-prep.js';

// A reader that goes away, as in a pipe to `head`, must not end the command with an error.
process.stdout.on('error', () => undefined);

/**
 * The name itself must be a plain file: a link, a pipe with no reader or a directory under
 * that name is refused, never followed and never waited on. The size is enforced on the bytes
 * read, since a file can grow, or report no size, after it is opened.
 */
async function readPlain(path: string, maxBytes: number): Promise<Uint8Array> {
  const over = (): Error => new Error(`${basename(path)} is over the size limit`);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${basename(path)} is not a plain file`);
    if (stat.size > maxBytes) throw over();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(1024 * 1024, maxBytes + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw over();
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

try {
  process.exitCode = await runScorePrepCli(process.argv.slice(2), {
    readPlain,
    makeNewDir: async (path) => {
      await mkdir(path, { mode: 0o700 });
    },
    writeNew: (path, text) => writeFile(path, text, { flag: 'wx', mode: 0o600 }),
    // The system's own resolution: it follows a link before it steps up through `..`,
    // where the other form tidies the text of the path first and would miss that.
    realPath: (path) => realpathSync.native(path),
    write: (text) => process.stdout.write(text),
  });
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}

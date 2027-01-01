#!/usr/bin/env node
/** Entry script of the scoring preparation. The logic is tested in `ablation-score-prep.test.ts`. */

import { constants } from 'node:fs';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

import { realPathOf } from './ablation-cli.js';
import { runScorePrepCli } from './ablation-score-prep.js';

// A reader that goes away, as in a pipe to `head`, must not end the command with an error.
process.stdout.on('error', () => undefined);

/** A link, a pipe with no reader or a directory is refused: never followed, never waited on. */
async function readPlain(path: string, maxBytes: number): Promise<Uint8Array> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${basename(path)} is not a plain file`);
    if (stat.size > maxBytes) throw new Error(`${basename(path)} is over the size limit`);
    return await handle.readFile();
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
    realPath: realPathOf,
    write: (text) => process.stdout.write(text),
  });
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}

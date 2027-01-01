#!/usr/bin/env node
/** Entry script of the usable list. The logic is tested in `ablation-score-usable.test.ts`. */

import { realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';

import { runScoreUsableCli } from './ablation-score-usable.js';
import { readPlainFile } from './plain-file.js';

// A reader that goes away, as in a pipe to `head`, must not end the command with an error.
process.stdout.on('error', () => undefined);

/** Nothing at the path, or a part of the path that is not a directory: the file is not there. */
const isMissing = (error: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

try {
  process.exitCode = await runScoreUsableCli(process.argv.slice(2), {
    readPlainIfThere: async (path, maxBytes) => {
      try {
        return await readPlainFile(path, maxBytes);
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
      }
    },
    // The system's own resolution: it follows a link before it steps up through `..`.
    realPathIfThere: (path) => {
      try {
        return realpathSync.native(path);
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
      }
    },
    makeNewDir: async (path) => {
      await mkdir(path, { mode: 0o700 });
    },
    writeNew: (path, text) => writeFile(path, text, { flag: 'wx', mode: 0o600 }),
    write: (text) => process.stdout.write(text),
  });
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}

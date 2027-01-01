#!/usr/bin/env node
/** Entry script of the scoring rows command. The logic is tested in `ablation-score-rows.test.ts`. */

import { mkdir, writeFile } from 'node:fs/promises';

import { runScoreRowsCli } from './ablation-score-rows.js';
import { readPlainFile } from './plain-file.js';

// A reader that goes away, as in a pipe to `head`, must not end the command with an error.
process.stdout.on('error', () => undefined);

try {
  process.exitCode = await runScoreRowsCli(process.argv.slice(2), {
    readPlain: readPlainFile,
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

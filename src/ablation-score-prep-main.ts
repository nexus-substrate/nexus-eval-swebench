#!/usr/bin/env node
/** Entry script of the scoring preparation. The logic is tested in `ablation-score-prep.test.ts`. */

import { realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';

import { runScorePrepCli } from './ablation-score-prep.js';
import { readPlainFile } from './plain-file.js';

// A reader that goes away, as in a pipe to `head`, must not end the command with an error.
process.stdout.on('error', () => undefined);

try {
  process.exitCode = await runScorePrepCli(process.argv.slice(2), {
    readPlain: readPlainFile,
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

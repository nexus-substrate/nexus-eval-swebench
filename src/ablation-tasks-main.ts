#!/usr/bin/env node
/** Entry script of the task picker. It wires the file system; the logic is tested in `ablation-tasks.test.ts`. */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { runTasksCli } from './ablation-tasks-cli.js';

// A reader that goes away, as in a pipe to `head`, must not end with an error.
process.stdout.on('error', () => undefined);

try {
  process.exitCode = runTasksCli(process.argv.slice(2), {
    readFile: (path) => readFileSync(path, 'utf8'),
    writeNew: (path, text) => {
      writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
    },
    makeDir: (path) => {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      // An existing directory keeps its own mode; the files hold nothing secret, but are for the owner.
      chmodSync(path, 0o700);
    },
    write: (text) => process.stdout.write(text),
  });
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}

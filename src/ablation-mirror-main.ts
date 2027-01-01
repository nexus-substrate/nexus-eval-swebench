#!/usr/bin/env node
/** Entry script of the mirror builder. It uses the network; the logic is tested in `ablation-mirror.test.ts`. */

import { readFileSync } from 'node:fs';

import { buildMirrorEntry, runMirrorCli } from './ablation-mirror.js';

// A reader that goes away, as in a pipe to `head`, must not end the build with an error.
process.stdout.on('error', () => undefined);

const stop = new AbortController();
const onSignal = (): void => {
  stop.abort();
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

try {
  process.exitCode = await runMirrorCli(process.argv.slice(2), {
    readFile: (path) => readFileSync(path, 'utf8'),
    build: buildMirrorEntry,
    write: (text) => process.stdout.write(text),
    signal: stop.signal,
  });
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
} finally {
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
}

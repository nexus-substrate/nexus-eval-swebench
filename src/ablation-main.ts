#!/usr/bin/env node
/**
 * Entry script of the ablation command line. It wires the real process
 * runner, so with `--confirm-model-calls` it calls models. It has no unit
 * test; the logic it calls is tested in `ablation-cli.test.ts`.
 */

import { fileURLToPath } from 'node:url';

import { runBatch } from './ablation-batch.js';
import { createClone } from './ablation-checkout.js';
import { inContainer, readText, runAblationCli } from './ablation-cli.js';
import { createProcessRunner } from './ablation-process.js';

const stop = new AbortController();
process.once('SIGINT', () => {
  stop.abort();
});
process.once('SIGTERM', () => {
  stop.abort();
});

try {
  const code = await runAblationCli(process.argv.slice(2), {
    readFile: readText,
    inContainer,
    createRunner: (config) =>
      createProcessRunner({
        ...config,
        clone: createClone({ workRoot: config.workRoot }),
        childEntry: fileURLToPath(new URL('./ablation-child-main.js', import.meta.url)),
      }),
    runBatch,
    write: (text) => process.stdout.write(text),
    signal: stop.signal,
  });
  process.exit(code);
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
}

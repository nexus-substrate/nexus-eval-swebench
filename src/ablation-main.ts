#!/usr/bin/env node
/**
 * Entry script of the ablation command line. It wires the real process
 * runner, so with `--confirm-model-calls` it calls models. It has no unit
 * test; the logic it calls is tested in `ablation-cli.test.ts`.
 */

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { runBatch } from './ablation-batch.js';
import { assertOutsideRepository, createClone } from './ablation-checkout.js';
import { inContainer, inVm, readText, realPathOf, runAblationCli } from './ablation-cli.js';
import { mirrorPath } from './ablation-mirror.js';
import { assertHome, createProcessRunner } from './ablation-process.js';

// The first signal cancels the batch, which then finishes its files and removes
// its lock. The process runner stops its children on the same signal. A third
// signal ends the process at once, and then the lock file in the output
// directory stays behind.
// A reader that goes away, as in a pipe to `head`, must not end the run with an error.
process.stdout.on('error', () => undefined);

const stop = new AbortController();
let signals = 0;
function onSignal(): void {
  signals += 1;
  stop.abort();
  if (signals > 2) process.exit(130);
}
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

try {
  const code = await runAblationCli(process.argv.slice(2), {
    readFile: readText,
    inContainer: () => inContainer(),
    inVm: () => inVm(),
    sshAgent: () => (process.env['SSH_AUTH_SOCK'] ?? '') !== '',
    realPath: realPathOf,
    assertHome,
    exists: existsSync,
    assertWorkRoot: (workRoot) => assertOutsideRepository(workRoot),
    createRunner: (config, mirror) =>
      createProcessRunner({
        ...config,
        clone: createClone({
          workRoot: config.workRoot,
          ...(mirror !== undefined && {
            cloneSource: (repo: string, baseCommit: string) => mirrorPath(mirror, repo, baseCommit),
            allowLocalSource: true,
          }),
        }),
        childEntry: fileURLToPath(new URL('./ablation-child-main.js', import.meta.url)),
      }),
    runBatch,
    write: (text) => process.stdout.write(text),
    signal: stop.signal,
  });
  process.exitCode = code;
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
} finally {
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
}

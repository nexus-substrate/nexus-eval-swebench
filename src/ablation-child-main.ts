#!/usr/bin/env node
/**
 * Entry script of the child process: reads one job from standard input, runs
 * it in the current directory with the real pipeline, and writes the outcome
 * to the pipe the parent opened for it. Only the parent in
 * `ablation-process.ts` starts it.
 *
 * This file wires the real pipeline, so running it calls models. It has no
 * unit test; the logic it calls is tested in `ablation-child.test.ts`.
 */

import { writeSync } from 'node:fs';

import { createAgentStages, runDevPipeline } from 'nexus-agents';

import { OUTCOME_FD, parseJob, runJob } from './ablation-child.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const raw: unknown = JSON.parse(await readStdin());
// The token proves to the parent that this process, not one it started, wrote the outcome.
const token = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)['token'] : undefined;
if (typeof token !== 'string') throw new Error('the job carries no token');

const outcome = await runJob(parseJob(raw), {
  buildStages: createAgentStages,
  run: runDevPipeline,
  directory: process.cwd(),
});
writeSync(OUTCOME_FD, JSON.stringify({ token, outcome: JSON.stringify(outcome) }));
// Leftover handles from the pipeline must not hold the process open until the time limit.
process.exit(0);

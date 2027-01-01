#!/usr/bin/env node
/**
 * Entry script of the child process: reads one job from standard input, runs
 * it in the current directory with the real pipeline, and writes the outcome
 * as one JSON object to the file the parent named. Only the parent in
 * `ablation-process.ts` starts it.
 *
 * This file wires the real pipeline, so running it calls models. It has no
 * unit test; the logic it calls is tested in `ablation-child.test.ts`.
 */

import { writeFileSync } from 'node:fs';

import { createAgentStages, runDevPipeline } from 'nexus-agents';

import { parseJob, runJob } from './ablation-child.js';
import { OUTCOME_FILE_ENV } from './ablation-process.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const outcomeFile = process.env[OUTCOME_FILE_ENV];
if (outcomeFile === undefined || outcomeFile === '') throw new Error(`${OUTCOME_FILE_ENV} is not set`);

const job = parseJob(JSON.parse(await readStdin()));
const outcome = await runJob(job, {
  buildStages: createAgentStages,
  run: runDevPipeline,
  directory: process.cwd(),
});
// `wx`: the file must not exist yet, so a planted link cannot redirect the write.
writeFileSync(outcomeFile, JSON.stringify(outcome), { flag: 'wx' });
// Leftover handles from the pipeline must not hold the process open until the time limit.
process.exit(0);

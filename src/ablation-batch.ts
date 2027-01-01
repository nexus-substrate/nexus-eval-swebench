/**
 * Runs a set of instances through a set of arms, one run at a time, and keeps
 * the results on disk as they arrive.
 *
 * Size is limited. A batch larger than the pilot (three instances on two arms)
 * needs the name of whoever approved it, and that name is written into the
 * manifest. The limit is a guard against an accident, not a permission system.
 *
 * Files in the output directory:
 * - `manifest.json`: what was asked for, and the approval if one was needed.
 * - `records.jsonl`: one record per finished run, appended as each finishes.
 * - `predictions-<arm>.jsonl`: the predictions of one arm, in the shape the
 *   SWE-bench evaluation reads. Appended as each run finishes.
 *
 * A batch that is started again in the same directory skips the runs already
 * recorded there. A harness fault stops the batch: what finished stays on disk.
 *
 * Nothing here calls a model. The function that runs one instance is passed in.
 */

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { type AblationOutcome, toPredictionsJsonl, toRecordsJsonl } from './ablation-record.js';
import { ARM_IDS, type ArmId } from './arms.js';
import type { SweBenchInstance } from './types.js';

/** The largest batch that needs no named approval. */
export const PILOT_LIMIT = { instances: 3, arms: 2 } as const;

export type RunOne = (input: {
  instance: SweBenchInstance;
  arm: ArmId;
  signal?: AbortSignal;
}) => Promise<AblationOutcome>;

export interface BatchInput {
  readonly instances: readonly SweBenchInstance[];
  readonly arms: readonly ArmId[];
  /** `createProcessRunner(...)` in a real run. */
  readonly runOne: RunOne;
  readonly outDir: string;
  /** Who approved a batch larger than the pilot. Required for one, recorded in the manifest. */
  readonly approvedBy?: string;
  readonly signal?: AbortSignal;
}

export interface BatchSummary {
  /** Runs done in this call. */
  readonly ran: number;
  /** Runs skipped because the output directory already had their record. */
  readonly skipped: number;
  /** True when the batch stopped early because it was cancelled. */
  readonly cancelled: boolean;
}

interface Manifest {
  readonly instances: readonly string[];
  readonly arms: readonly ArmId[];
  readonly approvedBy: string | null;
}

function assertBatch(input: BatchInput): void {
  const { instances, arms, approvedBy } = input;
  if (instances.length === 0 || arms.length === 0) throw new Error('a batch needs instances and arms');
  if (new Set(arms).size !== arms.length || arms.some((arm) => !ARM_IDS.includes(arm))) {
    throw new Error('arms must be known and named once each');
  }
  if (new Set(instances.map((i) => i.instanceId)).size !== instances.length) {
    throw new Error('an instance is listed twice');
  }
  const overPilot = instances.length > PILOT_LIMIT.instances || arms.length > PILOT_LIMIT.arms;
  if (overPilot && (approvedBy === undefined || approvedBy.trim() === '')) {
    throw new Error(
      `a batch larger than ${String(PILOT_LIMIT.instances)} instances on ${String(PILOT_LIMIT.arms)} arms needs approvedBy`,
    );
  }
}

const key = (instanceId: string, arm: string): string => `${arm}\u0000${instanceId}`;

/** The runs already recorded in a directory. A line that does not parse is a fault, not a skip. */
async function recorded(recordsFile: string): Promise<Set<string>> {
  let text: string;
  try {
    text = await readFile(recordsFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    throw error;
  }
  const done = new Set<string>();
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const record = JSON.parse(line) as { instanceId?: unknown; arm?: unknown };
    if (typeof record.instanceId !== 'string' || typeof record.arm !== 'string') {
      throw new Error('the records file holds a line that is not a record');
    }
    done.add(key(record.instanceId, record.arm));
  }
  return done;
}

/** A directory holds one batch. Starting a different one in it would mix their results. */
async function writeOrCheckManifest(file: string, manifest: Manifest): Promise<void> {
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  try {
    await writeFile(file, text, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if ((await readFile(file, 'utf8')) !== text) {
      throw new Error('the output directory holds a different batch', { cause: error });
    }
  }
}

export async function runBatch(input: BatchInput): Promise<BatchSummary> {
  assertBatch(input);
  const { instances, arms, runOne, outDir, signal } = input;
  await mkdir(outDir, { recursive: true });
  await writeOrCheckManifest(join(outDir, 'manifest.json'), {
    instances: instances.map((i) => i.instanceId),
    arms,
    approvedBy: input.approvedBy?.trim() ?? null,
  });
  const recordsFile = join(outDir, 'records.jsonl');
  const done = await recorded(recordsFile);

  let ran = 0;
  let skipped = 0;
  // Arm by arm, so that a batch cut short still has whole arms to compare where it can.
  for (const arm of arms) {
    for (const instance of instances) {
      if (done.has(key(instance.instanceId, arm))) {
        skipped += 1;
        continue;
      }
      if (signal?.aborted === true) return { ran, skipped, cancelled: true };
      const outcome = await runOne({ instance, arm, ...(signal !== undefined ? { signal } : {}) });
      if (outcome.record.instanceId !== instance.instanceId || outcome.record.arm !== arm) {
        throw new Error('a run returned an outcome for another instance or arm');
      }
      // The prediction first: a record without its prediction would hide a missing score.
      await appendFile(join(outDir, `predictions-${arm}.jsonl`), toPredictionsJsonl([outcome]));
      await appendFile(recordsFile, toRecordsJsonl([outcome]));
      ran += 1;
    }
  }
  return { ran, skipped, cancelled: false };
}

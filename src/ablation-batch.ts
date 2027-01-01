/**
 * Runs a set of instances through a set of arms, one run at a time, and keeps
 * the results on disk as they arrive.
 *
 * Size is limited per call. A batch larger than the pilot (three instances on
 * two arms) needs the name of whoever approved it, and that name is written
 * into the manifest. The limit guards against an accident. It is not a
 * permission system: several small batches in separate directories pass it.
 *
 * Files in the output directory:
 * - `manifest.json`: what was asked for, and the approval if one was needed.
 * - `outcomes.jsonl`: one line per finished run, holding its prediction and its
 *   record. This is the only file appended to, and the only one read back.
 * - `records.jsonl` and `predictions-<arm>.jsonl`: written whole from the
 *   outcomes when the batch ends or stops. `predictions-<arm>.jsonl` is the
 *   file the SWE-bench evaluation reads.
 *
 * A batch that is started again in the same directory skips the runs already
 * in `outcomes.jsonl`. A harness fault stops the batch: what finished stays on
 * disk. One batch at a time may use a directory.
 *
 * The output directory belongs to the operator. It must not be inside the
 * directory where instances are checked out; the caller sees to that.
 *
 * Nothing here calls a model. The function that runs one instance is passed in.
 */

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import {
  type AblationOutcome,
  assertInstanceId,
  toPredictionsJsonl,
  toRecordsJsonl,
} from './ablation-record.js';
import { type AnyArmId, isAnyArmId } from './arms.js';
import type { SweBenchInstance } from './types.js';

/** The largest batch that needs no named approval. */
export const PILOT_LIMIT = { instances: 3, arms: 2 } as const;

const FILE_MODE = 0o600;

export type RunOne = (input: {
  instance: SweBenchInstance;
  arm: AnyArmId;
  signal?: AbortSignal;
}) => Promise<AblationOutcome>;

export interface BatchInput {
  readonly instances: readonly SweBenchInstance[];
  readonly arms: readonly AnyArmId[];
  /** `createProcessRunner(...)` in a real run. */
  readonly runOne: RunOne;
  readonly outDir: string;
  /** Who approved a batch larger than the pilot. Required for one, recorded in the manifest. */
  readonly approvedBy?: string;
  /**
   * The fingerprint an earlier call returned for this directory. When given,
   * the batch refuses to go on unless the outcomes file still has it.
   */
  readonly expectOutcomesSha256?: string;
  readonly signal?: AbortSignal;
}

export interface BatchSummary {
  /** Runs done in this call. */
  readonly ran: number;
  /** Runs skipped because the output directory already had their outcome. */
  readonly skipped: number;
  /** True when the batch stopped early because it was cancelled. */
  readonly cancelled: boolean;
  /**
   * SHA-256 of the outcomes this call read and wrote, kept in its own memory.
   * It vouches only for what happens to the file after the call, and only for
   * an operator who gets it out of the runs' reach: copy the file out and hash
   * it there. A line printed where the runs can write is not that.
   */
  readonly outcomesSha256: string;
  /**
   * True when the file at the end of the call was not what the call had read
   * and written: something else changed it while runs were going. A process
   * that can read and write this one's memory could hide that.
   */
  readonly outcomesTampered: boolean;
}

interface Manifest {
  readonly instances: readonly string[];
  readonly arms: readonly AnyArmId[];
  readonly approvedBy: string | null;
}

/** Checks the request and returns the approval as it will be recorded. */
/** Checks a batch before anything runs. Returns who approved it, or null. */
export function assertBatch(input: Omit<BatchInput, 'runOne' | 'outDir'>): string | null {
  const { instances, arms } = input;
  if (instances.length === 0 || arms.length === 0) throw new Error('a batch needs instances and arms');
  if (new Set(arms).size !== arms.length || arms.some((arm) => !isAnyArmId(arm))) {
    throw new Error('arms must be known and named once each');
  }
  for (const instance of instances) assertInstanceId(instance.instanceId);
  if (new Set(instances.map((i) => i.instanceId)).size !== instances.length) {
    throw new Error('an instance is listed twice');
  }
  const approvedBy = input.approvedBy?.trim() ?? '';
  // eslint-disable-next-line no-control-regex
  if (approvedBy.length > 200 || /[\u0000-\u001f\u007f]/.test(approvedBy)) {
    throw new Error('approvedBy must be one short line');
  }
  const overPilot = instances.length > PILOT_LIMIT.instances || arms.length > PILOT_LIMIT.arms;
  if (overPilot && approvedBy === '') {
    throw new Error(
      `a batch larger than ${String(PILOT_LIMIT.instances)} instances on ${String(PILOT_LIMIT.arms)} arms needs approvedBy`,
    );
  }
  return approvedBy === '' ? null : approvedBy;
}

/** What opening something that is not a plain file fails with: a link, a pipe with no reader, a directory. */
const NOT_PLAIN = new Set(['ELOOP', 'ENXIO', 'EISDIR']);

/**
 * Opens a file of the output directory, which must be a plain file: a link or
 * anything else found under one of the batch's names is refused, never
 * followed, and never waited on.
 */
async function openPlain(file: string, flags: number): Promise<FileHandle> {
  const notPlain = (cause?: unknown): Error =>
    new Error(`${basename(file)} in the output directory is not a plain file`, { cause });
  let handle: FileHandle;
  try {
    // Without O_NONBLOCK, opening a pipe would wait for its other end for ever.
    handle = await open(file, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, FILE_MODE);
  } catch (error) {
    if (NOT_PLAIN.has((error as NodeJS.ErrnoException).code ?? '')) throw notPlain(error);
    throw error;
  }
  if (!(await handle.stat()).isFile()) {
    await handle.close();
    throw notPlain();
  }
  return handle;
}

const key = (instanceId: string, arm: string): string => `${arm}\u0000${instanceId}`;

function isOutcome(value: unknown): value is AblationOutcome {
  if (typeof value !== 'object' || value === null) return false;
  const { prediction, record } = value as { prediction?: unknown; record?: unknown };
  if (typeof prediction !== 'object' || prediction === null) return false;
  if (typeof record !== 'object' || record === null) return false;
  const { instanceId, arm } = record as { instanceId?: unknown; arm?: unknown };
  const { instance_id: predicted, model_patch: patch } = prediction as Record<string, unknown>;
  return (
    typeof instanceId === 'string' &&
    typeof arm === 'string' &&
    predicted === instanceId &&
    typeof patch === 'string'
  );
}

/**
 * Reads the outcomes a directory already holds. A last line cut short by a
 * crash is removed and its run counts as not done. Any other line that is not
 * an outcome of this batch, or that repeats a run, is a fault.
 */
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The text of a file of the output directory, or nothing when it is not there. */
async function readPlain(file: string): Promise<string> {
  let handle: FileHandle;
  try {
    handle = await openPlain(file, constants.O_RDONLY);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return '';
  }
  try {
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

interface ReadOutcomes {
  readonly outcomes: AblationOutcome[];
  /** The bytes kept: the file as read, less a last line cut short. */
  readonly kept: string;
}

async function readOutcomes(
  file: string,
  wanted: ReadonlySet<string>,
  expected: string | undefined,
): Promise<ReadOutcomes> {
  let text = '';
  try {
    const handle = await openPlain(file, constants.O_RDONLY);
    try {
      text = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // Checked on the bytes as found, before anything is cut from them.
  if (expected !== undefined) {
    const actual = sha256(text);
    if (actual !== expected) {
      throw new Error(
        `outcomes.jsonl has fingerprint ${actual}, not the expected one. If the last call was killed or ` +
          'failed it printed none or a different one: check the added lines, then resume with this value ' +
          'or without an expected one',
      );
    }
  }
  if (text !== '' && !text.endsWith('\n')) {
    const whole = text.slice(0, text.lastIndexOf('\n') + 1);
    const writable = await openPlain(file, constants.O_WRONLY);
    try {
      await writable.truncate(Buffer.byteLength(whole, 'utf8'));
    } finally {
      await writable.close();
    }
    text = whole;
  }
  const outcomes: AblationOutcome[] = [];
  const seen = new Set<string>();
  const rows = text.split('\n').slice(0, -1);
  rows.forEach((row, index) => {
    const where = `outcomes.jsonl line ${String(index + 1)}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row);
    } catch (error) {
      throw new Error(`${where} is not JSON`, { cause: error });
    }
    if (!isOutcome(parsed)) throw new Error(`${where} is not an outcome`);
    const id = key(parsed.record.instanceId, parsed.record.arm);
    if (!wanted.has(id)) throw new Error(`${where} is not a run of this batch`);
    if (seen.has(id)) throw new Error(`${where} repeats a run`);
    seen.add(id);
    outcomes.push(parsed);
  });
  return { outcomes, kept: text };
}

/** A directory holds one batch. Starting a different one in it would mix their results. */
async function writeOrCheckManifest(file: string, manifest: Manifest): Promise<void> {
  try {
    await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: FILE_MODE });
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  let existing: Partial<Manifest>;
  try {
    const handle = await openPlain(file, constants.O_RDONLY);
    try {
      existing = JSON.parse(await handle.readFile('utf8')) as Partial<Manifest>;
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw new Error('manifest.json in the output directory cannot be read', { cause: error });
  }
  const same = (a: readonly string[] | undefined, b: readonly string[]): boolean =>
    a !== undefined && JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  // The same instances and arms in any order are the same batch.
  if (!same(existing.instances, manifest.instances) || !same(existing.arms, manifest.arms)) {
    throw new Error('the output directory holds a different batch');
  }
}

async function writeWhole(file: string, text: string): Promise<void> {
  const temp = `${file}.tmp`;
  // Made anew each time, so whatever was left under the temporary name is never written through.
  await rm(temp, { force: true, recursive: true });
  await writeFile(temp, text, { flag: 'wx', mode: FILE_MODE });
  await rename(temp, file);
}

/** Writes the files people and the evaluation read, whole, from the outcomes. */
async function writeDerived(
  outDir: string,
  arms: readonly AnyArmId[],
  outcomes: readonly AblationOutcome[],
): Promise<void> {
  await writeWhole(join(outDir, 'records.jsonl'), toRecordsJsonl(outcomes));
  for (const arm of arms) {
    const ofArm = outcomes.filter((outcome) => outcome.record.arm === arm);
    await writeWhole(join(outDir, `predictions-${arm}.jsonl`), toPredictionsJsonl(ofArm));
  }
}

export async function runBatch(input: BatchInput): Promise<BatchSummary> {
  const approvedBy = assertBatch(input);
  const { instances, arms, runOne, outDir, signal } = input;
  await mkdir(outDir, { recursive: true, mode: 0o700 });
  // Checked for the directory itself only; what is above it is the caller's choice.
  if ((await lstat(outDir)).isSymbolicLink()) {
    throw new Error('the output directory is a link; name the directory itself');
  }

  const lockFile = join(outDir, 'lock');
  let lock;
  try {
    lock = await open(lockFile, 'wx', FILE_MODE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(
      'another batch is using the output directory, or one stopped without cleaning up its lock file',
      {
        cause: error,
      },
    );
  }

  try {
    await writeOrCheckManifest(join(outDir, 'manifest.json'), {
      instances: instances.map((i) => i.instanceId),
      arms,
      approvedBy,
    });
    const wanted = new Set(arms.flatMap((arm) => instances.map((i) => key(i.instanceId, arm))));
    const outcomesFile = join(outDir, 'outcomes.jsonl');
    const read = await readOutcomes(outcomesFile, wanted, input.expectOutcomesSha256);
    const { outcomes } = read;
    // What this call has read and written, kept here where a run cannot rewrite it.
    const own = createHash('sha256').update(read.kept);
    const done = new Set(outcomes.map((o) => key(o.record.instanceId, o.record.arm)));

    // Read afresh each time: the signal can fire while a run is in progress.
    const aborted = (): boolean => signal?.aborted === true;
    let ran = 0;
    let skipped = 0;
    let cancelled = false;
    try {
      // Arm by arm, so that a batch cut short still has whole arms to compare where it can.
      run: for (const arm of arms) {
        for (const instance of instances) {
          if (done.has(key(instance.instanceId, arm))) {
            skipped += 1;
            continue;
          }
          if (aborted()) {
            cancelled = true;
            break run;
          }
          let outcome: AblationOutcome;
          try {
            outcome = await runOne({ instance, arm, ...(signal !== undefined ? { signal } : {}) });
          } catch (error) {
            // A run stopped by the cancel signal is a cancelled batch, not a fault.
            if (!aborted()) throw error;
            cancelled = true;
            break run;
          }
          // Checked before it is written: a line that restart would refuse must never reach the file.
          if (
            !isOutcome(outcome) ||
            outcome.record.instanceId !== instance.instanceId ||
            outcome.record.arm !== arm
          ) {
            throw new Error('a run returned an outcome for another instance or arm');
          }
          // One whole line per run: a crash leaves either the line or nothing that resume keeps.
          const appending = await openPlain(
            outcomesFile,
            constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT,
          );
          try {
            const line = `${JSON.stringify(outcome)}\n`;
            await appending.writeFile(line);
            own.update(line);
          } finally {
            await appending.close();
          }
          outcomes.push(outcome);
          ran += 1;
        }
      }
    } catch (error) {
      // The fault that stopped the batch is the one to report, whatever writing the files does.
      await writeDerived(outDir, arms, outcomes).catch(() => undefined);
      // A call that fails prints no summary, so the fingerprint to resume with goes with the fault.
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`${message}; outcomes sha256: ${own.digest('hex')}`, { cause: error });
    }
    await writeDerived(outDir, arms, outcomes);
    const outcomesSha256 = own.digest('hex');
    const outcomesTampered = sha256(await readPlain(outcomesFile)) !== outcomesSha256;
    return { ran, skipped, cancelled, outcomesSha256, outcomesTampered };
  } finally {
    await lock.close();
    await rm(lockFile, { force: true });
  }
}

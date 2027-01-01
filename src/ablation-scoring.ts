/**
 * Rebuilds what scoring needs from `outcomes.jsonl`, the one file of a batch a
 * fingerprint covers. See `docs/ablation-scoring-design.md`.
 *
 * The file comes out of a machine that ran code from task repositories, so
 * every line is untrusted text. This module decides, for each run of the
 * batch, whether a patch goes to scoring, and writes the predictions afresh
 * from the three fields it checked. It checks the shape of a line, not the
 * patch: a patch that passes is still hostile and is contained only by the
 * machine that scores it.
 *
 * Nothing here reads a file, runs a program or calls a model.
 *
 * @module ablation-scoring
 */

import { createHash } from 'node:crypto';

import { MAX_PATCH_BYTES, armModelName, assertInstanceId } from './ablation-record.js';
import { isArmId } from './arms.js';
import type { ArmId } from './arms.js';

/** Where a run stands before anything is scored. */
export const PRE_SCORE_STATES = ['to_score', 'empty_patch', 'unscored', 'not_run'] as const;
export type PreScoreState = (typeof PRE_SCORE_STATES)[number];

/**
 * What a scored run can be recorded as. `not_run` is a run with no line in the
 * outcomes; `unscored` is a line that failed a check here. Neither is a patch
 * that failed its tests.
 */
export const SCORE_VERDICTS = [
  'resolved',
  'unresolved',
  'empty_patch',
  'patch_did_not_apply',
  'timeout',
  'error',
  'unusable_task',
  'unscored',
  'not_run',
] as const;
export type ScoreVerdict = (typeof SCORE_VERDICTS)[number];

export interface RebuildInput {
  readonly instances: readonly string[];
  readonly arms: readonly ArmId[];
  /** When given, the file must have exactly this SHA-256 or nothing is read from it. */
  readonly expectSha256?: string;
}

export interface RunState {
  readonly instanceId: string;
  readonly arm: ArmId;
  readonly state: PreScoreState;
  /** Why a run is unscored. Fixed text from this module, never text from the file. */
  readonly reason?: string;
}

/** A line that could not be tied to a run of the batch. */
export interface LineFault {
  /** Counted from 1. */
  readonly line: number;
  readonly reason: string;
}

export interface Rebuilt {
  /** One entry per run of the batch: arms in batch order, instances in batch order within each. */
  readonly runs: readonly RunState[];
  /** Predictions to score, one JSON object per line, by arm. An arm with none has the empty string. */
  readonly predictions: Readonly<Record<string, string>>;
  /** The record of each line tied to a run, as found, one per line. Only its run was checked. */
  readonly records: string;
  readonly faults: readonly LineFault[];
  readonly outcomesSha256: string;
}

const key = (instanceId: string, arm: string): string => `${arm}\u0000${instanceId}`;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const PREDICTION_FIELDS = ['instance_id', 'model_name_or_path', 'model_patch'];

function assertLayout(input: RebuildInput): void {
  if (input.instances.length === 0) throw new Error('a batch needs at least one instance');
  if (input.arms.length === 0) throw new Error('a batch needs at least one arm');
  for (const id of input.instances) assertInstanceId(id);
  for (const arm of input.arms) if (!isArmId(arm)) throw new Error('a batch names an arm that is not known');
  if (new Set(input.instances).size !== input.instances.length)
    throw new Error('an instance is listed twice');
  if (new Set(input.arms).size !== input.arms.length) throw new Error('an arm is listed twice');
}

/** The run a line belongs to, when it names one of the batch. */
function runOf(parsed: unknown, wanted: ReadonlySet<string>): { instanceId: string; arm: ArmId } | string {
  if (!isObject(parsed)) return 'the line is not an object';
  const { record } = parsed;
  if (!isObject(record)) return 'the line has no record';
  const { instanceId, arm } = record;
  if (typeof instanceId !== 'string' || typeof arm !== 'string' || !isArmId(arm)) {
    return 'the record names no run';
  }
  if (!wanted.has(key(instanceId, arm))) return 'the record names a run that is not in the batch';
  return { instanceId, arm };
}

/** The patch of a line, or why the line is not scored. */
function patchOf(
  parsed: Record<string, unknown>,
  instanceId: string,
  arm: ArmId,
): { patch: string } | string {
  const { prediction } = parsed;
  if (!isObject(prediction)) return 'the line has no prediction';
  const fields = Object.keys(prediction).sort();
  if (JSON.stringify(fields) !== JSON.stringify(PREDICTION_FIELDS)) {
    return 'the prediction does not have exactly the three fields';
  }
  if (prediction['instance_id'] !== instanceId)
    return 'the prediction has another instance id than its record';
  if (prediction['model_name_or_path'] !== armModelName(arm)) {
    return 'the prediction does not carry the name of its arm';
  }
  const patch = prediction['model_patch'];
  if (typeof patch !== 'string') return 'the patch is not text';
  if (Buffer.byteLength(patch, 'utf8') > MAX_PATCH_BYTES) return 'the patch is over the size limit';
  return { patch };
}

interface Found {
  state: PreScoreState;
  reason?: string;
  prediction?: string;
  record?: string;
}

/**
 * Reads the text of an `outcomes.jsonl` and lays out every run of the batch.
 *
 * A line that names a run of the batch and fails a check leaves that run
 * `unscored`, with the reason. A line that names no run of the batch is a
 * fault: the caller decides whether any fault stops the scoring. A run with
 * no line is `not_run`. Nothing is dropped without one of the three.
 */
export function rebuildFromOutcomes(text: string, input: RebuildInput): Rebuilt {
  assertLayout(input);
  const outcomesSha256 = createHash('sha256').update(text).digest('hex');
  if (input.expectSha256 !== undefined && outcomesSha256 !== input.expectSha256) {
    throw new Error(`the outcomes file has fingerprint ${outcomesSha256}, not the expected one`);
  }
  const wanted = new Set(input.arms.flatMap((arm) => input.instances.map((id) => key(id, arm))));
  const found = new Map<string, Found>();
  const order: string[] = [];
  const faults: LineFault[] = [];

  const rows = text.split('\n');
  const last = rows.pop();
  rows.forEach((row, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row);
    } catch {
      faults.push({ line: index + 1, reason: 'the line is not JSON' });
      return;
    }
    const run = runOf(parsed, wanted);
    if (typeof run === 'string') {
      faults.push({ line: index + 1, reason: run });
      return;
    }
    const id = key(run.instanceId, run.arm);
    if (found.has(id)) {
      found.set(id, { state: 'unscored', reason: 'the run appears more than once' });
      return;
    }
    order.push(id);
    const record = `${JSON.stringify((parsed as { record: unknown }).record)}\n`;
    const patch = patchOf(parsed as Record<string, unknown>, run.instanceId, run.arm);
    if (typeof patch === 'string') {
      found.set(id, { state: 'unscored', reason: patch, record });
    } else if (patch.patch === '') {
      found.set(id, { state: 'empty_patch', record });
    } else {
      const prediction = `${JSON.stringify({
        instance_id: run.instanceId,
        model_name_or_path: armModelName(run.arm),
        model_patch: patch.patch,
      })}\n`;
      found.set(id, { state: 'to_score', prediction, record });
    }
  });
  if (last !== undefined && last !== '') {
    faults.push({ line: rows.length + 1, reason: 'the last line is cut short' });
  }

  const runs: RunState[] = input.arms.flatMap((arm) =>
    input.instances.map((instanceId): RunState => {
      const hit = found.get(key(instanceId, arm));
      if (hit === undefined) return { instanceId, arm, state: 'not_run' };
      return hit.reason === undefined
        ? { instanceId, arm, state: hit.state }
        : { instanceId, arm, state: hit.state, reason: hit.reason };
    }),
  );
  const predictions: Record<string, string> = {};
  for (const arm of input.arms) {
    predictions[arm] = order
      .filter((id) => id.startsWith(`${arm}\u0000`))
      .map((id) => found.get(id)?.prediction ?? '')
      .join('');
  }
  const records = order.map((id) => found.get(id)?.record ?? '').join('');
  return { runs, predictions, records, faults, outcomesSha256 };
}

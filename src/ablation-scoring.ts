/**
 * Rebuilds what scoring needs from `outcomes.jsonl`, the one file of a batch a
 * fingerprint covers. See `docs/ablation-scoring-design.md`.
 *
 * The file comes out of a machine that ran code from task repositories, so
 * every byte is untrusted. This module decides, for each run of the batch,
 * whether a patch goes to scoring, and writes the predictions afresh from the
 * three fields it checked. It checks the shape of a line, not the patch: a
 * patch that passes is still hostile and is contained only by the machine that
 * scores it.
 *
 * Nothing from the file reaches a reason, a fault or an error message, and the
 * records written here hold only a few fields, each checked against a fixed
 * list or a number range. Nothing here reads a file, runs a program or calls a
 * model.
 *
 * @module ablation-scoring
 */

import { createHash } from 'node:crypto';

import {
  ERROR_STAGES,
  REFUSAL_REASONS,
  MAX_PATCH_BYTES,
  PATCH_STATUSES,
  UNMEASURED,
  armModelName,
  assertInstanceId,
  jsonLine,
} from './ablation-record.js';
import { isAnyArmId, isOneTaskArmId } from './arms.js';
import type { AnyArmId } from './arms.js';

/**
 * Where a run stands before anything is scored.
 *
 * `refused` is a run the harness would not start on its checkout. It has no
 * patch, and it is not an empty patch: the arm was never given the task. A
 * table compares arms only on the tasks every arm was measured on.
 *
 * `not_started` is a run whose checkout could not be made, so that no agent
 * was started: a fault of the run machine or the network, not of the arm.
 */
export const PRE_SCORE_STATES = [
  'to_score',
  'empty_patch',
  'refused',
  'not_started',
  'unscored',
  'not_run',
] as const;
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
  'refused',
  'not_started',
  'unscored',
  'not_run',
] as const;
export type ScoreVerdict = (typeof SCORE_VERDICTS)[number];

/** The largest outcomes file read, unless the caller sets another limit. */
export const MAX_OUTCOMES_BYTES = 256 * 1024 * 1024;
/** A patch at the size limit, every byte escaped as six, and room for a record. */
export const MAX_LINE_CHARS = MAX_PATCH_BYTES * 6 + 64 * 1024;
/**
 * Faults listed one by one. A file with more lines than the batch has runs plus
 * this many is refused whole, so the count of faults stays near it.
 */
export const MAX_FAULTS_LISTED = 100;

export interface RebuildInput {
  readonly instances: readonly string[];
  readonly arms: readonly AnyArmId[];
  /** Lower-case SHA-256 of the file's bytes. When given, a file with another is not read. */
  readonly expectSha256?: string;
  readonly maxBytes?: number;
}

export interface RunState {
  readonly instanceId: string;
  readonly arm: AnyArmId;
  readonly state: PreScoreState;
  /** Why a run is unscored. Fixed text from this module, never text from the file. */
  readonly reason?: string;
  /**
   * Given for an empty patch of a run that was cut off: its pipeline threw, or
   * it met the time limit. A login or quota that ran out may end here, but need
   * not: the pipeline goes on when a call fails, and then no cause is given.
   */
  readonly cutOffBy?: CutOff;
}

/** The ways a run that was started can end without getting to its end. */
export const CUT_OFFS = ['pipeline', 'timeout'] as const;
export type CutOff = (typeof CUT_OFFS)[number];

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
  readonly predictions: ReadonlyMap<AnyArmId, string>;
  /**
   * A short record per run that has a line, one per line, in the order first
   * seen. Each holds the run, and a few fields of the record found that passed
   * a check; a field that did not is given as unmeasured.
   */
  readonly records: string;
  /** At most {@link MAX_FAULTS_LISTED}; `faultCount` counts them all. */
  readonly faults: readonly LineFault[];
  readonly faultCount: number;
  /** SHA-256 of the bytes given, as `sha256sum` prints it. */
  readonly outcomesSha256: string;
  /** False when no expected fingerprint was given, so none was compared. */
  readonly fingerprintChecked: boolean;
}

const key = (instanceId: string, arm: string): string => `${arm}\u0000${instanceId}`;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const PREDICTION_FIELDS = ['instance_id', 'model_name_or_path', 'model_patch'];
const PLAN_STATUSES = ['approved', 'stubbed', 'empty', 'no_quorum', 'unapproved'];
/** Half of a two-unit character with no other half: text that has no UTF-8 form. */
const HALF_CHARACTER = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

function assertLayout(input: RebuildInput): void {
  if (input.instances.length === 0) throw new Error('a batch needs at least one instance');
  if (input.arms.length === 0) throw new Error('a batch needs at least one arm');
  for (const id of input.instances) assertInstanceId(id);
  for (const arm of input.arms)
    if (!isAnyArmId(arm)) throw new Error('a batch names an arm that is not known');
  if (new Set(input.instances).size !== input.instances.length)
    throw new Error('an instance is listed twice');
  if (new Set(input.arms).size !== input.arms.length) throw new Error('an arm is listed twice');
  const { maxBytes, expectSha256 } = input as { maxBytes?: unknown; expectSha256?: unknown };
  if (
    maxBytes !== undefined &&
    !(typeof maxBytes === 'number' && Number.isSafeInteger(maxBytes) && maxBytes >= 0)
  ) {
    throw new Error('the size limit must be a whole number of bytes');
  }
  if (
    expectSha256 !== undefined &&
    !(typeof expectSha256 === 'string' && /^[0-9a-f]{64}$/.test(expectSha256))
  ) {
    throw new Error('the expected fingerprint must be 64 lower-case hex digits');
  }
}

/** The run a line belongs to, when it names one of the batch. */
function runOf(parsed: unknown, wanted: ReadonlySet<string>): { instanceId: string; arm: AnyArmId } | string {
  if (!isObject(parsed)) return 'the line is not an object';
  const record = parsed['record'];
  if (!isObject(record)) return 'the line has no record';
  const instanceId = record['instanceId'];
  const arm = record['arm'];
  if (typeof instanceId !== 'string' || typeof arm !== 'string' || !isAnyArmId(arm)) {
    return 'the record names no run';
  }
  if (!wanted.has(key(instanceId, arm))) return 'the record names a run that is not in the batch';
  return { instanceId, arm };
}

/** The patch of a line, or why the line is not scored. */
function patchOf(
  parsed: Record<string, unknown>,
  instanceId: string,
  arm: AnyArmId,
): { patch: string } | string {
  const prediction = parsed['prediction'];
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
  if (HALF_CHARACTER.test(patch)) return 'the patch is not well-formed text';
  if (Buffer.byteLength(patch, 'utf8') > MAX_PATCH_BYTES) return 'the patch is over the size limit';
  return { patch };
}

const oneOf = (value: unknown, allowed: readonly string[]): string =>
  typeof value === 'string' && allowed.includes(value) ? value : UNMEASURED;
const within = (value: unknown, max: number): number | typeof UNMEASURED =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max ? value : UNMEASURED;

/** The few fields of a record carried on, each held to a fixed list or a range. */
function shortRecord(
  record: Record<string, unknown>,
  instanceId: string,
  arm: AnyArmId,
  state: PreScoreState,
) {
  return {
    instanceId,
    arm,
    preScore: state,
    patchStatus: oneOf(record['patchStatus'], PATCH_STATUSES),
    // A record of an oversize patch gives the size that was over the limit.
    patchBytes: within(record['patchBytes'], Number.MAX_SAFE_INTEGER),
    errorStage: oneOf(record['errorStage'], ERROR_STAGES),
    // Carried only for a run taken as refused, so a record never gives a reason beside another state.
    refusedFor: state === 'refused' ? oneOf(record['refusedFor'], REFUSAL_REASONS) : UNMEASURED,
    planStatus: oneOf(record['planStatus'], PLAN_STATUSES),
    durationMs: within(record['durationMs'], MAX_DURATION_MS),
  };
}

/**
 * Why a line that says its run was refused is not taken as a refusal, if it is
 * not. A refusal takes its instance out of the comparison between arms, so a
 * line earns it only by reading as the harness writes one. That is a check of
 * shape: a line forged to this shape cannot be told from a real one here.
 */
function refusalFault(record: Record<string, unknown>, arm: AnyArmId, patch: string): string | undefined {
  if (patch !== '') return 'the record says the run was refused, and the line carries a patch';
  const reason = record['refusedFor'];
  if (typeof reason !== 'string' || !(REFUSAL_REASONS as readonly string[]).includes(reason)) {
    return 'the record says the run was refused and gives no reason from the list';
  }
  // Only a one-task arm is given write paths, so only one can be refused over them.
  if (reason !== 'agent_settings' && !isOneTaskArmId(arm)) {
    return 'the record gives a reason for the refusal that its arm cannot have';
  }
  return readsAsNeverStarted(record)
    ? undefined
    : 'the record says the run was refused, and the rest of it says the run went on';
}

/** What the harness writes for a run that no agent was started for. */
const readsAsNeverStarted = (record: Record<string, unknown>): boolean =>
  record['patchStatus'] === 'error' && record['patchBytes'] === 0 && record['planStatus'] === UNMEASURED;

/** The same check of shape for a line that says the checkout could not be made, which also takes its instance out. */
function notStartedFault(record: Record<string, unknown>, patch: string): string | undefined {
  if (patch !== '') return 'the record says the run was not started, and the line carries a patch';
  return readsAsNeverStarted(record)
    ? undefined
    : 'the record says the run was not started, and the rest of it says the run went on';
}

interface Found {
  state: PreScoreState;
  reason?: string;
  cutOffBy?: CutOff;
  prediction?: string;
  record: Record<string, unknown>;
}

/** Parses a line only when it is spelled exactly as this harness writes one. */
function parseLine(row: string): { parsed: unknown } | string {
  if (row.length > MAX_LINE_CHARS) return 'the line is over the length limit';
  // Every line the harness writes is an object. Anything else is not worth the cost of parsing.
  if (!row.startsWith('{')) return 'the line is not an object';
  try {
    const parsed: unknown = JSON.parse(row);
    // The batch writes each line with JSON.stringify. A line with a repeated key, other
    // spacing or another spelling of a number could read differently in another tool.
    if (JSON.stringify(parsed) !== row) return 'the line is not spelled as the harness writes it';
    return { parsed };
  } catch {
    return 'the line is not JSON this module can read';
  }
}

/**
 * Reads the bytes of an `outcomes.jsonl` and lays out every run of the batch.
 *
 * A line that names a run of the batch and fails a check leaves that run
 * `unscored`, with the reason. A line that names no run of the batch is a
 * fault: the caller decides whether any fault stops the scoring. A run with
 * no line is `not_run`. Nothing is dropped without one of the three.
 *
 * Throws, reading nothing, when the bytes are over the size limit, do not have
 * the expected fingerprint, hold more lines than the batch has runs plus
 * {@link MAX_FAULTS_LISTED}, or are not UTF-8.
 */
export function rebuildFromOutcomes(bytes: Uint8Array, input: RebuildInput): Rebuilt {
  assertLayout(input);
  if (bytes.byteLength > (input.maxBytes ?? MAX_OUTCOMES_BYTES)) {
    throw new Error('the outcomes file is over the size limit');
  }
  const outcomesSha256 = createHash('sha256').update(bytes).digest('hex');
  if (input.expectSha256 !== undefined && outcomesSha256 !== input.expectSha256) {
    throw new Error(`the outcomes file has fingerprint ${outcomesSha256}, not the expected one`);
  }
  const wanted = new Set(input.arms.flatMap((arm) => input.instances.map((id) => key(id, arm))));
  // A batch writes one line per run. Counted on the bytes, before any line is made into text,
  // so a file of nothing but line ends costs a scan and no more.
  const maxLines = wanted.size + MAX_FAULTS_LISTED;
  let lines = 0;
  for (let at = bytes.indexOf(0x0a); at !== -1; at = bytes.indexOf(0x0a, at + 1)) {
    lines += 1;
    if (lines > maxLines)
      throw new Error('the outcomes file has more lines than the batch could have written');
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('the outcomes file is not UTF-8 text');
  }
  const found = new Map<string, Found>();
  const faults: LineFault[] = [];
  let faultCount = 0;
  const fault = (line: number, reason: string): void => {
    faultCount += 1;
    if (faults.length < MAX_FAULTS_LISTED) faults.push({ line, reason });
  };

  const rows = text.split('\n');
  const last = rows.pop();
  rows.forEach((row, index) => {
    const read = parseLine(row);
    if (typeof read === 'string') return fault(index + 1, read);
    const run = runOf(read.parsed, wanted);
    if (typeof run === 'string') return fault(index + 1, run);
    const id = key(run.instanceId, run.arm);
    const earlier = found.get(id);
    if (earlier !== undefined) {
      // Neither copy is scored. The first copy's record is kept to show the run had a line.
      found.set(id, { state: 'unscored', reason: 'the run appears more than once', record: earlier.record });
      return;
    }
    const line = read.parsed as Record<string, unknown>;
    const record = line['record'] as Record<string, unknown>;
    const patch = patchOf(line, run.instanceId, run.arm);
    if (typeof patch === 'string') {
      found.set(id, { state: 'unscored', reason: patch, record });
    } else if (record['errorStage'] === 'refused') {
      const wrong = refusalFault(record, run.arm, patch.patch);
      found.set(
        id,
        wrong === undefined ? { state: 'refused', record } : { state: 'unscored', reason: wrong, record },
      );
    } else if (record['errorStage'] === 'prepare') {
      const wrong = notStartedFault(record, patch.patch);
      found.set(
        id,
        wrong === undefined ? { state: 'not_started', record } : { state: 'unscored', reason: wrong, record },
      );
    } else if (patch.patch === '') {
      const cutOffBy = CUT_OFFS.find((stage) => stage === record['errorStage']);
      found.set(id, { state: 'empty_patch', record, ...(cutOffBy === undefined ? {} : { cutOffBy }) });
    } else if (record['patchStatus'] !== 'changes') {
      // The harness gives a patch only to a run it recorded as having changes.
      found.set(id, {
        state: 'unscored',
        reason: 'the record does not say the run produced a patch',
        record,
      });
    } else {
      const prediction = jsonLine({
        instance_id: run.instanceId,
        model_name_or_path: armModelName(run.arm),
        model_patch: patch.patch,
      });
      found.set(id, { state: 'to_score', prediction, record });
    }
  });
  if (last !== undefined && last !== '') fault(rows.length + 1, 'the last line is cut short');

  const runs: RunState[] = input.arms.flatMap((arm) =>
    input.instances.map((instanceId): RunState => {
      const hit = found.get(key(instanceId, arm));
      if (hit === undefined) return { instanceId, arm, state: 'not_run' };
      return {
        instanceId,
        arm,
        state: hit.state,
        ...(hit.reason === undefined ? {} : { reason: hit.reason }),
        ...(hit.cutOffBy === undefined ? {} : { cutOffBy: hit.cutOffBy }),
      };
    }),
  );
  // A Map keeps the order lines were first seen in, and an arm name is never a property name here.
  const predictions = new Map<AnyArmId, string>(input.arms.map((arm) => [arm, '']));
  let records = '';
  for (const [id, hit] of found) {
    const [arm, instanceId] = id.split('\u0000') as [AnyArmId, string];
    if (hit.prediction !== undefined) predictions.set(arm, (predictions.get(arm) ?? '') + hit.prediction);
    records += jsonLine(shortRecord(hit.record, instanceId, arm, hit.state));
  }
  return {
    runs,
    predictions,
    records,
    faults,
    faultCount,
    outcomesSha256,
    fingerprintChecked: input.expectSha256 !== undefined,
  };
}

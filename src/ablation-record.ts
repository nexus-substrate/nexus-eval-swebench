/**
 * Turns one pipeline run into the two things the ablation keeps for an
 * instance and an arm: the prediction that goes to the SWE-bench evaluation,
 * and a record of what ran.
 *
 * The record does not say whether the instance was resolved. Only the
 * SWE-bench evaluation can say that, and it runs later on the predictions
 * file. A patch that is not empty is not a resolved instance.
 *
 * Anything the harness could not measure is the string `unmeasured`, never a
 * zero or a `false`. Model calls and tokens are not in the pipeline result, so
 * they are always unmeasured here.
 *
 * The patch text and the instance id come from a run on untrusted input. This
 * module copies only the fields it names. It never copies a host path, a
 * reason string or a warning text.
 *
 * Nothing in this module calls a model. It is not exported from the package
 * entry.
 */

import type { DevPipelineResult } from 'nexus-agents';

import { anyStubbedStagesOf } from './arms.js';
import type { AnyArmId, OneTaskStubbedStage } from './arms.js';
import type { SweBenchPrediction } from './types.js';

/** A value the harness could not measure. Never read it as zero. */
export const UNMEASURED = 'unmeasured';

/**
 * The fields of a dataset row that a run may see. The task picker writes only
 * these, and the run command line refuses a row that has any other.
 */
export const TASK_FIELDS = [
  'instance_id',
  'repo',
  'base_commit',
  'problem_statement',
  'version',
  'created_at',
  'environment_setup_commit',
] as const;
export type Unmeasured = typeof UNMEASURED;

/** Patches above this size are dropped whole, and the record says so. */
export const MAX_PATCH_BYTES = 1024 * 1024;

/**
 * What became of the patch.
 * - `changes`: the captured diff is the prediction.
 * - `no_changes`, `tampered`: what the capture reported; the prediction is empty.
 * - `oversize`: the diff was larger than `MAX_PATCH_BYTES`; the prediction is empty.
 * - `base_mismatch`: the diff is against a commit other than the instance's base
 *   commit, so it is not a patch for this instance; the prediction is empty.
 * - `none`: the run returned no capture (for example the plan was never approved).
 * - `error`: the pipeline threw and returned nothing.
 */
export const PATCH_STATUSES = [
  'changes',
  'no_changes',
  'tampered',
  'oversize',
  'base_mismatch',
  'none',
  'error',
] as const;
export type PatchStatus = (typeof PATCH_STATUSES)[number];

/**
 * - `approved`: a real panel approved the plan in this run.
 * - `stubbed`: the vote was stubbed in this arm. No panel approved anything.
 * - `empty`, `no_quorum`, `unapproved`: what the pipeline reported.
 * - `unmeasured`: the result does not show a vote in this run.
 */
export type PlanStatus = 'approved' | 'stubbed' | 'empty' | 'no_quorum' | 'unapproved' | Unmeasured;

/**
 * - `prepare`: the checkout could not be made.
 * - `pipeline`: the pipeline threw.
 * - `timeout`: the run was stopped at its time limit.
 * - `refused`: the harness would not run the instance, for example because
 *   its repository carries agent settings that could run code.
 */
export const ERROR_STAGES = ['none', 'prepare', 'pipeline', 'timeout', 'refused'] as const;
export type ErrorStage = (typeof ERROR_STAGES)[number];

/** How the process that ran the pipeline was kept away from the operator's logins. */
export const ISOLATIONS = ['container', 'vm', 'dedicated-user', 'login-exposure-accepted'] as const;
export type Isolation = (typeof ISOLATIONS)[number];

export type TaskCounts = Readonly<Record<DevPipelineResult['tasks'][number]['status'], number>>;

/** How many paths a one-task arm's task was given to write, and how many top-level names were left out. */
export interface WriteScope {
  readonly paths: number;
  readonly leftOut: number;
}

/** Why a run was refused before it started. */
export const REFUSAL_REASONS = ['agent_settings', 'no_write_path', 'too_many_write_paths'] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

export interface AblationRecord {
  readonly instanceId: string;
  readonly arm: AnyArmId;
  /** Stages replaced by a stub in this arm. A stubbed stage did not run. */
  readonly stubbed: readonly OneTaskStubbedStage[];
  /**
   * The write scope a one-task arm was given. Unmeasured for an arm whose tasks
   * get their paths from the pipeline's own decompose stage, and in a record
   * written before this field existed, where it is absent.
   */
  readonly writeScope: WriteScope | Unmeasured;
  /**
   * Why the parent refused to start the run, when it did. Unmeasured for a run
   * that was not refused, and absent from a record written before this field
   * existed. A refused run has an empty patch like a run that produced none:
   * a table must count refusals by arm and compare arms only on instances
   * that ran in all of them.
   */
  readonly refusedFor: RefusalReason | Unmeasured;
  /** True when the checkout or the pipeline threw and there is no result. */
  readonly pipelineThrew: boolean;
  /** Where it threw. A category only; the error text is never kept. */
  readonly errorStage: ErrorStage;
  /** Whether the scratch checkout was removed. Set by the runner. */
  readonly checkoutRemoved: boolean | Unmeasured;
  /** Set by the process runner. Unmeasured when the run was not in a process of its own. */
  readonly isolation: Isolation | Unmeasured;
  /** Agent instruction or settings files found in the checkout. Set by the process runner. */
  readonly agentFiles: readonly string[] | Unmeasured;
  /** Names, never values, of the environment variables the run could read. Set by the process runner. */
  readonly passedEnv: readonly string[] | Unmeasured;
  /**
   * Whether the caller named the home directory the run used. Set by the process
   * runner. When true, the run's agents could read that directory, with whatever
   * CLI logins it holds.
   */
  readonly homeSupplied: boolean | Unmeasured;
  /**
   * Whether the run's error output was written to the log directory: true when
   * the file was opened and closed with no write error (a log cut at its size
   * limit counts), false when it could not be written. Unmeasured when no log
   * directory was named, when the run ended before a child started, or when
   * the log had not closed in time. It says nothing of the file afterwards.
   * Set by the process runner.
   */
  readonly logKept: boolean | Unmeasured;
  /**
   * CLI slots the process runner asked the pipeline to switch off. It is what
   * was set, not evidence that the pipeline honored it or that no paid API was used.
   */
  readonly disabledClis: readonly string[] | Unmeasured;
  /**
   * What the pipeline said about its own run. Not the SWE-bench verdict. In an
   * arm with a stubbed review it rests on that stub.
   */
  readonly pipelineSelfReportedCompleted: boolean | Unmeasured;
  readonly planStatus: PlanStatus;
  /** Rounds of the plan vote. Unmeasured when the vote was stubbed. */
  readonly voteIterations: number | Unmeasured;
  /** Review rounds summed over tasks. Unmeasured when the review was stubbed. */
  readonly qaIterations: number | Unmeasured;
  readonly taskCounts: TaskCounts | Unmeasured;
  readonly securityRan: boolean | Unmeasured;
  /** Present only when the scan ran and the capture was not tampered with. */
  readonly securityPassed?: boolean;
  readonly acceptanceBinding: 'host-owned' | Unmeasured;
  readonly patchStatus: PatchStatus;
  /** Size of the captured diff, including one dropped as oversize. */
  readonly patchBytes: number;
  /** The commit the diff is against. The caller checks it against the instance's base commit. */
  readonly baseSha: string | Unmeasured;
  readonly isolationMode: 'os-sandbox' | 'best-effort' | Unmeasured;
  readonly dependencies: 'none' | 'installed' | 'failed' | Unmeasured;
  readonly warningCount: number;
  readonly modelCalls: Unmeasured;
  readonly tokens: Unmeasured;
  /** Set by the SWE-bench evaluation, never by this module. */
  readonly resolved: boolean | Unmeasured;
  readonly durationMs: number;
}

export interface AblationOutcome {
  readonly prediction: SweBenchPrediction;
  readonly record: AblationRecord;
}

interface RunIdentity {
  readonly instanceId: string;
  readonly arm: { readonly id: AnyArmId; readonly stubbed: readonly OneTaskStubbedStage[] };
  readonly durationMs: number;
  /** Set by the side that gave a one-task arm its paths. Left out, the record says unmeasured. */
  readonly writeScope?: WriteScope;
}

export interface RecordInput extends RunIdentity {
  readonly result: DevPipelineResult;
}

/** The name a prediction carries, so one predictions file per arm is traceable. */
export function armModelName(arm: AnyArmId): string {
  return `nexus-agents+${arm}`;
}

const INSTANCE_ID = /^[A-Za-z0-9_.-]{1,128}$/;

/** The id becomes a file name in the evaluation's logs, so it is checked here. */
export function assertInstanceId(instanceId: string): void {
  if (!INSTANCE_ID.test(instanceId) || instanceId.startsWith('.')) {
    throw new Error(
      'instance id must be at most 128 letters, digits, "_", "." or "-", and must not start with "."',
    );
  }
}

function patchOf(result: DevPipelineResult): {
  status: PatchStatus;
  diff: string;
  bytes: number;
} {
  const changes = result.changes;
  if (changes === undefined) return { status: 'none', diff: '', bytes: 0 };
  // A tampered capture is not trusted as a patch, whatever text it carries.
  if (changes.status !== 'changes') return { status: changes.status, diff: '', bytes: 0 };
  const bytes = Buffer.byteLength(changes.diff, 'utf8');
  // A cut patch would be a different patch, so an oversize one is dropped whole.
  if (bytes > MAX_PATCH_BYTES) return { status: 'oversize', diff: '', bytes };
  return { status: 'changes', diff: changes.diff, bytes };
}

/**
 * What a record may say of the plan, given what was reported and whether the
 * arm stubbed the vote.
 *
 * With the vote stubbed nothing was approved: a reported approval is the
 * stub's, and is recorded as stubbed. An empty plan is the planner's own
 * report and stands. A rejection or a missing quorum cannot come from a stub
 * that always approves, so it is not taken. Without a stubbed vote, nothing
 * may claim the vote was stubbed.
 */
export function planStatusUnderArm(reported: PlanStatus, voteStubbed: boolean): PlanStatus {
  if (!voteStubbed) return reported === 'stubbed' ? UNMEASURED : reported;
  if (reported === 'approved' || reported === 'stubbed') return 'stubbed';
  return reported === 'empty' ? 'empty' : UNMEASURED;
}

function planStatusOf(result: DevPipelineResult, voteStubbed: boolean): PlanStatus {
  if (result.planStatus !== undefined) return planStatusUnderArm(result.planStatus, voteStubbed);
  if (voteStubbed) return 'stubbed';
  // No vote round or no plan: the run stopped early or resumed a stored plan.
  if (result.voteIterations < 1 || result.plan === '') return UNMEASURED;
  return 'approved';
}

/** A write scope as two counts and nothing else. Throws for anything that is not one: that is a bug in the caller. */
export function checkedWriteScope(scope: WriteScope | undefined): WriteScope | Unmeasured {
  if (scope === undefined) return UNMEASURED;
  const count = (name: 'paths' | 'leftOut'): number => {
    const value: unknown = Object.hasOwn(scope, name) ? scope[name] : undefined;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      throw new Error('a write scope is two counts');
    }
    return value;
  };
  return { paths: count('paths'), leftOut: count('leftOut') };
}

function countTasks(tasks: DevPipelineResult['tasks']): TaskCounts {
  const counts = {
    pending: 0,
    in_progress: 0,
    review: 0,
    done: 0,
    rejected: 0,
  };
  for (const task of tasks) counts[task.status] += 1;
  return counts;
}

function prediction(instanceId: string, arm: AnyArmId, patch: string): SweBenchPrediction {
  return {
    instance_id: instanceId,
    model_name_or_path: armModelName(arm),
    model_patch: patch,
  };
}

export function buildAblationOutcome(input: RecordInput): AblationOutcome {
  const { instanceId, arm, result, durationMs } = input;
  assertInstanceId(instanceId);
  const patch = patchOf(result);
  // From the arm's name, not from the list passed beside it: the two cannot then disagree.
  const stubbed = [...anyStubbedStagesOf(arm.id)];
  const tampered = patch.status === 'tampered';
  const securityRan = result.securityRan ?? UNMEASURED;
  const record: AblationRecord = {
    instanceId,
    arm: arm.id,
    stubbed,
    writeScope: checkedWriteScope(input.writeScope),
    refusedFor: UNMEASURED,
    pipelineThrew: false,
    errorStage: 'none',
    checkoutRemoved: UNMEASURED,
    isolation: UNMEASURED,
    agentFiles: UNMEASURED,
    passedEnv: UNMEASURED,
    homeSupplied: UNMEASURED,
    disabledClis: UNMEASURED,
    logKept: UNMEASURED,
    // A run whose capture was tampered with does not get to report success.
    pipelineSelfReportedCompleted: tampered ? false : result.completed,
    planStatus: planStatusOf(result, stubbed.includes('vote')),
    voteIterations: stubbed.includes('vote') ? UNMEASURED : result.voteIterations,
    qaIterations: stubbed.includes('qaReview') ? UNMEASURED : result.qaIterations,
    taskCounts: countTasks(result.tasks),
    securityRan,
    ...(securityRan === true && !tampered ? { securityPassed: result.securityPassed } : {}),
    acceptanceBinding: result.acceptance?.binding ?? UNMEASURED,
    patchStatus: patch.status,
    patchBytes: patch.bytes,
    baseSha: result.changes?.baseSha ?? UNMEASURED,
    isolationMode: result.changes?.isolation.mode ?? UNMEASURED,
    dependencies: result.changes?.dependencies.status ?? UNMEASURED,
    warningCount: result.warnings?.length ?? 0,
    modelCalls: UNMEASURED,
    tokens: UNMEASURED,
    resolved: UNMEASURED,
    durationMs,
  };
  return { prediction: prediction(instanceId, arm.id, patch.diff), record };
}

/**
 * The outcome for a run in which the pipeline threw. The instance still gets a
 * prediction, an empty one, so it is scored as not resolved and not left out.
 * The error text is not kept: it can carry host paths.
 */
/** A refusal has a reason from the list, and nothing else has one. Anything else is a bug in the caller. */
function refusal(
  stage: ErrorStage | undefined,
  reason: RefusalReason | undefined,
): RefusalReason | Unmeasured {
  if (stage !== 'refused') {
    if (reason !== undefined) throw new Error('only a refused run has a reason for the refusal');
    return UNMEASURED;
  }
  if (reason === undefined || !(REFUSAL_REASONS as readonly string[]).includes(reason)) {
    throw new Error('a refused run needs a reason from the list');
  }
  return reason;
}

export function buildErroredOutcome(
  input: RunIdentity & {
    readonly stage?: Exclude<ErrorStage, 'none'>;
    /** Given with the stage `refused` and with no other. */
    readonly refusedFor?: RefusalReason;
  },
): AblationOutcome {
  const { instanceId, arm, durationMs } = input;
  assertInstanceId(instanceId);
  const record: AblationRecord = {
    instanceId,
    arm: arm.id,
    stubbed: [...anyStubbedStagesOf(arm.id)],
    writeScope: checkedWriteScope(input.writeScope),
    refusedFor: refusal(input.stage, input.refusedFor),
    pipelineThrew: true,
    errorStage: input.stage ?? 'pipeline',
    checkoutRemoved: UNMEASURED,
    isolation: UNMEASURED,
    agentFiles: UNMEASURED,
    passedEnv: UNMEASURED,
    homeSupplied: UNMEASURED,
    disabledClis: UNMEASURED,
    logKept: UNMEASURED,
    pipelineSelfReportedCompleted: UNMEASURED,
    planStatus: UNMEASURED,
    voteIterations: UNMEASURED,
    qaIterations: UNMEASURED,
    taskCounts: UNMEASURED,
    securityRan: UNMEASURED,
    acceptanceBinding: UNMEASURED,
    patchStatus: 'error',
    patchBytes: 0,
    baseSha: UNMEASURED,
    isolationMode: UNMEASURED,
    dependencies: UNMEASURED,
    warningCount: 0,
    modelCalls: UNMEASURED,
    tokens: UNMEASURED,
    resolved: UNMEASURED,
    durationMs,
  };
  return { prediction: prediction(instanceId, arm.id, ''), record };
}

// JSON allows these raw, but some line readers split on them.
const LINE_BREAKERS = /[\u0085\u2028\u2029]/g;

/** One JSON value on one line, with the characters some line readers split on escaped. */
export function jsonLine(value: unknown): string {
  const json = JSON.stringify(value).replace(
    LINE_BREAKERS,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return `${json}\n`;
}

/** One JSON object per line, the shape the SWE-bench evaluation reads. */
export function toPredictionsJsonl(outcomes: readonly AblationOutcome[]): string {
  return outcomes.map((o) => jsonLine(o.prediction)).join('');
}

/** One record per line, in the same order as the predictions. */
export function toRecordsJsonl(outcomes: readonly AblationOutcome[]): string {
  return outcomes.map((o) => jsonLine(o.record)).join('');
}

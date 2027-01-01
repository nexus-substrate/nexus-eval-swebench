/**
 * Runs one SWE-bench instance through one ablation arm and returns its
 * prediction and record.
 *
 * The pipeline entry point and the step that prepares a checkout are passed
 * in, so this module calls no model and touches no disk by itself. Tests pass
 * fakes for both.
 *
 * The task text is built from the problem statement only. The reference patch,
 * the test patch, the test names and the hints are never given to the
 * pipeline or to the checkout step: they are the answer, or a forbidden aid.
 *
 * The task text is untrusted input. No trust option is passed to the pipeline,
 * so it applies its own default for task text, which is the untrusted tier.
 * A caller cannot raise it through this module.
 */

import type { DevPipelineOptions, DevPipelineResult, DevPipelineStages } from 'nexus-agents';

import {
  type AblationOutcome,
  assertInstanceId,
  buildAblationOutcome,
  buildErroredOutcome,
} from './ablation-record.js';
import {
  type AnyArmId,
  MEASUREMENT_ONLY,
  anyStubbedStagesOf,
  buildAblationArm,
  buildOneTaskArm,
  isOneTaskArmId,
} from './arms.js';
import type { SweBenchInstance } from './types.js';

/** All the checkout step is told about an instance. */
export type InstanceCheckout = Pick<SweBenchInstance, 'instanceId' | 'repo' | 'baseCommit'>;

/** The real stages for one instance, bound to its own scratch checkout. */
export interface PreparedInstance {
  readonly stages: DevPipelineStages;
  /** Removes the checkout. Called once after a successful prepare. */
  readonly dispose: () => Promise<void>;
}

export type RunPipeline = (
  task: string,
  stages: DevPipelineStages,
  options?: DevPipelineOptions,
) => Promise<DevPipelineResult>;

/** The pipeline options a run may set. Nothing else is passed through. */
export type RunOptions = Pick<
  DevPipelineOptions,
  'maxVoteIterations' | 'maxQaIterations' | 'stageTimeoutMs' | 'signal' | 'qualityGate'
>;

export interface RunInstanceInput {
  readonly instance: SweBenchInstance;
  readonly arm: AnyArmId;
  /**
   * The paths a one-task arm's task may write, decided by whoever holds the
   * checkout before the run. A one-task arm without them is a bug in the caller
   * and rejects; the other arms take none.
   */
  readonly writePaths?: readonly string[];
  /**
   * Checks out the repository at the base commit and builds the real stages on
   * it. It must remove anything it made if it throws.
   */
  readonly prepare: (checkout: InstanceCheckout) => Promise<PreparedInstance>;
  /** `runDevPipeline` in a real run. */
  readonly run: RunPipeline;
  readonly options?: RunOptions;
  /** Clock in milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
}

const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)(?!-)[\w.-]{1,100}$/;
const FULL_SHA = /^[0-9a-f]{40}$/;

/** A malformed instance is a caller error. It fails before any checkout. */
function assertInstance(instance: SweBenchInstance): void {
  assertInstanceId(instance.instanceId);
  if (!REPO.test(instance.repo)) throw new Error('instance repo must look like owner/name');
  if (!FULL_SHA.test(instance.baseCommit)) {
    throw new Error('instance base commit must be a full lowercase commit hash');
  }
}

/** The text the pipeline works from. Only the problem statement goes in. */
export function composeTask(instance: Pick<SweBenchInstance, 'repo' | 'problemStatement'>): string {
  return [
    `Resolve the following issue in the repository ${instance.repo}.`,
    'Change the source so that the issue is fixed. Do not change or add tests.',
    '',
    'Issue:',
    instance.problemStatement,
  ].join('\n');
}

/** Copies the named options and nothing else, whatever the caller's object holds. */
function pickOptions(options: RunOptions | undefined): RunOptions {
  if (options === undefined) return {};
  const { maxVoteIterations, maxQaIterations, stageTimeoutMs, signal, qualityGate } = options;
  return {
    ...(maxVoteIterations !== undefined ? { maxVoteIterations } : {}),
    ...(maxQaIterations !== undefined ? { maxQaIterations } : {}),
    ...(stageTimeoutMs !== undefined ? { stageTimeoutMs } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(qualityGate !== undefined ? { qualityGate } : {}),
  };
}

/**
 * A diff against another commit is not a patch for this instance. It is
 * dropped, the record keeps the commit it was against, and the run's own
 * success and security verdict are not carried over.
 */
function checkBase(outcome: AblationOutcome, baseCommit: string): AblationOutcome {
  const { prediction } = outcome;
  if (outcome.record.patchStatus !== 'changes' || outcome.record.baseSha === baseCommit) return outcome;
  const { securityPassed: _dropped, ...record } = outcome.record;
  return {
    prediction: { ...prediction, model_patch: '' },
    record: {
      ...record,
      patchStatus: 'base_mismatch',
      pipelineSelfReportedCompleted: false,
    },
  };
}

async function removeCheckout(prepared: PreparedInstance): Promise<boolean> {
  try {
    await prepared.dispose();
    return true;
  } catch {
    // A checkout that cannot be removed must not lose a finished run. The record says so.
    return false;
  }
}

/**
 * Resolves with an outcome for every run that finished or failed by itself.
 * Rejects, with no outcome, when the instance is malformed, when the run was
 * aborted through `options.signal`, or when this harness has a bug: none of
 * those is a result for the instance.
 */
export async function runInstance(input: RunInstanceInput): Promise<AblationOutcome> {
  const { instance, prepare, run } = input;
  assertInstance(instance);
  const now = input.now ?? Date.now;
  const options = pickOptions(input.options);
  const started = now();
  const { instanceId, repo, baseCommit } = instance;

  let prepared: PreparedInstance;
  try {
    prepared = await prepare({ instanceId, repo, baseCommit });
  } catch {
    return buildErroredOutcome({
      instanceId,
      arm: { id: input.arm, stubbed: anyStubbedStagesOf(input.arm) },
      durationMs: now() - started,
      stage: 'prepare',
    });
  }

  let outcome: AblationOutcome;
  let removed: boolean;
  try {
    const arm = isOneTaskArmId(input.arm)
      ? buildOneTaskArm(input.arm, prepared.stages, MEASUREMENT_ONLY, { writePaths: input.writePaths ?? [] })
      : buildAblationArm(input.arm, prepared.stages, MEASUREMENT_ONLY);
    let result: DevPipelineResult | undefined;
    try {
      result = await run(composeTask(instance), arm.stages, options);
    } catch (error) {
      // A cancelled run is not a failed instance.
      if (options.signal?.aborted === true) throw error;
      // The error text can carry host paths, so it is not kept.
    }
    const durationMs = now() - started;
    outcome =
      result === undefined
        ? buildErroredOutcome({
            instanceId,
            arm,
            durationMs,
            stage: 'pipeline',
          })
        : checkBase(buildAblationOutcome({ instanceId, arm, result, durationMs }), baseCommit);
  } finally {
    removed = await removeCheckout(prepared);
  }
  return {
    prediction: outcome.prediction,
    record: { ...outcome.record, checkoutRemoved: removed },
  };
}

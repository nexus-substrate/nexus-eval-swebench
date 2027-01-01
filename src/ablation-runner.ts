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
 * pipeline: they are the answer, or a forbidden aid.
 */

import type {
  DevPipelineOptions,
  DevPipelineResult,
  DevPipelineStages,
} from "nexus-agents";

import {
  type AblationOutcome,
  assertInstanceId,
  buildAblationOutcome,
  buildErroredOutcome,
} from "./ablation-record.js";
import { type ArmId, MEASUREMENT_ONLY, buildAblationArm } from "./arms.js";
import type { SweBenchInstance } from "./types.js";

/** The real stages for one instance, bound to its own scratch checkout. */
export interface PreparedInstance {
  readonly stages: DevPipelineStages;
  /** Removes the checkout. Called once, whether the run passed, failed or threw. */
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
  | "maxVoteIterations"
  | "maxQaIterations"
  | "stageTimeoutMs"
  | "signal"
  | "qualityGate"
>;

export interface RunInstanceInput {
  readonly instance: SweBenchInstance;
  readonly arm: ArmId;
  /** Checks out the instance at its base commit and builds the real stages on it. */
  readonly prepare: (instance: SweBenchInstance) => Promise<PreparedInstance>;
  /** `runDevPipeline` in a real run. */
  readonly run: RunPipeline;
  readonly options?: RunOptions;
  /** Clock in milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
}

/** The text the pipeline works from. Only the problem statement goes in. */
export function composeTask(instance: SweBenchInstance): string {
  return [
    `Resolve the following issue in the repository ${instance.repo}.`,
    "Change the source so that the issue is fixed. Do not change or add tests.",
    "",
    "Issue:",
    instance.problemStatement,
  ].join("\n");
}

/**
 * A diff against another commit is not a patch for this instance. It is
 * dropped, and the record keeps the commit it was against.
 */
function checkBase(
  outcome: AblationOutcome,
  baseCommit: string,
): AblationOutcome {
  const { record, prediction } = outcome;
  if (record.patchStatus !== "changes" || record.baseSha === baseCommit)
    return outcome;
  return {
    prediction: { ...prediction, model_patch: "" },
    record: { ...record, patchStatus: "base_mismatch" },
  };
}

export async function runInstance(
  input: RunInstanceInput,
): Promise<AblationOutcome> {
  const { instance, prepare, run, options } = input;
  const now = input.now ?? Date.now;
  const started = now();
  // A bad id is a caller error, so it fails here, before any checkout.
  assertInstanceId(instance.instanceId);
  const identity = {
    instanceId: instance.instanceId,
    arm: { id: input.arm, stubbed: [] },
  };
  let prepared: PreparedInstance | undefined;
  try {
    prepared = await prepare(instance);
    const arm = buildAblationArm(input.arm, prepared.stages, MEASUREMENT_ONLY);
    try {
      const result = await run(composeTask(instance), arm.stages, {
        ...options,
      });
      const outcome = buildAblationOutcome({
        instanceId: instance.instanceId,
        arm,
        result,
        durationMs: now() - started,
      });
      return checkBase(outcome, instance.baseCommit);
    } catch {
      // The error text can carry host paths, so it is not kept.
      return buildErroredOutcome({
        instanceId: instance.instanceId,
        arm,
        durationMs: now() - started,
      });
    }
  } catch {
    return buildErroredOutcome({ ...identity, durationMs: now() - started });
  } finally {
    // A checkout that cannot be removed must not turn a finished run into a lost one.
    await prepared?.dispose().catch(() => undefined);
  }
}

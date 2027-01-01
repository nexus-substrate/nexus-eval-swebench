/**
 * Turns one pipeline result into the two things the ablation keeps for an
 * instance and an arm: the prediction that goes to the SWE-bench evaluation,
 * and a record of what ran.
 *
 * The record does not say whether the instance was resolved. Only the
 * SWE-bench evaluation can say that, and it runs later on the predictions
 * file. A patch that is not empty is not a resolved instance.
 *
 * Model calls and tokens are not in the pipeline result, so the record marks
 * them as unmeasured. It does not put a zero there.
 *
 * Nothing in this module calls a model.
 */

import type { DevPipelineResult } from "nexus-agents";

import type { Arm, ArmId, StubbedStage } from "./arms.js";
import type { SweBenchPrediction } from "./types.js";

/** A value the harness could not measure. Never read it as zero. */
export const UNMEASURED = "unmeasured";
export type Unmeasured = typeof UNMEASURED;

/** What the patch capture reported, or `none` when the run produced no capture. */
export type PatchStatus = "changes" | "no_changes" | "tampered" | "none";

export interface AblationRecord {
  readonly instanceId: string;
  readonly arm: ArmId;
  /** Stages replaced by a stub in this arm. A stubbed stage did not run. */
  readonly stubbed: readonly StubbedStage[];
  /** What the pipeline said about its own run. This is not the SWE-bench verdict. */
  readonly pipelineCompleted: boolean;
  readonly planStatus: "approved" | "empty" | "no_quorum" | "unapproved";
  readonly voteIterations: number | Unmeasured;
  readonly qaIterations: number | Unmeasured;
  readonly securityRan: boolean | Unmeasured;
  /** Present only when the scan ran. */
  readonly securityPassed?: boolean;
  readonly patchStatus: PatchStatus;
  readonly patchBytes: number;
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

export interface RecordInput {
  readonly instanceId: string;
  readonly arm: Pick<Arm, "id" | "stubbed">;
  readonly result: DevPipelineResult;
  readonly durationMs: number;
}

/** The name a prediction carries, so one predictions file per arm is traceable. */
export function armModelName(arm: ArmId): string {
  return `nexus-agents+${arm}`;
}

function patchOf(result: DevPipelineResult): {
  status: PatchStatus;
  diff: string;
} {
  const changes = result.changes;
  if (changes === undefined) return { status: "none", diff: "" };
  // A tampered capture is not trusted as a patch, whatever text it carries.
  if (changes.status !== "changes") return { status: changes.status, diff: "" };
  return { status: "changes", diff: changes.diff };
}

export function buildAblationOutcome(input: RecordInput): AblationOutcome {
  const { instanceId, arm, result, durationMs } = input;
  const patch = patchOf(result);
  const stubbed = [...arm.stubbed];
  const securityRan = result.securityRan ?? UNMEASURED;
  const record: AblationRecord = {
    instanceId,
    arm: arm.id,
    stubbed,
    pipelineCompleted: result.completed,
    planStatus: result.planStatus ?? "approved",
    // A stubbed stage did not run, so its iteration count measures nothing.
    voteIterations: stubbed.includes("vote")
      ? UNMEASURED
      : result.voteIterations,
    qaIterations: stubbed.includes("qaReview")
      ? UNMEASURED
      : result.qaIterations,
    securityRan,
    ...(securityRan === true ? { securityPassed: result.securityPassed } : {}),
    patchStatus: patch.status,
    patchBytes: Buffer.byteLength(patch.diff, "utf8"),
    modelCalls: UNMEASURED,
    tokens: UNMEASURED,
    resolved: UNMEASURED,
    durationMs,
  };
  return {
    prediction: {
      instance_id: instanceId,
      model_name_or_path: armModelName(arm.id),
      model_patch: patch.diff,
    },
    record,
  };
}

/** One JSON object per line, the shape the SWE-bench evaluation reads. */
export function toPredictionsJsonl(
  outcomes: readonly AblationOutcome[],
): string {
  return outcomes.map((o) => `${JSON.stringify(o.prediction)}\n`).join("");
}

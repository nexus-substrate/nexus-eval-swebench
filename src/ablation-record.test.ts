import type { DevPipelineResult } from "nexus-agents";
import { describe, expect, it } from "vitest";

import {
  UNMEASURED,
  armModelName,
  buildAblationOutcome,
  toPredictionsJsonl,
} from "./ablation-record.js";

function result(over: Partial<DevPipelineResult> = {}): DevPipelineResult {
  return {
    completed: true,
    plan: "plan",
    tasks: [],
    voteIterations: 2,
    qaIterations: 3,
    securityPassed: true,
    securityRan: true,
    ...over,
  } as DevPipelineResult;
}

function changes(
  status: "changes" | "no_changes" | "tampered",
  diff: string,
): DevPipelineResult["changes"] {
  return { status, diff, empty: diff === "" } as DevPipelineResult["changes"];
}

const FULL = { id: "full", stubbed: [] } as const;

describe("buildAblationOutcome", () => {
  it("carries the captured diff as the prediction patch, named for the arm", () => {
    const out = buildAblationOutcome({
      instanceId: "django__django-1",
      arm: FULL,
      result: result({ changes: changes("changes", "diff --git a/x b/x\n") }),
      durationMs: 12,
    });
    expect(out.prediction).toEqual({
      instance_id: "django__django-1",
      model_name_or_path: "nexus-agents+full",
      model_patch: "diff --git a/x b/x\n",
    });
    expect(out.record.patchStatus).toBe("changes");
    expect(out.record.patchBytes).toBe(19);
    expect(out.record.durationMs).toBe(12);
  });

  it("never claims an instance is resolved, even when the pipeline completed with a patch", () => {
    const out = buildAblationOutcome({
      instanceId: "i",
      arm: FULL,
      result: result({ changes: changes("changes", "diff") }),
      durationMs: 1,
    });
    expect(out.record.pipelineCompleted).toBe(true);
    expect(out.record.resolved).toBe(UNMEASURED);
  });

  it("reports model calls and tokens as unmeasured, not zero", () => {
    const out = buildAblationOutcome({
      instanceId: "i",
      arm: FULL,
      result: result(),
      durationMs: 1,
    });
    expect(out.record.modelCalls).toBe(UNMEASURED);
    expect(out.record.tokens).toBe(UNMEASURED);
  });

  it("gives an empty patch and status none when the run captured nothing", () => {
    const out = buildAblationOutcome({
      instanceId: "i",
      arm: FULL,
      result: result(),
      durationMs: 1,
    });
    expect(out.prediction.model_patch).toBe("");
    expect(out.record.patchStatus).toBe("none");
    expect(out.record.patchBytes).toBe(0);
  });

  it("does not pass on the text of a tampered capture", () => {
    const out = buildAblationOutcome({
      instanceId: "i",
      arm: FULL,
      result: result({
        changes: changes("tampered", "diff that must not be used"),
      }),
      durationMs: 1,
    });
    expect(out.prediction.model_patch).toBe("");
    expect(out.record.patchStatus).toBe("tampered");
  });

  it("marks the iteration count of a stubbed stage as unmeasured and lists the stub", () => {
    const vote = buildAblationOutcome({
      instanceId: "i",
      arm: { id: "minus-vote", stubbed: ["vote"] },
      result: result(),
      durationMs: 1,
    });
    expect(vote.record.stubbed).toEqual(["vote"]);
    expect(vote.record.voteIterations).toBe(UNMEASURED);
    expect(vote.record.qaIterations).toBe(3);

    const qa = buildAblationOutcome({
      instanceId: "i",
      arm: { id: "minus-qa", stubbed: ["qaReview"] },
      result: result(),
      durationMs: 1,
    });
    expect(qa.record.qaIterations).toBe(UNMEASURED);
    expect(qa.record.voteIterations).toBe(2);
  });

  it("reports a security verdict only when the scan ran", () => {
    const ran = buildAblationOutcome({
      instanceId: "i",
      arm: FULL,
      result: result({ securityRan: true, securityPassed: false }),
      durationMs: 1,
    });
    expect(ran.record.securityRan).toBe(true);
    expect(ran.record.securityPassed).toBe(false);

    const skipped = buildAblationOutcome({
      instanceId: "i",
      arm: FULL,
      result: result({ securityRan: false, securityPassed: false }),
      durationMs: 1,
    });
    expect(skipped.record.securityRan).toBe(false);
    expect("securityPassed" in skipped.record).toBe(false);

    const absent = buildAblationOutcome({
      instanceId: "i",
      arm: FULL,
      result: result({ securityRan: undefined, securityPassed: false }),
      durationMs: 1,
    });
    expect(absent.record.securityRan).toBe(UNMEASURED);
    expect("securityPassed" in absent.record).toBe(false);
  });

  it("records a plan that never got approved", () => {
    const out = buildAblationOutcome({
      instanceId: "i",
      arm: FULL,
      result: result({ completed: false, planStatus: "no_quorum" }),
      durationMs: 1,
    });
    expect(out.record.planStatus).toBe("no_quorum");
    expect(out.record.pipelineCompleted).toBe(false);
  });
});

describe("toPredictionsJsonl", () => {
  it("writes one prediction per line and nothing for an empty list", () => {
    const a = buildAblationOutcome({
      instanceId: "a",
      arm: FULL,
      result: result({ changes: changes("changes", "line1\nline2\n") }),
      durationMs: 1,
    });
    const b = buildAblationOutcome({
      instanceId: "b",
      arm: FULL,
      result: result(),
      durationMs: 1,
    });
    const text = toPredictionsJsonl([a, b]);
    const lines = text.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe("");
    expect(JSON.parse(lines[0] ?? "")).toEqual(a.prediction);
    expect(JSON.parse(lines[1] ?? "")).toEqual(b.prediction);
    expect(toPredictionsJsonl([])).toBe("");
  });
});

describe("armModelName", () => {
  it("names each arm distinctly", () => {
    expect(armModelName("minus-qa")).toBe("nexus-agents+minus-qa");
  });
});

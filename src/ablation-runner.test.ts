import type { DevPipelineResult, DevPipelineStages } from "nexus-agents";
import { describe, expect, it, vi } from "vitest";

import { UNMEASURED } from "./ablation-record.js";
import {
  type PreparedInstance,
  type RunPipeline,
  composeTask,
  runInstance,
} from "./ablation-runner.js";
import type { SweBenchInstance } from "./types.js";

const INSTANCE: SweBenchInstance = {
  instanceId: "django__django-1",
  repo: "django/django",
  baseCommit: "base123",
  problemStatement: "The widget crashes on empty input.",
  testPatch: "TEST-PATCH-SECRET",
  patch: "REFERENCE-PATCH-SECRET",
  hintsText: "HINT-SECRET",
  failToPass: ["FAIL-TO-PASS-SECRET"],
  passToPass: ["PASS-TO-PASS-SECRET"],
};

function stages(): DevPipelineStages {
  const set = {
    research: vi.fn(() =>
      Promise.resolve({ text: "real research", metadata: {} }),
    ),
    plan: vi.fn(() => Promise.resolve("plan")),
    vote: vi.fn(() =>
      Promise.resolve({ kind: "rejected", feedback: "real vote" }),
    ),
    decompose: vi.fn(() => Promise.resolve([])),
    implement: vi.fn(() => Promise.resolve("patch")),
    qaReview: vi.fn(() =>
      Promise.resolve({
        verdict: "reject",
        feedback: "real review",
        issues: [],
      }),
    ),
    securityScan: vi.fn(() => Promise.resolve({ passed: true, feedback: "" })),
  };
  return set as unknown as DevPipelineStages;
}

function result(over: Partial<DevPipelineResult> = {}): DevPipelineResult {
  return {
    completed: true,
    plan: "plan",
    tasks: [],
    voteIterations: 1,
    qaIterations: 1,
    securityPassed: true,
    securityRan: true,
    ...over,
  };
}

function captured(
  diff: string,
  baseSha: string,
): NonNullable<DevPipelineResult["changes"]> {
  return {
    status: "changes",
    diff,
    empty: false,
    baseSha,
    worktreePath: "/host/scratch",
    worktreeRemoved: true,
    dependencies: { status: "none" },
    isolation: { mode: "os-sandbox" },
  };
}

function harness(run: RunPipeline, real = stages()) {
  const dispose = vi.fn(() => Promise.resolve());
  const prepare = vi.fn((): Promise<PreparedInstance> =>
    Promise.resolve({ stages: real, dispose }),
  );
  const ticks = [1000, 1250];
  const now = (): number => ticks.shift() ?? 9999;
  return { prepare, dispose, now, run, real };
}

describe("composeTask", () => {
  it("gives the problem statement and never the answer, the tests or the hints", () => {
    const task = composeTask(INSTANCE);
    expect(task).toContain("The widget crashes on empty input.");
    expect(task).toContain("django/django");
    expect(task).not.toMatch(/SECRET/);
  });
});

describe("runInstance", () => {
  it("runs the arm on the prepared stages and returns the prediction and record", async () => {
    const run = vi.fn<RunPipeline>(() =>
      Promise.resolve(result({ changes: captured("diff\n", "base123") })),
    );
    const h = harness(run);
    const out = await runInstance({ instance: INSTANCE, arm: "full", ...h });
    expect(out.prediction).toEqual({
      instance_id: "django__django-1",
      model_name_or_path: "nexus-agents+full",
      model_patch: "diff\n",
    });
    expect(out.record.patchStatus).toBe("changes");
    expect(out.record.durationMs).toBe(250);
    expect(out.record.resolved).toBe(UNMEASURED);
    expect(h.prepare).toHaveBeenCalledWith(INSTANCE);
    expect(h.dispose).toHaveBeenCalledTimes(1);
  });

  it("hands the pipeline a task with no answer in it", async () => {
    const run = vi.fn<RunPipeline>(() => Promise.resolve(result()));
    await runInstance({ instance: INSTANCE, arm: "full", ...harness(run) });
    const [task] = run.mock.calls[0] ?? [];
    expect(task).toBe(composeTask(INSTANCE));
    expect(JSON.stringify(run.mock.calls[0]?.[2])).not.toMatch(/SECRET/);
  });

  it("passes the stubbed stage set of the arm, not the real one", async () => {
    const run = vi.fn<RunPipeline>(async (_task, set) => {
      const vote = await set.vote("plan", "research");
      return result({ plan: vote.kind });
    });
    const h = harness(run);
    const out = await runInstance({
      instance: INSTANCE,
      arm: "minus-vote",
      ...h,
    });
    expect(run.mock.calls[0]?.[1]).not.toBe(h.real);
    expect(out.record.stubbed).toEqual(["vote"]);
    expect(out.record.planStatus).toBe("stubbed");
    expect(h.real.vote).not.toHaveBeenCalled();
  });

  it("passes only the allowed options through", async () => {
    const run = vi.fn<RunPipeline>(() => Promise.resolve(result()));
    const signal = new AbortController().signal;
    await runInstance({
      instance: INSTANCE,
      arm: "full",
      ...harness(run),
      options: { maxQaIterations: 2, stageTimeoutMs: 5, signal },
    });
    expect(run.mock.calls[0]?.[2]).toEqual({
      maxQaIterations: 2,
      stageTimeoutMs: 5,
      signal,
    });
  });

  it("drops a patch made against another commit and says so", async () => {
    const run = vi.fn<RunPipeline>(() =>
      Promise.resolve(result({ changes: captured("diff\n", "other999") })),
    );
    const out = await runInstance({
      instance: INSTANCE,
      arm: "full",
      ...harness(run),
    });
    expect(out.prediction.model_patch).toBe("");
    expect(out.record.patchStatus).toBe("base_mismatch");
    expect(out.record.baseSha).toBe("other999");
  });

  it("records a pipeline that throws, keeps the stub list and still removes the checkout", async () => {
    const run = vi.fn<RunPipeline>(() =>
      Promise.reject(new Error("boom at /host/path")),
    );
    const h = harness(run);
    const out = await runInstance({
      instance: INSTANCE,
      arm: "minus-qa",
      ...h,
    });
    expect(out.record.pipelineThrew).toBe(true);
    expect(out.record.patchStatus).toBe("error");
    expect(out.record.stubbed).toEqual(["qaReview"]);
    expect(out.record.durationMs).toBe(250);
    expect(out.prediction.model_patch).toBe("");
    expect(JSON.stringify(out)).not.toContain("/host");
    expect(h.dispose).toHaveBeenCalledTimes(1);
  });

  it("records a checkout that cannot be prepared without running anything", async () => {
    const run = vi.fn<RunPipeline>(() => Promise.resolve(result()));
    const prepare = vi.fn(() => Promise.reject(new Error("clone failed")));
    const out = await runInstance({
      instance: INSTANCE,
      arm: "full",
      prepare,
      run,
    });
    expect(out.record.pipelineThrew).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it("keeps the outcome when the checkout cannot be removed", async () => {
    const run = vi.fn<RunPipeline>(() =>
      Promise.resolve(result({ changes: captured("diff\n", "base123") })),
    );
    const dispose = vi.fn(() => Promise.reject(new Error("busy")));
    const prepare = (): Promise<PreparedInstance> =>
      Promise.resolve({ stages: stages(), dispose });
    const out = await runInstance({
      instance: INSTANCE,
      arm: "full",
      prepare,
      run,
    });
    expect(out.record.patchStatus).toBe("changes");
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("refuses a bad instance id before preparing anything", async () => {
    const run = vi.fn<RunPipeline>(() => Promise.resolve(result()));
    const h = harness(run);
    await expect(
      runInstance({
        instance: { ...INSTANCE, instanceId: "../x" },
        arm: "full",
        ...h,
      }),
    ).rejects.toThrow(/instance id/);
    expect(h.prepare).not.toHaveBeenCalled();
  });
});

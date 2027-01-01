import type { DevPipelineResult } from 'nexus-agents';
import { describe, expect, it } from 'vitest';

import {
  MAX_PATCH_BYTES,
  UNMEASURED,
  armModelName,
  buildAblationOutcome,
  buildErroredOutcome,
  planStatusUnderArm,
  toPredictionsJsonl,
  toRecordsJsonl,
} from './ablation-record.js';

type Changes = NonNullable<DevPipelineResult['changes']>;
type Task = DevPipelineResult['tasks'][number];

function result(over: Partial<DevPipelineResult> = {}): DevPipelineResult {
  return {
    completed: true,
    plan: 'plan',
    tasks: [],
    voteIterations: 2,
    qaIterations: 3,
    securityPassed: true,
    securityRan: true,
    ...over,
  };
}

function changes(status: Changes['status'], diff: string): Changes {
  return {
    status,
    diff,
    empty: diff === '',
    baseSha: 'abc123',
    worktreePath: '/host/secret/scratch',
    worktreeRemoved: true,
    dependencies: {
      status: 'failed',
      manager: 'npm',
      reason: 'reason with /host/path',
    },
    isolation: { mode: 'best-effort', reason: 'no sandbox at /host/bin' },
  };
}

function task(status: Task['status']): Task {
  return {
    id: status,
    title: 't',
    description: 'd',
    assignedTo: 'code' as Task['assignedTo'],
    status,
  };
}

const FULL = { id: 'full', stubbed: [] } as const;
const MINUS_VOTE = { id: 'minus-vote', stubbed: ['vote'] } as const;
const MINUS_QA = { id: 'minus-qa', stubbed: ['qaReview'] } as const;

function build(
  over: Partial<DevPipelineResult> = {},
  arm: Parameters<typeof buildAblationOutcome>[0]['arm'] = FULL,
) {
  return buildAblationOutcome({
    instanceId: 'django__django-1',
    arm,
    result: result(over),
    durationMs: 12,
  });
}

describe('buildAblationOutcome', () => {
  it('carries the captured diff as the prediction patch, named for the arm', () => {
    const out = build({ changes: changes('changes', 'diff --git a/x b/x\n') });
    expect(out.prediction).toEqual({
      instance_id: 'django__django-1',
      model_name_or_path: 'nexus-agents+full',
      model_patch: 'diff --git a/x b/x\n',
    });
    expect(out.record.patchStatus).toBe('changes');
    expect(out.record.durationMs).toBe(12);
    expect(out.record.pipelineThrew).toBe(false);
  });

  it('counts patch size in bytes, not characters', () => {
    expect(build({ changes: changes('changes', 'é€') }).record.patchBytes).toBe(5);
  });

  it('never claims an instance is resolved, even when the pipeline completed with a patch', () => {
    const out = build({ changes: changes('changes', 'diff') });
    expect(out.record.pipelineSelfReportedCompleted).toBe(true);
    expect(out.record.resolved).toBe(UNMEASURED);
  });

  it('reports model calls and tokens as unmeasured, not zero', () => {
    const out = build();
    expect(out.record.modelCalls).toBe(UNMEASURED);
    expect(out.record.tokens).toBe(UNMEASURED);
  });

  it('gives an empty patch and unmeasured provenance when the run captured nothing', () => {
    const out = build();
    expect(out.prediction.model_patch).toBe('');
    expect(out.record.patchStatus).toBe('none');
    expect(out.record.patchBytes).toBe(0);
    expect(out.record.baseSha).toBe(UNMEASURED);
    expect(out.record.isolationMode).toBe(UNMEASURED);
    expect(out.record.dependencies).toBe(UNMEASURED);
    expect(out.record.acceptanceBinding).toBe(UNMEASURED);
  });

  it('keeps the base commit, isolation mode and dependency status, and no host detail', () => {
    const out = build({
      changes: changes('changes', 'diff'),
      warnings: ['ran scripts in /host/dir'],
      securityNote: 'note with /host/path',
    });
    expect(out.record.baseSha).toBe('abc123');
    expect(out.record.isolationMode).toBe('best-effort');
    expect(out.record.dependencies).toBe('failed');
    expect(out.record.warningCount).toBe(1);
    expect(JSON.stringify(out)).not.toContain('/host');
  });

  it('does not pass on the text of a tampered capture, or the success the run reported', () => {
    const out = build({
      changes: changes('tampered', 'diff that must not be used'),
    });
    expect(out.prediction.model_patch).toBe('');
    expect(out.record.patchStatus).toBe('tampered');
    expect(out.record.patchBytes).toBe(0);
    expect(out.record.pipelineSelfReportedCompleted).toBe(false);
    expect('securityPassed' in out.record).toBe(false);
  });

  it('drops an oversize patch whole and records its true size', () => {
    const atLimit = build({
      changes: changes('changes', 'a'.repeat(MAX_PATCH_BYTES)),
    });
    expect(atLimit.record.patchStatus).toBe('changes');
    const over = build({
      changes: changes('changes', 'a'.repeat(MAX_PATCH_BYTES + 1)),
    });
    expect(over.record.patchStatus).toBe('oversize');
    expect(over.record.patchBytes).toBe(MAX_PATCH_BYTES + 1);
    expect(over.prediction.model_patch).toBe('');
  });

  it('marks the iteration count of a stubbed stage as unmeasured and lists the stub', () => {
    const vote = build({}, MINUS_VOTE);
    expect(vote.record.stubbed).toEqual(['vote']);
    expect(vote.record.voteIterations).toBe(UNMEASURED);
    expect(vote.record.qaIterations).toBe(3);

    const qa = build({}, MINUS_QA);
    expect(qa.record.qaIterations).toBe(UNMEASURED);
    expect(qa.record.voteIterations).toBe(2);
  });

  describe('plan status', () => {
    it('is approved only when a real vote ran and the pipeline reported no failure', () => {
      expect(build().record.planStatus).toBe('approved');
    });

    it('is stubbed, never approved, when the vote was stubbed', () => {
      expect(build({}, MINUS_VOTE).record.planStatus).toBe('stubbed');
    });

    it('passes on a failure the pipeline reported, in any arm', () => {
      expect(build({ completed: false, planStatus: 'no_quorum' }).record.planStatus).toBe('no_quorum');
      expect(build({ planStatus: 'empty' }, MINUS_VOTE).record.planStatus).toBe('empty');
      expect(build({ planStatus: 'unapproved' }).record.planStatus).toBe('unapproved');
    });

    it('is unmeasured when the result shows no vote round or no plan', () => {
      expect(build({ voteIterations: 0 }).record.planStatus).toBe(UNMEASURED);
      expect(build({ plan: '' }).record.planStatus).toBe(UNMEASURED);
    });
  });

  it('counts tasks by status', () => {
    const out = build({
      tasks: [task('done'), task('done'), task('rejected')],
    });
    expect(out.record.taskCounts).toEqual({
      pending: 0,
      in_progress: 0,
      review: 0,
      done: 2,
      rejected: 1,
    });
  });

  it('reports a security verdict only when the scan ran', () => {
    const ran = build({ securityRan: true, securityPassed: false });
    expect(ran.record.securityRan).toBe(true);
    expect(ran.record.securityPassed).toBe(false);

    const skipped = build({ securityRan: false, securityPassed: false });
    expect(skipped.record.securityRan).toBe(false);
    expect('securityPassed' in skipped.record).toBe(false);

    const { securityRan: _omitted, ...withoutRan } = result({
      securityPassed: true,
    });
    const absent = buildAblationOutcome({
      instanceId: 'i',
      arm: FULL,
      result: withoutRan,
      durationMs: 1,
    });
    expect(absent.record.securityRan).toBe(UNMEASURED);
    expect('securityPassed' in absent.record).toBe(false);
  });

  it.each(['', '.hidden', '../x', 'a/b', 'a b', 'a\nb'])('refuses the instance id %j', (id) => {
    expect(() =>
      buildAblationOutcome({
        instanceId: id,
        arm: FULL,
        result: result(),
        durationMs: 1,
      }),
    ).toThrow(/instance id/);
  });
});

describe('buildErroredOutcome', () => {
  it('gives an empty prediction and measures nothing', () => {
    const out = buildErroredOutcome({
      instanceId: 'sympy__sympy-2',
      arm: MINUS_QA,
      durationMs: 7,
    });
    expect(out.prediction).toEqual({
      instance_id: 'sympy__sympy-2',
      model_name_or_path: 'nexus-agents+minus-qa',
      model_patch: '',
    });
    expect(out.record).toMatchObject({
      pipelineThrew: true,
      patchStatus: 'error',
      pipelineSelfReportedCompleted: UNMEASURED,
      planStatus: UNMEASURED,
      taskCounts: UNMEASURED,
      securityRan: UNMEASURED,
      resolved: UNMEASURED,
      stubbed: ['qaReview'],
      durationMs: 7,
    });
  });

  it('checks the instance id too', () => {
    expect(() => buildErroredOutcome({ instanceId: '../x', arm: FULL, durationMs: 1 })).toThrow(
      /instance id/,
    );
  });
});

describe('jsonl writers', () => {
  it('writes one prediction per line and nothing for an empty list', () => {
    const a = build({ changes: changes('changes', 'line1\nline2\n') });
    const b = buildErroredOutcome({
      instanceId: 'b',
      arm: FULL,
      durationMs: 1,
    });
    const lines = toPredictionsJsonl([a, b]).split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('');
    expect(JSON.parse(lines[0] ?? '')).toEqual(a.prediction);
    expect(JSON.parse(lines[1] ?? '')).toEqual(b.prediction);
    expect(toPredictionsJsonl([])).toBe('');
  });

  it('escapes characters that some readers treat as line breaks, and round-trips them', () => {
    const diff = 'a\u2028b\u2029c\u0085d\n';
    const out = build({ changes: changes('changes', diff) });
    const text = toPredictionsJsonl([out]);
    expect(text).not.toMatch(/[\u0085\u2028\u2029]/);
    expect(text.endsWith('\n')).toBe(true);
    expect((JSON.parse(text) as { model_patch: string }).model_patch).toBe(diff);
  });

  it('writes records in the same order as predictions', () => {
    const a = build();
    const b = buildErroredOutcome({
      instanceId: 'b',
      arm: FULL,
      durationMs: 1,
    });
    const lines = toRecordsJsonl([a, b]).split('\n');
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0] ?? '')).toEqual(a.record);
    expect(JSON.parse(lines[1] ?? '')).toEqual(b.record);
  });
});

describe('write scope and one-task arms in a record', () => {
  const oneTask = {
    id: 'single-shot',
    stubbed: ['research', 'plan', 'vote', 'decompose', 'qaReview'],
  } as const;

  it('is unmeasured unless the side that gave the paths says what it gave', () => {
    const plain = buildAblationOutcome({
      instanceId: 'a__a-1',
      arm: { id: 'full', stubbed: [] },
      result: result(),
      durationMs: 1,
    });
    expect(plain.record.writeScope).toBe(UNMEASURED);
    expect(
      buildErroredOutcome({ instanceId: 'a__a-1', arm: { id: 'full', stubbed: [] }, durationMs: 1 }).record
        .writeScope,
    ).toBe(UNMEASURED);
  });

  it('carries the write scope, every stub and the arm name of a one-task arm', () => {
    const scope = { paths: 7, leftOut: 2 };
    const ran = buildAblationOutcome({
      instanceId: 'a__a-1',
      arm: oneTask,
      result: result(),
      durationMs: 1,
      writeScope: scope,
    });
    expect(ran.record.writeScope).toEqual(scope);
    expect(ran.record.arm).toBe('single-shot');
    expect(ran.record.stubbed).toEqual(['research', 'plan', 'vote', 'decompose', 'qaReview']);
    expect(ran.record.planStatus).toBe('stubbed');
    expect(ran.record.voteIterations).toBe(UNMEASURED);
    expect(ran.record.qaIterations).toBe(UNMEASURED);
    expect(ran.prediction.model_name_or_path).toBe('nexus-agents+single-shot');
    const failed = buildErroredOutcome({
      instanceId: 'a__a-1',
      arm: oneTask,
      durationMs: 1,
      stage: 'refused',
      refusedFor: 'no_write_path',
      writeScope: scope,
    });
    expect(failed.record.writeScope).toEqual(scope);
    expect(failed.record.stubbed).toEqual(oneTask.stubbed);
  });
});

describe('what a record says regardless of its caller', () => {
  it('takes the stub list from the arm name, not from the list passed beside it', () => {
    const lying = { id: 'single-shot', stubbed: [] } as const;
    const out = buildAblationOutcome({ instanceId: 'a__a-1', arm: lying, result: result(), durationMs: 1 });
    expect(out.record.stubbed).toEqual(['research', 'plan', 'vote', 'decompose', 'qaReview']);
    expect(buildErroredOutcome({ instanceId: 'a__a-1', arm: lying, durationMs: 1 }).record.stubbed).toEqual(
      out.record.stubbed,
    );
    const extra = { id: 'full', stubbed: ['vote'] } as const;
    expect(
      buildAblationOutcome({ instanceId: 'a__a-1', arm: extra, result: result(), durationMs: 1 }).record
        .stubbed,
    ).toEqual([]);
  });

  it('does not record an approval the stubbed vote gave', () => {
    const arm = { id: 'single-shot', stubbed: [] } as const;
    const out = buildAblationOutcome({
      instanceId: 'a__a-1',
      arm,
      result: result({ planStatus: 'approved' as never }),
      durationMs: 1,
    });
    expect(out.record.planStatus).toBe('stubbed');
  });

  it('refuses an arm name that is not an arm, and a write scope that is not two counts', () => {
    for (const id of ['constructor', '__proto__', 'toString', 'nope']) {
      const arm = { id: id as 'full', stubbed: [] };
      expect(
        () => buildAblationOutcome({ instanceId: 'a__a-1', arm, result: result(), durationMs: 1 }),
        id,
      ).toThrow();
      expect(() => buildErroredOutcome({ instanceId: 'a__a-1', arm, durationMs: 1 }), id).toThrow();
    }
    const arm = { id: 'full', stubbed: [] } as const;
    for (const bad of [
      { paths: -1, leftOut: 0 },
      { paths: 0.5, leftOut: 0 },
      { paths: 1 },
      { paths: '1', leftOut: 0 },
    ]) {
      expect(() =>
        buildErroredOutcome({ instanceId: 'a__a-1', arm, durationMs: 1, writeScope: bad as never }),
      ).toThrow(/two counts/);
    }
  });

  it('holds the plan status to the arm', () => {
    expect(planStatusUnderArm('approved', true)).toBe('stubbed');
    expect(planStatusUnderArm('stubbed', true)).toBe('stubbed');
    expect(planStatusUnderArm('empty', true)).toBe('empty');
    expect(planStatusUnderArm('unapproved', true)).toBe(UNMEASURED);
    expect(planStatusUnderArm('no_quorum', true)).toBe(UNMEASURED);
    expect(planStatusUnderArm(UNMEASURED, true)).toBe(UNMEASURED);
    expect(planStatusUnderArm('stubbed', false)).toBe(UNMEASURED);
    for (const status of ['approved', 'empty', 'unapproved', 'no_quorum', UNMEASURED] as const) {
      expect(planStatusUnderArm(status, false)).toBe(status);
    }
  });
});

describe('the reason for a refusal', () => {
  const arm = { id: 'full', stubbed: [] } as const;
  const base = { instanceId: 'a__a-1', arm, durationMs: 1 };

  it('is recorded for a refused run and is unmeasured for every other', () => {
    expect(
      buildErroredOutcome({ ...base, stage: 'refused', refusedFor: 'agent_settings' }).record.refusedFor,
    ).toBe('agent_settings');
    expect(buildErroredOutcome({ ...base, stage: 'timeout' }).record.refusedFor).toBe(UNMEASURED);
    expect(buildErroredOutcome(base).record.refusedFor).toBe(UNMEASURED);
    expect(buildAblationOutcome({ ...base, result: result() }).record.refusedFor).toBe(UNMEASURED);
  });

  it('must be given with a refusal, from the list, and with nothing else', () => {
    expect(() => buildErroredOutcome({ ...base, stage: 'refused' })).toThrow(/needs a reason/);
    expect(() => buildErroredOutcome({ ...base, stage: 'refused', refusedFor: 'because' as never })).toThrow(
      /needs a reason/,
    );
    expect(() => buildErroredOutcome({ ...base, stage: 'timeout', refusedFor: 'agent_settings' })).toThrow(
      /only a refused run/,
    );
    expect(() => buildErroredOutcome({ ...base, refusedFor: 'agent_settings' })).toThrow(
      /only a refused run/,
    );
  });
});

describe('armModelName', () => {
  it('names each arm distinctly', () => {
    expect(armModelName('minus-qa')).toBe('nexus-agents+minus-qa');
  });
});

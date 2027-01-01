import type { AgentExecutorConfig, DevPipelineResult, DevPipelineStages } from 'nexus-agents';
import { describe, expect, it, vi } from 'vitest';

import { parseJob, runJob } from './ablation-child.js';
import type { RunPipeline } from './ablation-runner.js';

const BASE = 'a'.repeat(40);
const JOB = {
  instanceId: 'django__django-1',
  repo: 'django/django',
  baseCommit: BASE,
  problemStatement: 'It crashes.',
  arm: 'minus-vote',
};

const STAGES = {
  vote: () => Promise.resolve({ kind: 'rejected', feedback: 'real vote' }),
} as unknown as DevPipelineStages;

function result(): DevPipelineResult {
  return {
    completed: true,
    plan: 'plan',
    tasks: [],
    voteIterations: 1,
    qaIterations: 1,
    securityPassed: true,
    securityRan: true,
  };
}

describe('parseJob', () => {
  it('reads a job and drops fields it does not know', () => {
    const job = parseJob({ ...JOB, patch: 'ANSWER', testPatch: 'ANSWER', hintsText: 'ANSWER' });
    expect(job).toEqual(JOB);
    expect(JSON.stringify(job)).not.toContain('ANSWER');
  });

  it('takes write paths for a one-task arm, and only for one', () => {
    const job = parseJob({ ...JOB, arm: 'single-shot', writePaths: ['src', 'README.md'] });
    expect(job.arm).toBe('single-shot');
    expect(job.writePaths).toEqual(['src', 'README.md']);
    expect(() => parseJob({ ...JOB, arm: 'single-shot' })).toThrow(/needs write paths/);
    expect(() => parseJob({ ...JOB, writePaths: ['src'] })).toThrow(/no other arm takes them/);
    expect(() => parseJob({ ...JOB, arm: 'single-shot', writePaths: 'src' })).toThrow(/list of names/);
    expect(() => parseJob({ ...JOB, arm: 'single-shot', writePaths: ['src', 1] })).toThrow(/list of names/);
    expect('writePaths' in parseJob(JOB)).toBe(false);
  });

  it('keeps only the stage settings a caller may choose', () => {
    const job = parseJob({
      ...JOB,
      stageSettings: { quickMode: true, simulateVotes: true, scanTarget: '/x' },
    });
    expect(job.stageSettings).toEqual({ quickMode: true });
  });

  it.each([
    [null, /object/],
    [[], /object/],
    [{ ...JOB, instanceId: 1 }, /instanceId/],
    [{ ...JOB, problemStatement: undefined }, /problem statement/],
    [{ ...JOB, arm: 'minus-security' }, /unknown arm/],
  ])('refuses %j', (value, message) => {
    expect(() => parseJob(value)).toThrow(message);
  });
});

describe('runJob', () => {
  it('hands a one-task arm the write paths of its job', async () => {
    const run = vi.fn<RunPipeline>(async (task, set) => {
      const tasks = await set.decompose(await set.plan(task, ''));
      return { ...result(), tasks: tasks.map((t) => ({ ...t, status: 'done' as const })) };
    });
    const out = await runJob(parseJob({ ...JOB, arm: 'single-shot', writePaths: ['src', 'a.py'] }), {
      buildStages: () => STAGES,
      run,
      directory: '/work/checkout',
    });
    const made = await (run.mock.calls[0]?.[1] as DevPipelineStages).decompose('x');
    expect(made[0]?.writeTargets).toEqual({ kind: 'workspace-relative', paths: ['src', 'a.py'] });
    expect(out.record.arm).toBe('single-shot');
  });

  it('builds the stages on the given directory and runs the arm there', async () => {
    const buildStages = vi.fn((_config: AgentExecutorConfig) => STAGES);
    const run = vi.fn<RunPipeline>(() => Promise.resolve(result()));
    const out = await runJob(parseJob({ ...JOB, stageSettings: { quickMode: true } }), {
      buildStages,
      run,
      directory: '/work/checkout',
    });
    expect(buildStages).toHaveBeenCalledWith({ quickMode: true, scanTarget: '/work/checkout' });
    expect(out.record.arm).toBe('minus-vote');
    expect(out.record.stubbed).toEqual(['vote']);
    expect(out.prediction.instance_id).toBe('django__django-1');
    expect(run.mock.calls[0]?.[0]).toContain('It crashes.');
    expect(run.mock.calls[0]?.[1]).not.toBe(STAGES);
  });

  it('passes the run options from the job', async () => {
    const run = vi.fn<RunPipeline>(() => Promise.resolve(result()));
    await runJob(parseJob({ ...JOB, options: { maxQaIterations: 2, sessionId: 's' } }), {
      buildStages: () => STAGES,
      run,
      directory: '/work/checkout',
    });
    expect(run.mock.calls[0]?.[2]).toEqual({ maxQaIterations: 2 });
  });

  it('records stages that cannot be built as a failed prepare', async () => {
    const out = await runJob(parseJob(JOB), {
      buildStages: () => {
        throw new Error('no adapters');
      },
      run: vi.fn<RunPipeline>(),
      directory: '/work/checkout',
    });
    expect(out.record.errorStage).toBe('prepare');
  });
});

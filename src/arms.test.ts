/**
 * Tests for the ablation arms. Every stage here is a fake: no model is called.
 */

import { describe, expect, it, vi } from 'vitest';
import type { DevPipelineStages, PipelineTask } from 'nexus-agents';
import { ARM_IDS, MEASUREMENT_ONLY, buildAblationArm, isArmId, stubbedStagesOf } from './arms.js';

const buildArm = (id: Parameters<typeof buildAblationArm>[0], real: DevPipelineStages) =>
  buildAblationArm(id, real, MEASUREMENT_ONLY);

const TASK: PipelineTask = {
  id: 't1',
  title: 'Fix it',
  description: 'Fix the bug',
} as PipelineTask;

/** A fake stage set whose `withWorkspace` and `withAcceptance` rebuild every stage, as the real one does. */
function fakeStages(label = 'real'): DevPipelineStages {
  const make = (tag: string): DevPipelineStages => ({
    research: vi.fn(() =>
      Promise.resolve({
        text: `${tag} research`,
        metadata: {
          discoveredItems: [],
          recommendations: [],
          qualitySignals: { totalFound: 1, newItems: 1, alreadyInRegistry: 0 },
        },
      }),
    ),
    plan: vi.fn(() => Promise.resolve(`${tag} plan`)),
    vote: vi.fn(() =>
      Promise.resolve({
        kind: 'rejected' as const,
        feedback: `${tag} no`,
        approvalPercentage: 0,
      }),
    ),
    decompose: vi.fn(() => Promise.resolve([TASK])),
    implement: vi.fn(() => Promise.resolve(`${tag} patch`)),
    qaReview: vi.fn(() =>
      Promise.resolve({
        verdict: 'reject' as const,
        feedback: `${tag} bad`,
        issues: ['x'],
      }),
    ),
    securityScan: vi.fn(() => Promise.resolve({ passed: true, feedback: '' })),
    qualityGate: vi.fn(() => Promise.resolve({ passed: true, feedback: '' })),
    withWorkspace: vi.fn(() => make(`${tag}+workspace`)),
    withAcceptance: vi.fn(() => make(`${tag}+acceptance`)),
  });
  return make(label);
}

describe('arm ids', () => {
  it('lists the arms this module can build', () => {
    expect(ARM_IDS).toEqual(['full', 'minus-research', 'minus-vote', 'minus-qa']);
  });

  it('recognizes an arm id and rejects anything else', () => {
    expect(isArmId('minus-qa')).toBe(true);
    expect(isArmId('minus-decompose')).toBe(false);
    expect(isArmId('')).toBe(false);
  });
});

describe('buildArm', () => {
  it('refuses to build an arm without the measurement-only acknowledgement', () => {
    expect(() => buildAblationArm('minus-vote', fakeStages(), 'yes' as never)).toThrow(/measurement only/);
  });

  it('full: stubs nothing, and is a copy so the pipeline treats it like the other arms', async () => {
    const real = fakeStages();
    const arm = buildArm('full', real);
    expect(arm.stubbed).toEqual([]);
    expect(arm.stages).not.toBe(real);
    await expect(arm.stages.vote('plan', 'research')).resolves.toMatchObject({
      kind: 'rejected',
    });
    await expect(arm.stages.qaReview(TASK, 'patch')).resolves.toMatchObject({
      verdict: 'reject',
    });
  });

  it.each(ARM_IDS)('%s: never replaces the security scan or the quality gate', (id) => {
    const real = fakeStages();
    const arm = buildArm(id, real);
    expect(arm.stages.securityScan).toBe(real.securityScan);
    expect(arm.stages.qualityGate).toBe(real.qualityGate);
  });

  it('minus-research: returns an empty context without calling the real stage', async () => {
    const real = fakeStages();
    const arm = buildArm('minus-research', real);
    const context = await arm.stages.research('task');
    expect(context.text).toBe('');
    expect(context.metadata.discoveredItems).toEqual([]);
    expect(context.metadata.qualitySignals).toEqual({
      totalFound: 0,
      newItems: 0,
      alreadyInRegistry: 0,
    });
    expect(real.research).not.toHaveBeenCalled();
    expect(arm.stubbed).toEqual(['research']);
  });

  it('minus-vote: approves without calling the real voter and carries no vote record', async () => {
    const real = fakeStages();
    const arm = buildArm('minus-vote', real);
    const vote = await arm.stages.vote('plan', 'research');
    expect(vote.kind).toBe('approved');
    expect(vote.voteRecordId).toBeUndefined();
    expect(vote.proposal).toMatch(/^STUBBED/);
    expect(real.vote).not.toHaveBeenCalled();
    expect(arm.stubbed).toEqual(['vote']);
  });

  it('minus-qa: passes without calling the real reviewer, and says it was not run', async () => {
    const real = fakeStages();
    const arm = buildArm('minus-qa', real);
    const review = await arm.stages.qaReview(TASK, 'patch');
    expect(review.verdict).toBe('pass');
    expect(review.feedback).toMatch(/stubbed/);
    expect(real.qaReview).not.toHaveBeenCalled();
    expect(arm.stubbed).toEqual(['qaReview']);
  });

  it('leaves every other stage as the real one', async () => {
    const real = fakeStages();
    const arm = buildArm('minus-vote', real);
    await expect(arm.stages.plan('task', 'research')).resolves.toBe('real plan');
    await expect(arm.stages.implement(TASK)).resolves.toBe('real patch');
    await expect(arm.stages.qaReview(TASK, 'patch')).resolves.toMatchObject({
      verdict: 'reject',
    });
  });

  it('minus-qa: the stub survives withWorkspace, which rebuilds the real stages', async () => {
    const real = fakeStages();
    const arm = buildArm('minus-qa', real);
    const bound = arm.stages.withWorkspace?.({ root: '/scratch' } as never);
    expect(bound).toBeDefined();
    await expect(bound?.qaReview(TASK, 'patch')).resolves.toMatchObject({
      verdict: 'pass',
    });
    // The rebuilt real stages are still used for everything else.
    await expect(bound?.implement(TASK)).resolves.toBe('real+workspace patch');
  });

  it('minus-research: the stub survives withWorkspace', async () => {
    const real = fakeStages();
    const bound = buildArm('minus-research', real).stages.withWorkspace?.({
      root: '/scratch',
    } as never);
    await expect(bound?.research('task')).resolves.toMatchObject({ text: '' });
  });

  it('the stub survives withAcceptance followed by withWorkspace', async () => {
    const real = fakeStages();
    const arm = buildArm('minus-vote', real);
    const bound = arm.stages.withAcceptance?.({} as never).withWorkspace?.({ root: '/scratch' } as never);
    await expect(bound?.vote('plan', 'research')).resolves.toMatchObject({
      kind: 'approved',
    });
    await expect(bound?.plan('task', 'research')).resolves.toBe('real+acceptance+workspace plan');
  });

  it('does not add a rebinding method the real stage set lacks', () => {
    const real = fakeStages();
    const { withWorkspace: _w, withAcceptance: _a, ...bare } = real;
    const arm = buildArm('minus-research', bare as DevPipelineStages);
    expect(arm.stages.withWorkspace).toBeUndefined();
    expect(arm.stages.withAcceptance).toBeUndefined();
  });

  it('does not change the stage set it was given', async () => {
    const real = fakeStages();
    buildArm('minus-qa', real);
    await expect(real.qaReview(TASK, 'patch')).resolves.toMatchObject({
      verdict: 'reject',
    });
  });
});

describe('stubbedStagesOf', () => {
  it.each(ARM_IDS)('%s: matches what the built arm stubs', (id) => {
    expect(stubbedStagesOf(id)).toEqual(buildArm(id, fakeStages()).stubbed);
  });
});

/**
 * Ablation arms: stage sets for `runDevPipeline` with one stage replaced by a
 * stub, so the stage's contribution can be measured by its absence.
 *
 * These are measurement arms only. A stubbed vote is not an approval and a
 * stubbed review is not a pass: each arm names what it stubbed, and a result
 * built from it must carry that list. No arm here is a shipping configuration.
 *
 * Nothing in this module calls a model.
 *
 * @module arms
 */

import type { DevPipelineStages } from 'nexus-agents';

/** The arms this module can build. `minus-decompose` needs a design decision and is not here. */
export const ARM_IDS = ['full', 'minus-research', 'minus-vote', 'minus-qa'] as const;
export type ArmId = (typeof ARM_IDS)[number];

/** A stage this module can replace. */
export type StubbedStage = 'research' | 'vote' | 'qaReview';

export interface Arm {
  readonly id: ArmId;
  readonly stages: DevPipelineStages;
  /** Stages replaced by a stub in this arm. Empty for the full pipeline. */
  readonly stubbed: readonly StubbedStage[];
}

export function isArmId(value: string): value is ArmId {
  return (ARM_IDS as readonly string[]).includes(value);
}

type Stubs = Partial<Pick<DevPipelineStages, StubbedStage>>;

const STUBS: Readonly<Record<Exclude<ArmId, 'full'>, Stubs>> = {
  'minus-research': {
    research: () =>
      Promise.resolve({
        text: '',
        metadata: {
          discoveredItems: [],
          recommendations: [],
          qualitySignals: { totalFound: 0, newItems: 0, alreadyInRegistry: 0 },
        },
      }),
  },
  'minus-vote': {
    // No voteRecordId: no vote was held, so there is no record to point at.
    vote: () => Promise.resolve({ kind: 'approved', approvalPercentage: 0 }),
  },
  'minus-qa': {
    qaReview: () =>
      Promise.resolve({ verdict: 'pass', feedback: 'stubbed: no review was run', issues: [] }),
  },
};

/**
 * Put the stubs over a stage set. The real `withWorkspace` and `withAcceptance`
 * rebuild every stage from their own dependencies, which would drop a stub, so
 * each is wrapped to put the stubs back on whatever it returns.
 */
function withStubs(real: DevPipelineStages, stubs: Stubs): DevPipelineStages {
  const stages: DevPipelineStages = { ...real, ...stubs };
  const { withWorkspace, withAcceptance } = real;
  if (withWorkspace !== undefined) {
    stages.withWorkspace = (binding) => withStubs(withWorkspace.call(real, binding), stubs);
  }
  if (withAcceptance !== undefined) {
    stages.withAcceptance = (binding) => withStubs(withAcceptance.call(real, binding), stubs);
  }
  return stages;
}

/** Build the stage set for an arm from the real stages. The real set is not changed. */
export function buildArm(id: ArmId, real: DevPipelineStages): Arm {
  if (id === 'full') return { id, stages: real, stubbed: [] };
  const stubs = STUBS[id];
  return { id, stages: withStubs(real, stubs), stubbed: Object.keys(stubs) as StubbedStage[] };
}

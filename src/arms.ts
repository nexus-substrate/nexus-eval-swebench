/**
 * Ablation arms: stage sets for `runDevPipeline` with one stage replaced by a
 * stub, so the stage's contribution can be measured by its absence.
 *
 * These are measurement arms only. A stubbed vote is not an approval and a
 * stubbed review is not a pass: each arm names what it stubbed, and a result
 * built from it must carry that list. No arm here is a shipping configuration.
 *
 * Every arm, the full one included, is a copy of the real stage set. The
 * pipeline recognizes its built-in stage set by identity and binds acceptance
 * requirements only to that. A copy is not recognized, so no arm gets the
 * binding and acceptance is reported as unmeasured in all of them. That keeps
 * the arms alike except for the stubbed stage. A run of the shipping
 * configuration, with the binding, is a separate measurement.
 *
 * This module is not exported from the package entry, and `buildAblationArm`
 * refuses to run without an explicit acknowledgement.
 *
 * Nothing in this module calls a model.
 *
 * @module arms
 */

import type { DevPipelineStages, PipelineTask } from 'nexus-agents';

/** The arms a batch can run. The one-task arms further down are built here and not yet run by anything. */
export const ARM_IDS = ['full', 'minus-research', 'minus-vote', 'minus-qa'] as const;
export type ArmId = (typeof ARM_IDS)[number];

/**
 * A stage this module can replace. `securityScan` and `qualityGate` are never
 * stubbed: the security scan is measured separately and is not skipped.
 */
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

type Stubs = Partial<Pick<DevPipelineStages, StubbedStage | 'plan' | 'decompose'>>;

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
    vote: () =>
      Promise.resolve({
        kind: 'approved',
        approvalPercentage: 0,
        proposal: 'STUBBED: no vote was held (ablation arm minus-vote)',
      }),
  },
  'minus-qa': {
    qaReview: () =>
      Promise.resolve({
        verdict: 'pass',
        feedback: 'stubbed: no review was run',
        issues: [],
      }),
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

function stubsOf(id: ArmId): Stubs {
  return id === 'full' ? {} : STUBS[id];
}

/** The stages an arm stubs, without building it. */
export function stubbedStagesOf(id: ArmId): readonly StubbedStage[] {
  return Object.keys(stubsOf(id)) as StubbedStage[];
}

/** The acknowledgement `buildAblationArm` requires. */
export const MEASUREMENT_ONLY = 'measurement-only';

/**
 * Build the stage set for an arm from the real stages. The real set is not
 * changed. The caller must pass `MEASUREMENT_ONLY`, so that a stubbed vote or
 * review cannot be wired into a pipeline by accident.
 */
export function buildAblationArm(id: ArmId, real: DevPipelineStages, ack: typeof MEASUREMENT_ONLY): Arm {
  if (ack !== MEASUREMENT_ONLY) {
    throw new Error('buildAblationArm is for measurement only; pass MEASUREMENT_ONLY to acknowledge');
  }
  const stubs = stubsOf(id);
  return {
    id,
    stages: withStubs(real, stubs),
    stubbed: Object.keys(stubs) as StubbedStage[],
  };
}

// ---------------------------------------------------------------------------
// One-task arms. See docs/ablation-arms-design.md.
//
// These are built here and wired to nothing: no command accepts them, a record
// cannot yet name their stubs or the paths they were given, and none has run.
// ---------------------------------------------------------------------------

/**
 * Arms whose implement stage gets one task.
 *
 * - `minus-decompose`: the whole pipeline, with the approved plan handed over as one task.
 * - `worker-verifier`: one implement call on the task text, then the real review.
 * - `single-shot`: one implement call on the task text and nothing else. The floor.
 */
export const ONE_TASK_ARM_IDS = ['minus-decompose', 'worker-verifier', 'single-shot'] as const;
export type OneTaskArmId = (typeof ONE_TASK_ARM_IDS)[number];
export type OneTaskStubbedStage = StubbedStage | 'plan' | 'decompose';

export function isOneTaskArmId(value: string): value is OneTaskArmId {
  return (ONE_TASK_ARM_IDS as readonly string[]).includes(value);
}

const ONE_TASK_STUBBED: Readonly<Record<OneTaskArmId, readonly OneTaskStubbedStage[]>> = {
  'minus-decompose': ['decompose'],
  'worker-verifier': ['research', 'plan', 'vote', 'decompose'],
  'single-shot': ['research', 'plan', 'vote', 'decompose', 'qaReview'],
};

/** The stages a one-task arm stubs, without building it. */
export function oneTaskStubbedStagesOf(id: OneTaskArmId): readonly OneTaskStubbedStage[] {
  return ONE_TASK_STUBBED[id];
}

export interface OneTaskArm {
  readonly id: OneTaskArmId;
  readonly stages: DevPipelineStages;
  readonly stubbed: readonly OneTaskStubbedStage[];
  /** The paths the one task may write. A record of a run must carry them. */
  readonly writePaths: readonly string[];
}

/** The reviewer is shown a task's title and not its description, so the title carries this much of the text. */
export const TASK_TITLE_CHARS = 200;
/** The id of the one task. */
export const ONE_TASK_ID = 'task-1';

/**
 * A name the pipeline's check on a write path accepts, as one path part. The
 * pipeline refuses a task outright for one path it does not accept, so such a
 * name is left out here. `.git` is left out too: it is not the task's to write.
 */
function isWritableName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    name !== '.git' &&
    !name.startsWith('~') &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f/\\:$]/u.test(name)
  );
}

/**
 * The write paths of a one-task arm from the names at the top of a checkout:
 * every name the pipeline would accept, in a fixed order. `leftOut` counts the
 * names that were not taken, `.git` among them.
 */
export function writePathsOf(entries: readonly string[]): { paths: string[]; leftOut: number } {
  const names = [...new Set(entries)];
  const paths = names.filter(isWritableName).sort();
  return { paths, leftOut: names.length - paths.length };
}

/** A one-task arm was asked for with no path its task may write. It cannot run. */
export class NoWritePathError extends Error {
  constructor() {
    super('a one-task arm needs at least one path its task may write');
    this.name = 'NoWritePathError';
  }
}

function titleOf(text: string): string {
  // Cut by characters, not code units, so a cut never leaves half of one.
  return [...text.replace(/\s+/gu, ' ').trim()].slice(0, TASK_TITLE_CHARS).join('');
}

/** The one task: the text it is given, whole, and the paths it may write. Calls nothing. */
function oneTask(text: string, writePaths: readonly string[]): PipelineTask {
  return {
    id: ONE_TASK_ID,
    title: titleOf(text),
    description: text,
    assignedTo: 'coder',
    status: 'pending',
    writeTargets: { kind: 'workspace-relative', paths: [...writePaths] },
  };
}

/**
 * Build a one-task arm from the real stages. `writePaths` are the paths the one
 * task may write, from {@link writePathsOf}; with none, the arm cannot run and
 * this throws {@link NoWritePathError}.
 *
 * In `worker-verifier` and `single-shot` the plan stub returns the task text
 * unchanged, so the one task's description is the text the pipeline was
 * started with. In `minus-decompose` the plan is real and the one task's
 * description is the approved plan.
 */
export function buildOneTaskArm(
  id: OneTaskArmId,
  real: DevPipelineStages,
  ack: typeof MEASUREMENT_ONLY,
  context: { readonly writePaths: readonly string[] },
): OneTaskArm {
  if (ack !== MEASUREMENT_ONLY) {
    throw new Error('buildOneTaskArm is for measurement only; pass MEASUREMENT_ONLY to acknowledge');
  }
  if (!isOneTaskArmId(id)) throw new Error('not a one-task arm');
  const writePaths = [...context.writePaths];
  if (writePaths.length === 0) throw new NoWritePathError();
  if (!writePaths.every(isWritableName) || new Set(writePaths).size !== writePaths.length) {
    throw new Error('a write path is not one the pipeline accepts, or is given twice');
  }
  const all: Required<Stubs> = {
    ...STUBS['minus-research'],
    ...STUBS['minus-vote'],
    ...STUBS['minus-qa'],
    plan: (task) => Promise.resolve(task),
    decompose: (plan) => Promise.resolve([oneTask(plan, writePaths)]),
  } as Required<Stubs>;
  const stubbed = ONE_TASK_STUBBED[id];
  const stubs: Stubs = Object.fromEntries(stubbed.map((stage) => [stage, all[stage]]));
  return { id, stages: withStubs(real, stubs), stubbed, writePaths };
}

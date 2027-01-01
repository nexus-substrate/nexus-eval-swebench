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

/** The arms that stub one stage or none. A batch can also run the one-task arms further down: see ALL_ARM_IDS. */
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
  // Looked up by name in a plain object, so a name that is not an arm must not get as far as the lookup:
  // `constructor` would come back as an arm that stubs nothing.
  if (!isArmId(id)) throw new Error('not an arm');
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
// The commands accept these, and a record can describe them. None has run.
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
  if (!isOneTaskArmId(id)) throw new Error('not a one-task arm');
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

/** The most paths a one-task arm may be given. Every one of them goes into the implement stage's prompt. */
export const MAX_WRITE_PATHS = 256;
/** The longest name taken as a write path, in characters. */
export const MAX_WRITE_NAME_CHARS = 255;

/**
 * A name taken as a write path. It must be one the pipeline's own check on a
 * write path accepts, as one path part: the pipeline refuses a task outright
 * for one path it does not accept. Left out beyond that, as this harness's own
 * choice:
 *
 * - `.git` and any name that starts with it once case and trailing dots and
 *   spaces are set aside (`.GIT`, `.git `, `.github`, `.gitmodules`), and a
 *   short name of the form `git~1`: not the task's to write.
 * - a name with a control, format or line-separator character, or longer than
 *   the limit.
 *
 * The paths reach the implement stage as part of its prompt. Leaving a name
 * out keeps it out of that prompt and out of the record; it is not a barrier.
 */
function isWritableName(name: string): boolean {
  if (name.length === 0 || name.length > MAX_WRITE_NAME_CHARS) return false;
  if (name === '.' || name === '..' || name.startsWith('~')) return false;
  if (/[/\\:$]/u.test(name) || /[\p{C}\p{Zl}\p{Zp}]/u.test(name)) return false;
  const folded = name.toLowerCase().replace(/[. ]+$/u, '');
  return !folded.startsWith('.git') && !/^git~\d+$/u.test(folded);
}

/**
 * The write paths of a one-task arm from the names at the top of a checkout:
 * every name that is taken, in a fixed order. `leftOut` counts the names that
 * were not, `.git` among them. The caller lists the names; this does not look
 * at the checkout, so it cannot tell a link from a directory.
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

/** A one-task arm was asked for with more paths than the limit. It is refused, not given a shorter list. */
export class TooManyWritePathsError extends Error {
  constructor() {
    super(`a one-task arm takes at most ${String(MAX_WRITE_PATHS)} write paths`);
    this.name = 'TooManyWritePathsError';
  }
}

function titleOf(text: string): string {
  // Control and format characters are dropped: the title is put into prompts and logs as it is.
  // Cut by code points, so a cut never splits a two-unit character; it can still part a letter from its accent.
  return [
    ...text
      .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim(),
  ]
    .slice(0, TASK_TITLE_CHARS)
    .join('');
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
  if (writePaths.length > MAX_WRITE_PATHS) throw new TooManyWritePathsError();
  if (!writePaths.every(isWritableName) || new Set(writePaths).size !== writePaths.length) {
    throw new Error('a write path is not one the pipeline accepts and this harness takes, or is given twice');
  }
  const all: Required<Stubs> = {
    ...STUBS['minus-research'],
    ...STUBS['minus-vote'],
    ...STUBS['minus-qa'],
    // No voteRecordId: no vote was held, so there is no record to point at.
    vote: () =>
      Promise.resolve({
        kind: 'approved',
        approvalPercentage: 0,
        proposal: `STUBBED: no vote was held (ablation arm ${id})`,
      }),
    plan: (task) => Promise.resolve(task),
    decompose: (plan) => Promise.resolve([oneTask(plan, writePaths)]),
  } as Required<Stubs>;
  const stubbed = ONE_TASK_STUBBED[id];
  const stubs: Stubs = Object.fromEntries(stubbed.map((stage) => [stage, all[stage]]));
  return { id, stages: withStubs(real, stubs), stubbed, writePaths };
}

/** Every arm this module can build: the arms a batch can run, and the one-task arms. */
export type AnyArmId = ArmId | OneTaskArmId;

/** Every arm a command accepts: the four that stub a stage, then the one-task arms. */
export const ALL_ARM_IDS: readonly AnyArmId[] = [...ARM_IDS, ...ONE_TASK_ARM_IDS];

export function isAnyArmId(value: string): value is AnyArmId {
  return isArmId(value) || isOneTaskArmId(value);
}

/** The stages an arm of either kind stubs, without building it. */
export function anyStubbedStagesOf(id: AnyArmId): readonly OneTaskStubbedStage[] {
  return isOneTaskArmId(id) ? oneTaskStubbedStagesOf(id) : stubbedStagesOf(id);
}

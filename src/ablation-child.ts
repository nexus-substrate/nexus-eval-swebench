/**
 * The child side of one ablation run. The parent starts one process per
 * instance with its working directory in that instance's checkout, and this
 * module runs the pipeline there.
 *
 * It exists because the pipeline's plan, decompose and vote stages, and the
 * memory it reads, follow the process's working and data directories. Only a
 * process of its own keeps an instance away from the harness repository and
 * from other instances.
 *
 * The job carries no reference patch, test patch, test names or hints.
 */

import type { AgentExecutorConfig, DevPipelineStages } from 'nexus-agents';

import type { StageSettings } from './ablation-checkout.js';
import { pickSettings } from './ablation-checkout.js';
import type { AblationOutcome } from './ablation-record.js';
import { type RunOptions, type RunPipeline, runInstance } from './ablation-runner.js';
import { type AnyArmId, isAnyArmId, isOneTaskArmId } from './arms.js';

/**
 * The descriptor the child writes its outcome to. The parent opens it as a pipe.
 * Node marks inherited descriptors close-on-exec at startup, so programs the
 * pipeline starts do not get it.
 */
export const OUTCOME_FD = 3;

/** What the parent sends on the child's standard input, as one JSON object. */
export interface ChildJob {
  readonly instanceId: string;
  readonly repo: string;
  readonly baseCommit: string;
  readonly problemStatement: string;
  readonly arm: AnyArmId;
  /** For a one-task arm: the paths its task may write, as the parent decided them. */
  readonly writePaths?: readonly string[];
  readonly options?: Omit<RunOptions, 'signal'>;
  readonly stageSettings?: StageSettings;
}

export interface ChildDeps {
  /** `createAgentStages` in a real run. */
  readonly buildStages: (config: AgentExecutorConfig) => DevPipelineStages;
  /** `runDevPipeline` in a real run. */
  readonly run: RunPipeline;
  /** The checkout the process was started in. */
  readonly directory: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a job from parsed JSON. Unknown fields are dropped, not passed on. */
export function parseJob(value: unknown): ChildJob {
  if (!isRecord(value)) throw new Error('job must be an object');
  const { instanceId, repo, baseCommit, problemStatement, arm, writePaths, options, stageSettings } = value;
  if (typeof instanceId !== 'string' || typeof repo !== 'string' || typeof baseCommit !== 'string') {
    throw new Error('job needs instanceId, repo and baseCommit');
  }
  if (typeof problemStatement !== 'string') throw new Error('job needs a problem statement');
  if (typeof arm !== 'string' || !isAnyArmId(arm)) throw new Error('job names an unknown arm');
  const paths =
    Array.isArray(writePaths) && writePaths.every((path) => typeof path === 'string')
      ? writePaths
      : undefined;
  if (writePaths !== undefined && paths === undefined)
    throw new Error('job write paths must be a list of names');
  // The paths are the parent's to give. An arm that takes none must not be handed any.
  if (isOneTaskArmId(arm) !== (paths !== undefined)) {
    throw new Error('a one-task arm needs write paths, and no other arm takes them');
  }
  return {
    instanceId,
    repo,
    baseCommit,
    problemStatement,
    arm,
    ...(paths !== undefined ? { writePaths: paths as readonly string[] } : {}),
    ...(isRecord(options) ? { options: options as Omit<RunOptions, 'signal'> } : {}),
    ...(isRecord(stageSettings) ? { stageSettings: pickSettings(stageSettings as StageSettings) } : {}),
  };
}

/** Runs one job in the current checkout. The parent owns the checkout and removes it. */
export function runJob(job: ChildJob, deps: ChildDeps): Promise<AblationOutcome> {
  return runInstance({
    // The answer fields are empty here by construction: the job never carries them.
    instance: {
      instanceId: job.instanceId,
      repo: job.repo,
      baseCommit: job.baseCommit,
      problemStatement: job.problemStatement,
      patch: '',
      testPatch: '',
    },
    arm: job.arm,
    ...(job.writePaths !== undefined ? { writePaths: job.writePaths } : {}),
    prepare: () =>
      Promise.resolve({
        stages: deps.buildStages({ ...pickSettings(job.stageSettings), scanTarget: deps.directory }),
        dispose: () => Promise.resolve(),
      }),
    run: deps.run,
    ...(job.options !== undefined ? { options: job.options } : {}),
  });
}

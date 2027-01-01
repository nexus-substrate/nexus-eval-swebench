/**
 * The parent side of one ablation run: clones the instance, starts one child
 * process in the checkout, and reads back the outcome.
 *
 * The child works on untrusted input, so what it prints is untrusted too. The
 * parent checks it, and sets the identity fields and the fields only the
 * parent can know by itself.
 *
 * Nothing here calls a model. The child's entry script is passed in.
 */

import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';

import type { ChildJob } from './ablation-child.js';
import type { ClonedInstance, StageSettings } from './ablation-checkout.js';
import {
  type AblationOutcome,
  type AblationRecord,
  MAX_PATCH_BYTES,
  UNMEASURED,
  armModelName,
  assertInstanceId,
  buildErroredOutcome,
} from './ablation-record.js';
import type { InstanceCheckout, RunOptions } from './ablation-runner.js';
import { type ArmId, stubbedStagesOf } from './arms.js';
import type { SweBenchInstance } from './types.js';

/** Environment names the child may inherit when the caller lists nothing. */
export const DEFAULT_PASS_ENV = ['PATH', 'HOME', 'LANG', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE'] as const;

const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_OUTPUT_BYTES = 4 * MAX_PATCH_BYTES;

export interface ProcessConfig {
  /** Clones one instance. `createClone` in a real run. */
  readonly clone: (checkout: InstanceCheckout) => Promise<ClonedInstance>;
  /** Path of the script the child runs with this Node binary. */
  readonly childEntry: string;
  /**
   * Names of environment variables the child inherits. Everything else is
   * dropped. Model credentials and logins reach the child only through here.
   */
  readonly passEnv?: readonly string[];
  /** Limit for the whole child run, in milliseconds. Defaults to one hour. */
  readonly timeoutMs?: number;
  readonly stageSettings?: StageSettings;
  /** Clock in milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
}

export interface ProcessRunInput {
  readonly instance: SweBenchInstance;
  readonly arm: ArmId;
  readonly options?: Omit<RunOptions, 'signal'>;
}

/**
 * The child's environment: the listed names, then the settings that keep the
 * pipeline's data and temp files out of the checkout and out of the harness.
 * A `NEXUS_` name cannot be passed through, so the settings here always hold.
 */
export function childEnv(directory: string, passEnv: readonly string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of passEnv) {
    const value = process.env[name];
    if (value !== undefined && !name.startsWith('NEXUS_')) env[name] = value;
  }
  return {
    ...env,
    NEXUS_DATA_DIR: `${directory}-data`,
    NEXUS_TMPDIR: `${directory}-tmp`,
    NEXUS_GITIGNORE_AUTO: '0',
    NEXUS_REPO_PREFERRED: '0',
  };
}

interface ChildResult {
  readonly stdout: string;
  readonly ok: boolean;
}

/** Runs the child in its own process group, so that a timeout stops everything it started. */
function runChild(
  entry: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  job: ChildJob,
  timeoutMs: number,
): Promise<ChildResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entry], {
      cwd,
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let stdout = '';
    let failed = false;
    const stop = (): void => {
      failed = true;
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group is already gone.
      }
    };
    const timer = setTimeout(stop, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > MAX_OUTPUT_BYTES) stop();
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ stdout: '', ok: false });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, ok: !failed && code === 0 });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(JSON.stringify(job));
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Accepts the child's output only if it is one outcome for this instance and
 * arm with a patch within the size limit. The identity fields, the stub list
 * and the SWE-bench verdict are then set here, whatever the child printed.
 */
export function readOutcome(stdout: string, instanceId: string, arm: ArmId): AblationOutcome | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed['prediction']) || !isRecord(parsed['record'])) return undefined;
  const patch = parsed['prediction']['model_patch'];
  const record = parsed['record'];
  if (typeof patch !== 'string' || Buffer.byteLength(patch, 'utf8') > MAX_PATCH_BYTES) return undefined;
  if (record['instanceId'] !== instanceId || record['arm'] !== arm) return undefined;
  if (typeof record['patchStatus'] !== 'string' || typeof record['durationMs'] !== 'number') return undefined;
  // A patch may only come with the status that says there is one.
  if (patch !== '' && record['patchStatus'] !== 'changes') return undefined;
  return {
    prediction: { instance_id: instanceId, model_name_or_path: armModelName(arm), model_patch: patch },
    record: {
      ...(record as unknown as AblationRecord),
      instanceId,
      arm,
      stubbed: stubbedStagesOf(arm),
      modelCalls: UNMEASURED,
      tokens: UNMEASURED,
      resolved: UNMEASURED,
    },
  };
}

async function removeAll(paths: readonly string[], cloned: ClonedInstance): Promise<boolean> {
  const results = await Promise.allSettled([
    cloned.dispose(),
    ...paths.map((path) => rm(path, { recursive: true, force: true })),
  ]);
  return results.every((result) => result.status === 'fulfilled');
}

/** Returns a function that runs one instance through one arm in a process of its own. */
export function createProcessRunner(
  config: ProcessConfig,
): (input: ProcessRunInput) => Promise<AblationOutcome> {
  const now = config.now ?? Date.now;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const passEnv = config.passEnv ?? DEFAULT_PASS_ENV;

  return async ({ instance, arm, options }) => {
    const { instanceId, repo, baseCommit, problemStatement } = instance;
    assertInstanceId(instanceId);
    const started = now();
    const errored = (stage: 'prepare' | 'pipeline'): AblationOutcome =>
      buildErroredOutcome({
        instanceId,
        arm: { id: arm, stubbed: stubbedStagesOf(arm) },
        durationMs: now() - started,
        stage,
      });

    let cloned: ClonedInstance;
    try {
      cloned = await config.clone({ instanceId, repo, baseCommit });
    } catch {
      return errored('prepare');
    }

    const env = childEnv(cloned.directory, passEnv);
    const extra = [`${cloned.directory}-data`, `${cloned.directory}-tmp`];
    let outcome: AblationOutcome;
    try {
      await Promise.all(extra.map((path) => mkdir(path, { recursive: true })));
      const job: ChildJob = {
        instanceId,
        repo,
        baseCommit,
        problemStatement,
        arm,
        ...(options !== undefined ? { options } : {}),
        ...(config.stageSettings !== undefined ? { stageSettings: config.stageSettings } : {}),
      };
      const result = await runChild(config.childEntry, cloned.directory, env, job, timeoutMs);
      outcome = (result.ok ? readOutcome(result.stdout, instanceId, arm) : undefined) ?? errored('pipeline');
    } catch {
      outcome = errored('pipeline');
    }
    const removed = await removeAll(extra, cloned);
    return { prediction: outcome.prediction, record: { ...outcome.record, checkoutRemoved: removed } };
  };
}

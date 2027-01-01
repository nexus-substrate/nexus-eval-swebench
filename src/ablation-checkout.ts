/**
 * The checkout step for the ablation runner: clones an instance's repository
 * at its base commit into its own scratch directory and builds the real
 * pipeline stages on that directory.
 *
 * The repository is untrusted. Git runs without a shell, without the user's
 * or the system's git configuration, and without prompting. Cloning runs no
 * code from the repository. What the pipeline then does inside the directory
 * is governed by the pipeline's own sandbox, not by this module.
 *
 * Nothing here calls a model. Building the stages is passed in.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type { AgentExecutorConfig, DevPipelineStages } from 'nexus-agents';

import { assertInstanceId } from './ablation-record.js';
import type { InstanceCheckout, PreparedInstance } from './ablation-runner.js';

const run = promisify(execFile);

/** The stage settings a caller may choose. The directory is set here, never by the caller. */
export type StageSettings = Pick<AgentExecutorConfig, 'quickMode' | 'votingStrategy' | 'budget'>;

export interface CheckoutConfig {
  /** Directory that holds the scratch checkouts. It must be outside any repository. */
  readonly workRoot: string;
  /** Where to clone a repository from. Defaults to its GitHub address. */
  readonly cloneSource?: (repo: string) => string;
  /** `createAgentStages` in a real run. */
  readonly buildStages: (config: AgentExecutorConfig) => DevPipelineStages;
  readonly stageSettings?: StageSettings;
  /** Limit for each git command, in milliseconds. Defaults to ten minutes. */
  readonly gitTimeoutMs?: number;
}

const REPO = /^[\w.-]+\/[\w.-]+$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const DEFAULT_GIT_TIMEOUT_MS = 10 * 60 * 1000;

/** Git sees no user or system configuration, no credentials helper and no prompt. */
function gitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env['PATH'] ?? '',
    HOME: '/nonexistent',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    LC_ALL: 'C',
  };
}

function githubSource(repo: string): string {
  return `https://github.com/${repo}.git`;
}

function pickSettings(settings: StageSettings | undefined): StageSettings {
  if (settings === undefined) return {};
  const { quickMode, votingStrategy, budget } = settings;
  return {
    ...(quickMode !== undefined ? { quickMode } : {}),
    ...(votingStrategy !== undefined ? { votingStrategy } : {}),
    ...(budget !== undefined ? { budget } : {}),
  };
}

/** Returns the `prepare` function the runner takes. */
export function createCheckout(
  config: CheckoutConfig,
): (checkout: InstanceCheckout) => Promise<PreparedInstance> {
  const timeout = config.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const source = config.cloneSource ?? githubSource;

  async function git(cwd: string, args: readonly string[]): Promise<string> {
    const { stdout } = await run('git', [...args], {
      cwd,
      env: gitEnv(),
      timeout,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.trim();
  }

  return async ({ instanceId, repo, baseCommit }) => {
    assertInstanceId(instanceId);
    if (!REPO.test(repo)) throw new Error('repo must look like owner/name');
    if (!FULL_SHA.test(baseCommit)) throw new Error('base commit must be a full lowercase commit hash');

    await mkdir(config.workRoot, { recursive: true });
    const directory = await mkdtemp(join(config.workRoot, `${instanceId}-`));
    const remove = (): Promise<void> => rm(directory, { recursive: true, force: true });
    try {
      // No checkout during clone, so the only tree ever written is the base commit.
      await git(config.workRoot, ['clone', '--quiet', '--no-checkout', '--', source(repo), directory]);
      await git(directory, ['checkout', '--quiet', '--detach', baseCommit]);
      const head = await git(directory, ['rev-parse', 'HEAD']);
      if (head !== baseCommit) throw new Error('checkout is not at the base commit');
      // The directory comes last, so no setting can point the stages elsewhere.
      const stages = config.buildStages({ ...pickSettings(config.stageSettings), scanTarget: directory });
      return { stages, dispose: remove };
    } catch (error) {
      await remove().catch(() => undefined);
      throw error;
    }
  };
}

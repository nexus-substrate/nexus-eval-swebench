/**
 * The checkout step for the ablation runner: fetches the base commit of an
 * instance's repository, and nothing else, into its own scratch directory and
 * builds the real pipeline stages with that directory as their target.
 *
 * Only the base commit is in the checkout, so the commit that fixed the issue
 * is not. This does not close the network: a process with network access can
 * still fetch later history or read the fix on the web. The checkout is
 * shallow, so a project that derives its version from git history may see a
 * different version than in a full clone.
 *
 * THIS IS NOT ENOUGH TO RUN AN INSTANCE. The stage target binds only the
 * implement, review, quality gate and security scan stages to the checkout.
 * The research, plan, decompose and vote stages, and the memory the pipeline
 * reads, use the working directory and data directory of the process. A run
 * must therefore go through the process runner in `ablation-process.ts`, which
 * starts one process per instance with its working directory in the checkout
 * and its own home, data and temp directories outside it. `createCheckout`
 * alone, in the caller's own process, does not isolate an instance.
 *
 * The repository is untrusted. Git runs without a shell, without the user's
 * or the system's git configuration, without credentials and without
 * prompting, over https only unless a local source is allowed by name, and
 * cannot look for a repository above the work root. Cloning runs no code from
 * the repository. Symbolic links in the repository are checked out as they
 * are; what may follow them is governed by the pipeline's sandbox, not here.
 * Submodules and large-file content are not fetched.
 *
 * Nothing here calls a model. Building the stages is passed in.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { AgentExecutorConfig, DevPipelineStages } from 'nexus-agents';

import { assertInstanceId } from './ablation-record.js';
import type { InstanceCheckout, PreparedInstance } from './ablation-runner.js';

/** The stage settings a caller may choose. The directory is set here, never by the caller. */
export type StageSettings = Pick<AgentExecutorConfig, 'quickMode' | 'votingStrategy' | 'budget'>;

/** What cloning needs. Building stages is separate, so a child process can do it. */
export interface CloneConfig {
  /** Directory that holds the scratch checkouts. Refused when it is inside a repository. */
  readonly workRoot: string;
  /** Where to clone a repository from. Defaults to its GitHub address. */
  readonly cloneSource?: (repo: string, baseCommit: string) => string;
  /** Allows a clone from a local path. For tests with a fixture repository only. */
  readonly allowLocalSource?: boolean;
  /** Limit for each git command, in milliseconds. Defaults to ten minutes. */
  readonly gitTimeoutMs?: number;
}

export interface CheckoutConfig extends CloneConfig {
  /** `createAgentStages` in a real run. */
  readonly buildStages: (config: AgentExecutorConfig) => DevPipelineStages;
  readonly stageSettings?: StageSettings;
}

/** A repository at its base commit in a directory of its own. */
export interface ClonedInstance {
  readonly directory: string;
  /** Removes the directory. */
  readonly dispose: () => Promise<void>;
}

/** An owner and a name as GitHub forms them: no path steps, and nothing that reads as an option. */
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)(?!-)[\w.-]{1,100}$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const DEFAULT_GIT_TIMEOUT_MS = 10 * 60 * 1000;

/** Network settings git may inherit. Nothing else from the process environment reaches it. */
const INHERITED = ['HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'GIT_SSL_CAINFO', 'SSL_CERT_FILE'];

export interface GitEnvOptions {
  /** Git will not look for a repository in or above this directory's parents. */
  readonly ceiling?: string;
  readonly allowLocalSource?: boolean;
}

/** Keeps only absolute entries, so a directory the process stands in can never supply a program. */
export function absolutePath(path: string | undefined): string {
  return (path ?? '')
    .split(':')
    .filter((entry) => entry.startsWith('/'))
    .join(':');
}

/** Git sees no user or system configuration, no credentials and no prompt. */
export function gitEnv(options: GitEnvOptions = {}): NodeJS.ProcessEnv {
  const inherited: NodeJS.ProcessEnv = {};
  for (const name of INHERITED) {
    const value = process.env[name];
    if (value !== undefined) inherited[name] = value;
  }
  return {
    ...inherited,
    PATH: absolutePath(process.env['PATH']),
    HOME: '/nonexistent',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    GIT_ALLOW_PROTOCOL: options.allowLocalSource === true ? 'https:file' : 'https',
    // A repository must never fetch missing objects by itself from an address its own configuration names.
    GIT_NO_LAZY_FETCH: '1',
    ...(options.ceiling !== undefined ? { GIT_CEILING_DIRECTORIES: options.ceiling } : {}),
    LC_ALL: 'C',
  };
}

const MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * Runs git in its own process group, so that a timeout stops its helpers too.
 * The error carries the subcommand only: git's own message can hold paths.
 */
export function runGit(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...args], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const label = args.find((arg) => !arg.startsWith('-') && !arg.includes('=')) ?? 'command';
    let out = '';
    let timedOut = false;
    const stop = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The group is already gone.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const onAbort = (): void => {
      stop();
    };
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (out.length < MAX_OUTPUT_BYTES) out += chunk;
    });
    child.on('error', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new Error(`git ${label} could not start`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted === true) reject(new Error(`git ${label} was cancelled`));
      else if (timedOut) reject(new Error(`git ${label} timed out`));
      else if (code === 0) resolve(out.trim());
      else reject(new Error(`git ${label} failed`));
    });
  });
}

export function githubSource(repo: string): string {
  return `https://github.com/${repo}.git`;
}

export function pickSettings(settings: StageSettings | undefined): StageSettings {
  if (settings === undefined) return {};
  const { quickMode, votingStrategy, budget } = settings;
  return {
    ...(quickMode !== undefined ? { quickMode } : {}),
    ...(votingStrategy !== undefined ? { votingStrategy } : {}),
    ...(budget !== undefined ? { budget } : {}),
  };
}

/**
 * Arguments for a fetch from a local directory. Git refuses a repository owned
 * by another user, which is how a read-only mirror is best kept, and the local
 * transport drops the usual ways of naming it safe. So the serving side is
 * told, for this one exact path.
 */
export function localSourceArgs(source: string, allowed: boolean): string[] {
  if (!allowed || !source.startsWith('/')) return [];
  const quoted = `'${source.replaceAll("'", "'\\''")}'`;
  return [`--upload-pack=git -c safe.directory=${quoted} upload-pack`];
}

/** Refuses an instance whose id, repository or base commit is not in the expected form. */
export function assertCheckout({ instanceId, repo, baseCommit }: InstanceCheckout): void {
  assertInstanceId(instanceId);
  if (!REPO.test(repo)) throw new Error('repo must look like owner/name');
  if (!FULL_SHA.test(baseCommit)) throw new Error('base commit must be a full lowercase commit hash');
}

export type CloneInstance = (
  checkout: InstanceCheckout,
  parent?: string,
  signal?: AbortSignal,
) => Promise<ClonedInstance>;

/** The work root cannot be used. This is a fault of the setup, not a result for an instance. */
export class WorkRootError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkRootError';
  }
}

/**
 * A checkout inside a repository could fall back to that repository if its own
 * were removed. A work root that does not exist yet is judged by the nearest
 * directory above it that does.
 */
export async function assertOutsideRepository(
  workRoot: string,
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
): Promise<void> {
  let existing = resolve(workRoot);
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  const probe = gitEnv({ allowLocalSource: false });
  const inside = await runGit(existing, ['rev-parse', '--show-toplevel'], probe, timeoutMs).then(
    () => true,
    () => false,
  );
  if (inside) throw new WorkRootError('work root must not be inside a git repository');
}

/**
 * Returns a function that fetches the base commit of one instance's repository.
 * The checkout goes into a new directory under `parent`, or under the work root.
 */
export function createClone(config: CloneConfig): CloneInstance {
  const timeout = config.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const source = config.cloneSource ?? githubSource;

  const env = gitEnv({ ceiling: config.workRoot, allowLocalSource: config.allowLocalSource === true });

  return async ({ instanceId, repo, baseCommit }, parent, signal) => {
    assertCheckout({ instanceId, repo, baseCommit });
    const git = (cwd: string, args: readonly string[]): Promise<string> =>
      runGit(cwd, args, env, timeout, signal);

    await assertOutsideRepository(config.workRoot, timeout);
    await mkdir(config.workRoot, { recursive: true });
    const from = source(repo, baseCommit);
    const directory = await mkdtemp(join(parent ?? config.workRoot, `${instanceId}-`));
    const remove = (): Promise<void> => rm(directory, { recursive: true, force: true });
    try {
      // Only the base commit is fetched: no later history, no other branch and no tag,
      // so the commit that fixed the issue is not in the checkout.
      await git(config.workRoot, ['init', '--quiet', '--template=', '--', directory]);
      await git(directory, [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        'fetch',
        '--quiet',
        '--depth=1',
        '--no-tags',
        '--no-recurse-submodules',
        ...localSourceArgs(from, config.allowLocalSource === true),
        '--',
        from,
        baseCommit,
      ]);
      await git(directory, [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        'checkout',
        '--quiet',
        '--detach',
        'FETCH_HEAD',
      ]);
      const head = await git(directory, ['rev-parse', 'HEAD']);
      if (head !== baseCommit) throw new Error('checkout is not at the base commit');
      // These hold the source address and the operator's user and host name.
      await rm(join(directory, '.git', 'FETCH_HEAD'), { force: true });
      await rm(join(directory, '.git', 'logs'), { recursive: true, force: true });
      return { directory, dispose: remove };
    } catch (error) {
      // A failed removal would leave untrusted files behind, so it is reported, not hidden.
      await remove().catch(() => {
        throw new Error('checkout failed and its directory could not be removed', { cause: error });
      });
      throw error;
    }
  };
}

/** Returns the `prepare` function the runner takes: a clone with the stages built on it. */
export function createCheckout(
  config: CheckoutConfig,
): (checkout: InstanceCheckout) => Promise<PreparedInstance> {
  const clone = createClone(config);
  return async (checkout) => {
    const cloned = await clone(checkout);
    try {
      const stages = config.buildStages({
        ...pickSettings(config.stageSettings),
        scanTarget: cloned.directory,
      });
      return { stages, dispose: cloned.dispose };
    } catch (error) {
      await cloned.dispose().catch(() => {
        throw new Error('checkout failed and its directory could not be removed', { cause: error });
      });
      throw error;
    }
  };
}

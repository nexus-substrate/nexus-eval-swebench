/**
 * The parent side of one ablation run: clones the instance, starts one child
 * process in the checkout, and reads back the outcome.
 *
 * What the child can reach. The child runs agents on an untrusted repository.
 * It gets a fresh empty home directory unless the caller names one, only the
 * environment names the caller lists, and never a name that carries push
 * access or changes how programs load. The runner will not start at all
 * unless the caller states how the process is isolated, and that statement is
 * written into every record. Isolation itself (a container, a dedicated user)
 * is the caller's to provide: a process of the same user can read that user's
 * files whatever its environment says.
 *
 * What is not verified. The coding CLIs run with the checkout as their working
 * directory and may load settings from it. An instance whose repository
 * carries such settings is refused and recorded. Whether that list is
 * complete for every CLI has not been tested against the CLIs.
 *
 * What the child returns is untrusted. The parent rebuilds the record field by
 * field and sets identity, timing and verdict by itself.
 *
 * Nothing here calls a model. The child's entry script is passed in.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, opendirSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { type ChildJob, OUTCOME_FD } from './ablation-child.js';
import {
  type CloneInstance,
  type ClonedInstance,
  type StageSettings,
  WorkRootError,
  absolutePath,
} from './ablation-checkout.js';
import {
  type AblationOutcome,
  type AblationRecord,
  type ErrorStage,
  ISOLATIONS,
  type Isolation,
  MAX_PATCH_BYTES,
  type PatchStatus,
  type PlanStatus,
  type TaskCounts,
  UNMEASURED,
  type Unmeasured,
  armModelName,
  assertInstanceId,
  buildErroredOutcome,
  type WriteScope,
  checkedWriteScope,
  planStatusUnderArm,
  type RefusalReason,
} from './ablation-record.js';
import type { RunOptions } from './ablation-runner.js';
import {
  type AnyArmId,
  MAX_WRITE_PATHS,
  anyStubbedStagesOf,
  isAnyArmId,
  isOneTaskArmId,
  writePathsOf,
} from './arms.js';
import type { SweBenchInstance } from './types.js';
import type { CliName } from 'nexus-agents';

/** Environment names the child inherits when the caller lists nothing. No login reaches it. */
export const DEFAULT_PASS_ENV = ['PATH', 'LANG', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE'] as const;

/** Names that carry push access or change how programs load. Never passed. */
const REFUSED_ENV =
  /^(HOME|ENV|BASH_ENV|SSH_AUTH_SOCK|NODE_OPTIONS|NODE_PATH|NODE_AUTH_TOKEN|NPM_TOKEN|CLAUDE_CONFIG_DIR|CODEX_HOME|GOOGLE_APPLICATION_CREDENTIALS|.*_(API_KEY|TOKEN|BASE_URL|API_BASE)|(GH|GITHUB|GITLAB|GIT|LD|DYLD|XDG|NEXUS|ABLATION|OPENROUTER|AWS|CLAUDE_CODE_USE)_.*|(NPM|npm)_(CONFIG|config)_.*|PYTHON.*)$/;

/** Settings directories and files from which a coding CLI may run code or start servers. */
const AGENT_SETTINGS = [
  '.claude',
  '.mcp.json',
  '.codex',
  '.gemini',
  '.agy',
  '.agents',
  '.cursor',
  '.vscode',
  '.opencode',
  'opencode.json',
  'opencode.jsonc',
  '.aider.conf.yml',
  '.env',
  'nexus-agents.yaml',
  'nexus-agents.yml',
  '.nexus-agents',
];
/** Instruction files a coding CLI may read as guidance. Recorded, not refused. */
const AGENT_INSTRUCTIONS = [
  'AGENTS.md',
  'CLAUDE.md',
  'CLAUDE.local.md',
  'GEMINI.md',
  '.cursorrules',
  '.github/copilot-instructions.md',
];
/** What a home directory named by the caller must not hold unless login exposure is accepted. */
const PUSH_ACCESS = [
  '.ssh',
  '.config/gh',
  '.git-credentials',
  '.config/git/credentials',
  '.netrc',
  '.npmrc',
  '.yarnrc.yml',
  '.pypirc',
  '.gem/credentials',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.m2/settings.xml',
  '.aws',
  '.azure',
  '.config/gcloud',
  '.oci',
  '.config/doctl',
  '.fly',
  '.docker/config.json',
  '.kube',
  '.terraform.d',
  '.vault-token',
  '.gnupg',
  '.password-store',
  '.config/op',
  '.local/share/keyrings',
  '.config/hub',
  '.config/glab-cli',
  '.config/rclone',
];

const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;
// JSON can write one byte of a patch as six, so the limit leaves room for a full-size patch.
const MAX_OUTCOME_BYTES = 6 * MAX_PATCH_BYTES + 64 * 1024;
const MAX_LOG_BYTES = 1024 * 1024;

/** The harness itself failed. This is not a result for the instance, so there is no outcome. */
export class HarnessFaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HarnessFaultError';
  }
}

export interface ProcessConfig {
  /** Directory that holds one private directory per run. */
  readonly workRoot: string;
  /** Clones one instance into a directory it is given. `createClone` in a real run. */
  readonly clone: CloneInstance;
  /** Path of the script the child runs with this Node binary. */
  readonly childEntry: string;
  /**
   * How the child is kept away from the operator's logins and push access.
   * Required: the runner does not start without it. It is recorded, not checked.
   */
  readonly isolation: Isolation;
  /**
   * Names of environment variables the child inherits. Everything else is
   * dropped. Names that carry push access or change program loading are refused.
   */
  readonly passEnv?: readonly string[];
  /** Home directory for the child. Defaults to a fresh empty directory that is removed afterwards. */
  readonly home?: string;
  /** Limit for the whole child run, in milliseconds. Defaults to one hour. */
  readonly timeoutMs?: number;
  readonly stageSettings?: StageSettings;
  /**
   * CLI slots the pipeline must not use in this run, for example a metered one.
   * This switches off the CLI only. What keeps a run off a paid API is that no
   * API key, base address or cloud login name may be passed to the child.
   * A name that is not a known slot is refused: the pipeline would ignore it,
   * and the slot would stay in use.
   */
  readonly disabledClis?: readonly string[];
  /** Directory for the child's error output, one capped file per run. Not kept when absent. */
  readonly logDir?: string;
  /** Clock in milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number;
}

export interface ProcessRunInput {
  readonly instance: SweBenchInstance;
  /** Any arm this harness can build. What a batch may ask for is the batch's to limit. */
  readonly arm: AnyArmId;
  readonly options?: Omit<RunOptions, 'signal'>;
  /** Stops the child and rejects. A cancelled run is not a result for the instance. */
  readonly signal?: AbortSignal;
}

/**
 * The CLI slots nexus-agents knows. It ignores an unknown name in its
 * disabled list with only a warning, so the check is made here.
 */
export const CLI_SLOTS = ['claude', 'gemini', 'codex', 'opencode'] as const satisfies readonly CliName[];
/** Fails to compile when nexus-agents gains a slot this list lacks. */
const ALL_SLOTS_LISTED: [Exclude<CliName, (typeof CLI_SLOTS)[number]>] extends [never] ? true : never = true;
void ALL_SLOTS_LISTED;

/** Checks a list of slots to switch off and returns it without repeats, in slot order. */
export function checkedDisabledClis(names: readonly string[] | undefined): readonly string[] {
  const wanted = new Set(names ?? []);
  for (const name of wanted) {
    if (!(CLI_SLOTS as readonly string[]).includes(name)) {
      throw new Error(`unknown CLI slot ${JSON.stringify(name)}; known: ${CLI_SLOTS.join(', ')}`);
    }
  }
  if (wanted.size === CLI_SLOTS.length) throw new Error('every CLI slot is switched off');
  return CLI_SLOTS.filter((slot) => wanted.has(slot));
}

/** The directories of one run, all inside one private directory. */
interface RunDirs {
  readonly root: string;
  readonly data: string;
  readonly tmp: string;
  readonly home: string;
}

/** True when an address may carry a user name or password. */
function hasLogin(address: string): boolean {
  return address.includes('@');
}

/** The child's environment: the listed names, then the settings the harness owns. */
export function childEnv(
  dirs: Omit<RunDirs, 'root'>,
  passEnv: readonly string[],
  disabledClis: readonly string[] = [],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of passEnv) {
    if (REFUSED_ENV.test(name)) throw new Error(`environment name ${name} may not be passed to a run`);
    const value = process.env[name];
    if (value === undefined) continue;
    if (/^(https?|all|ftp)_proxy$/i.test(name) && hasLogin(value)) {
      throw new Error(`${name} carries a user name or password, which the run's agents could read`);
    }
    env[name] = name === 'PATH' ? absolutePath(value) : value;
  }
  return {
    ...env,
    HOME: dirs.home,
    NEXUS_DATA_DIR: dirs.data,
    // The pipeline's scratch checkout goes here. It must not be inside the instance's checkout.
    NEXUS_TMPDIR: dirs.tmp,
    // Always set, so nothing the child inherits can leave a slot switched on.
    NEXUS_DISABLED_CLIS: checkedDisabledClis(disabledClis).join(','),
  };
}

/** Process groups of children still running, stopped if the parent is told to stop. */
const active = new Set<number>();

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group is already gone.
  }
}

function onParentSignal(signal: NodeJS.Signals): void {
  for (const pid of active) killGroup(pid);
  process.off('SIGINT', onParentSignal);
  process.off('SIGTERM', onParentSignal);
  // With no other listener the signal must still end the process. A caller that
  // listens has been told already, and ends the run in its own way.
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}

function onParentExit(): void {
  for (const pid of active) killGroup(pid);
}

function track(pid: number): void {
  if (active.size === 0) {
    process.on('SIGINT', onParentSignal);
    process.on('SIGTERM', onParentSignal);
    process.on('exit', onParentExit);
  }
  active.add(pid);
}

function untrack(pid: number): void {
  active.delete(pid);
  if (active.size === 0) {
    process.off('SIGINT', onParentSignal);
    process.off('SIGTERM', onParentSignal);
    process.off('exit', onParentExit);
  }
}

type ChildEnd = 'exited' | 'failed' | 'timeout' | 'aborted';

interface ChildRun {
  readonly entry: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly job: ChildJob;
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
  readonly logDir: string | undefined;
  readonly logName: string;
}

interface ChildResult {
  readonly end: ChildEnd;
  /** What the child wrote to its outcome pipe. Empty when it wrote too much. */
  readonly output: string;
  /** Whether the error output was kept. Undefined when no log directory was named. */
  readonly logKept: boolean | undefined;
}

/** How long the outcome pipe may stay open after the child has exited. */
const PIPE_GRACE_MS = 1000;

/**
 * Runs the child in its own process group. The whole group is stopped when the
 * child exits, at the time limit, on abort, and when the parent is stopped. A
 * program that leaves the group on purpose is not stopped: that needs a
 * container, which is the caller's to provide.
 *
 * The outcome comes back on a pipe only the child holds, with a token the
 * parent made for this run, so that nothing the pipeline starts can write it.
 * A process of the same user that can read the child's memory gets both the
 * token and the pipe. Only the caller's isolation stops that.
 */
function runChild(run: ChildRun): Promise<ChildResult> {
  return new Promise((resolve) => {
    const token = randomBytes(24).toString('hex');
    const child = spawn(process.execPath, [run.entry], {
      cwd: run.cwd,
      env: run.env,
      detached: true,
      stdio: ['pipe', 'ignore', run.logDir === undefined ? 'ignore' : 'pipe', 'pipe'],
    });
    const pid = child.pid;
    if (pid !== undefined) track(pid);
    let end: ChildEnd | undefined;
    const stop = (reason: ChildEnd): void => {
      end ??= reason;
      killGroup(pid);
    };
    const timer = setTimeout(() => stop('timeout'), run.timeoutMs);
    const onAbort = (): void => stop('aborted');
    if (run.signal?.aborted === true) onAbort();
    else run.signal?.addEventListener('abort', onAbort, { once: true });

    const chunks: Buffer[] = [];
    let received = 0;
    let overflow = false;
    const pipe = child.stdio[OUTCOME_FD];
    pipe?.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > MAX_OUTCOME_BYTES) overflow = true;
      else chunks.push(chunk);
    });
    pipe?.on('error', () => undefined);

    // Resolves once the log is known to be written or lost; stays pending when there is none.
    let closeLog: (() => Promise<boolean | undefined>) | undefined;
    if (run.logDir !== undefined && child.stderr !== null) {
      const file = join(run.logDir, `${run.logName}-${String(pid ?? 0)}.log`);
      const log = createWriteStream(file, { flags: 'wx', mode: 0o600 });
      let written = 0;
      // A log that cannot be written must not stop the run, but the record says so.
      const written$ = new Promise<boolean>((done) => {
        log.on('error', () => done(false));
        log.on('finish', () => done(true));
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (written >= MAX_LOG_BYTES) return;
        const part = chunk.subarray(0, MAX_LOG_BYTES - written);
        written += part.length;
        log.write(part);
      });
      child.stderr.on('end', () => log.end());
      closeLog = () => {
        log.end();
        // Unknown, not kept, when the log has not closed in time.
        const late = new Promise<undefined>((done) =>
          setTimeout(() => done(undefined), PIPE_GRACE_MS).unref(),
        );
        return Promise.race([written$, late]);
      };
    }

    let settled = false;
    const finish = (result: ChildEnd): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      run.signal?.removeEventListener('abort', onAbort);
      if (pid !== undefined) untrack(pid);
      const output = overflow ? '' : Buffer.concat(chunks).toString('utf8');
      const done = (logKept: boolean | undefined): void =>
        resolve({ end: end ?? result, output: unwrap(output, token), logKept });
      if (closeLog === undefined) done(undefined);
      else void closeLog().then(done);
    };
    child.on('error', () => finish('failed'));
    // `exit`, not `close`: something the child left behind may hold its error output open.
    child.on('exit', (code) => {
      // The run is over; a time limit reached while the pipe drains must not relabel it.
      clearTimeout(timer);
      // Anything the child started and left behind is stopped with it.
      killGroup(pid);
      const result: ChildEnd = code === 0 ? 'exited' : 'failed';
      const grace = setTimeout(() => finish(result), PIPE_GRACE_MS);
      pipe?.on('close', () => {
        clearTimeout(grace);
        finish(result);
      });
      if (pipe === null || pipe === undefined || pipe.destroyed) {
        clearTimeout(grace);
        finish(result);
      }
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(JSON.stringify({ ...run.job, token }));
  });
}

/** Returns the outcome text only when it came wrapped with this run's token. */
function unwrap(output: string, token: string): string {
  try {
    const parsed: unknown = JSON.parse(output);
    if (isRecord(parsed) && parsed['token'] === token && typeof parsed['outcome'] === 'string') {
      return parsed['outcome'];
    }
  } catch {
    // Not a wrapped outcome.
  }
  return '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : undefined;
}

function count(value: unknown): number | Unmeasured {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : UNMEASURED;
}

function flag(value: unknown): boolean | Unmeasured {
  return typeof value === 'boolean' ? value : UNMEASURED;
}

const PATCH_STATUSES: readonly PatchStatus[] = [
  'changes',
  'no_changes',
  'tampered',
  'oversize',
  'base_mismatch',
  'none',
  'error',
];
const PLAN_STATUSES: readonly PlanStatus[] = [
  'approved',
  'stubbed',
  'empty',
  'no_quorum',
  'unapproved',
  UNMEASURED,
];
const CHILD_ERROR_STAGES = ['none', 'prepare', 'pipeline'] as const satisfies readonly ErrorStage[];
const TASK_KEYS = ['pending', 'in_progress', 'review', 'done', 'rejected'] as const;

function taskCounts(value: unknown): TaskCounts | Unmeasured {
  if (!isRecord(value)) return UNMEASURED;
  const counts = { pending: 0, in_progress: 0, review: 0, done: 0, rejected: 0 };
  for (const key of TASK_KEYS) {
    const n = count(value[key]);
    if (n === UNMEASURED) return UNMEASURED;
    counts[key] = n;
  }
  return counts;
}

/**
 * With decompose stubbed there is at most one task. Counts of more are not
 * taken, and neither are counts of none: a run that stopped before its one
 * task then reads as unmeasured, not as a count of zero.
 */
function oneTask(counts: TaskCounts | Unmeasured): TaskCounts | Unmeasured {
  if (counts === UNMEASURED) return UNMEASURED;
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return total === 1 ? counts : UNMEASURED;
}

export interface ReadContext {
  readonly instanceId: string;
  readonly arm: AnyArmId;
  readonly baseCommit: string;
  readonly durationMs: number;
  /** The write scope the parent gave the run. Never taken from the child. */
  readonly writeScope?: WriteScope;
}

/**
 * Rebuilds an outcome from what the child wrote. Returns nothing unless the
 * text is one outcome for this instance and arm whose patch, status, size and
 * base commit agree with each other. Every field is read by name and checked;
 * anything else the child wrote is dropped. Identity, stub list, timing and
 * the SWE-bench verdict are set here.
 */
export function readOutcome(text: string, context: ReadContext): AblationOutcome | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed['prediction']) || !isRecord(parsed['record'])) return undefined;
  const patch = parsed['prediction']['model_patch'];
  const r = parsed['record'];
  if (typeof patch !== 'string') return undefined;
  const bytes = Buffer.byteLength(patch, 'utf8');
  if (bytes > MAX_PATCH_BYTES) return undefined;
  if (r['instanceId'] !== context.instanceId || r['arm'] !== context.arm) return undefined;

  const patchStatus = oneOf(r['patchStatus'], PATCH_STATUSES);
  // Only the parent can say a run timed out or was refused.
  const errorStage = oneOf(r['errorStage'], CHILD_ERROR_STAGES);
  if (patchStatus === undefined || errorStage === undefined || typeof r['pipelineThrew'] !== 'boolean') {
    return undefined;
  }
  // A patch comes only with the status that says there is one, and against this instance's base commit.
  if ((patch !== '') !== (patchStatus === 'changes')) return undefined;
  if (patchStatus === 'changes' && r['baseSha'] !== context.baseCommit) return undefined;
  if (r['pipelineThrew'] !== (errorStage !== 'none')) return undefined;

  const securityRan = flag(r['securityRan']);
  // A caller's bug, not a bad outcome: the stubs of an unknown arm would read as none.
  if (typeof context.arm !== 'string' || !isAnyArmId(context.arm)) {
    throw new Error('an outcome is read for an arm this runner does not know');
  }
  // Only the parent knows what a one-task arm was given to write, so it must say.
  if (isOneTaskArmId(context.arm) && context.writeScope === undefined) {
    throw new Error('an outcome of a one-task arm is read without its write scope');
  }
  const stubbed = anyStubbedStagesOf(context.arm);
  // A stage that was stubbed did not run, whatever the child says of it.
  const voteStubbed = stubbed.includes('vote');
  const planStatus = oneOf(r['planStatus'], PLAN_STATUSES) ?? UNMEASURED;
  const record: AblationRecord = {
    instanceId: context.instanceId,
    arm: context.arm,
    stubbed,
    writeScope: checkedWriteScope(context.writeScope),
    // A child cannot refuse a run: only the parent does, before a child exists.
    refusedFor: UNMEASURED,
    pipelineThrew: r['pipelineThrew'],
    errorStage,
    checkoutRemoved: UNMEASURED,
    isolation: UNMEASURED,
    agentFiles: UNMEASURED,
    passedEnv: UNMEASURED,
    homeSupplied: UNMEASURED,
    disabledClis: UNMEASURED,
    logKept: UNMEASURED,
    pipelineSelfReportedCompleted: flag(r['pipelineSelfReportedCompleted']),
    planStatus: planStatusUnderArm(planStatus, voteStubbed),
    voteIterations: voteStubbed ? UNMEASURED : count(r['voteIterations']),
    qaIterations: stubbed.includes('qaReview') ? UNMEASURED : count(r['qaIterations']),
    taskCounts: stubbed.includes('decompose')
      ? oneTask(taskCounts(r['taskCounts']))
      : taskCounts(r['taskCounts']),
    securityRan,
    ...(securityRan === true && typeof r['securityPassed'] === 'boolean'
      ? { securityPassed: r['securityPassed'] }
      : {}),
    acceptanceBinding: r['acceptanceBinding'] === 'host-owned' ? 'host-owned' : UNMEASURED,
    patchStatus,
    patchBytes:
      patchStatus === 'oversize'
        ? count(r['patchBytes']) === UNMEASURED
          ? 0
          : (r['patchBytes'] as number)
        : bytes,
    baseSha:
      typeof r['baseSha'] === 'string' && /^[0-9a-f]{40}$/.test(r['baseSha']) ? r['baseSha'] : UNMEASURED,
    isolationMode: oneOf(r['isolationMode'], ['os-sandbox', 'best-effort'] as const) ?? UNMEASURED,
    dependencies: oneOf(r['dependencies'], ['none', 'installed', 'failed'] as const) ?? UNMEASURED,
    warningCount: count(r['warningCount']) === UNMEASURED ? 0 : (r['warningCount'] as number),
    modelCalls: UNMEASURED,
    tokens: UNMEASURED,
    resolved: UNMEASURED,
    durationMs: context.durationMs,
  };
  return {
    prediction: {
      instance_id: context.instanceId,
      model_name_or_path: armModelName(context.arm),
      model_patch: patch,
    },
    record,
  };
}

/**
 * A home directory named by the caller must exist, and must not be the
 * operator's own or hold push access, unless the caller has accepted that
 * exposure by name. In a container or a virtual machine made for the runs, the
 * operator's own home is allowed, since that home is the one made for the run;
 * push access is still refused.
 */
export async function assertHome(home: string, isolation: Isolation): Promise<void> {
  const real = await realpath(home);
  if (isolation === 'login-exposure-accepted') return;
  // The operator's home may not resolve; then it cannot be the same directory.
  const own = await realpath(homedir()).catch(() => undefined);
  if (real === own && isolation !== 'container' && isolation !== 'vm') {
    throw new Error("the home directory for a run must not be the operator's own");
  }
  const found = PUSH_ACCESS.filter((name) => existsSync(join(real, name)));
  if (found.length > 0)
    throw new Error(`the home directory for a run holds push access: ${found.join(', ')}`);
}

/** Agent settings and instruction files at the top of a checkout. */
export function findAgentFiles(directory: string): { settings: string[]; instructions: string[] } {
  const present = (names: readonly string[]): string[] =>
    names.filter((name) => existsSync(join(directory, name)));
  return { settings: present(AGENT_SETTINGS), instructions: present(AGENT_INSTRUCTIONS) };
}

/** The most top-level names read from a checkout. One with more is refused without reading the rest. */
export const MAX_TOP_LEVEL_NAMES = 4096;

/**
 * The names at the top of a checkout that a one-task arm's task may write, and
 * how many were left out.
 *
 * Only plain files and directories are taken: a link, or anything else, is left
 * out and never followed. So is a name that is not text: it is read as bytes,
 * and one that does not come back the same from UTF-8 is not taken, since two
 * such names could otherwise read as one that is on no disk. Every name read
 * is either a path or counted as left out.
 *
 * A checkout with more than {@link MAX_TOP_LEVEL_NAMES} names is not listed:
 * `more` is then true, no path is given, and the counts say only that the
 * limit was passed.
 */
export function topLevelWritePaths(directory: string): {
  paths: string[];
  scope: WriteScope;
  more: boolean;
} {
  // Counted first, stopping just past the limit, so a checkout of a million names costs a few thousand reads.
  let count = 0;
  const dir = opendirSync(directory);
  try {
    while (count <= MAX_TOP_LEVEL_NAMES && dir.readSync() !== null) count += 1;
  } finally {
    dir.closeSync();
  }
  if (count > MAX_TOP_LEVEL_NAMES) {
    return { paths: [], scope: { paths: 0, leftOut: MAX_TOP_LEVEL_NAMES }, more: true };
  }
  const names: string[] = [];
  const entries = readdirSync(directory, { withFileTypes: true, encoding: 'buffer' });
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isDirectory()) continue;
    const name = entry.name.toString('utf8');
    if (Buffer.from(name, 'utf8').equals(entry.name)) names.push(name);
  }
  const { paths } = writePathsOf(names);
  return { paths, scope: { paths: paths.length, leftOut: entries.length - paths.length }, more: false };
}

/** Returns a function that runs one instance through one arm in a process of its own. */
export function createProcessRunner(
  config: ProcessConfig,
): (input: ProcessRunInput) => Promise<AblationOutcome> {
  if (!(ISOLATIONS as readonly string[]).includes(config.isolation)) {
    throw new Error(`a run needs a stated isolation: ${ISOLATIONS.join(', ')}`);
  }
  const now = config.now ?? Date.now;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const passEnv = config.passEnv ?? DEFAULT_PASS_ENV;
  // Fails here, before any run, when a refused name is listed.
  const disabledClis = checkedDisabledClis(config.disabledClis);
  childEnv({ data: '', tmp: '', home: '' }, passEnv, disabledClis);

  return async ({ instance, arm, options, signal }) => {
    const { instanceId, repo, baseCommit, problemStatement } = instance;
    assertInstanceId(instanceId);
    // The arm names a log file and picks the stubs, so a name from outside the list goes no further.
    if (typeof arm !== 'string' || !isAnyArmId(arm))
      throw new Error('a run names an arm this runner does not know');
    const started = now();
    const stamp = (outcome: AblationOutcome, extra: Partial<AblationRecord>): AblationOutcome => ({
      prediction: outcome.prediction,
      record: {
        ...outcome.record,
        isolation: config.isolation,
        passedEnv: passEnv.filter((name) => process.env[name] !== undefined),
        homeSupplied: config.home !== undefined,
        disabledClis,
        ...extra,
      },
    });
    const kept = (logKept: boolean | undefined): Partial<AblationRecord> =>
      logKept === undefined ? {} : { logKept };
    const errored = (
      stage: 'prepare' | 'timeout' | RefusalReason,
      writeScope?: WriteScope,
    ): AblationOutcome =>
      buildErroredOutcome({
        instanceId,
        arm: { id: arm, stubbed: anyStubbedStagesOf(arm) },
        durationMs: now() - started,
        ...(stage === 'prepare' || stage === 'timeout' ? { stage } : { stage: 'refused', refusedFor: stage }),
        ...(writeScope !== undefined ? { writeScope } : {}),
      });

    if (config.home !== undefined) await assertHome(config.home, config.isolation);
    if (config.logDir !== undefined) await mkdir(config.logDir, { recursive: true, mode: 0o700 });
    // One private directory per run holds everything, so nothing can be planted beside it.
    await mkdir(config.workRoot, { recursive: true });
    const root = await mkdtemp(join(config.workRoot, `${instanceId}-run-`));
    const dirs: RunDirs = {
      root,
      data: join(root, 'data'),
      tmp: join(root, 'tmp'),
      home: config.home ?? join(root, 'home'),
    };
    const removeAll = async (cloned?: ClonedInstance): Promise<boolean> => {
      const results = await Promise.allSettled([
        ...(cloned === undefined ? [] : [cloned.dispose()]),
        rm(root, { recursive: true, force: true }),
      ]);
      return results.every((result) => result.status === 'fulfilled');
    };

    let cloned: ClonedInstance;
    try {
      cloned = await config.clone({ instanceId, repo, baseCommit }, root, signal);
    } catch (error) {
      await removeAll();
      if (error instanceof WorkRootError) throw new HarnessFaultError(error.message);
      if (signal?.aborted === true) throw new Error('the run was cancelled', { cause: error });
      return stamp(errored('prepare'), {});
    }

    let outcome: AblationOutcome;
    try {
      if (dirname(cloned.directory) !== root) {
        throw new HarnessFaultError('the clone is not inside the run directory');
      }
      const agentFiles = findAgentFiles(cloned.directory);
      const found = [...agentFiles.settings, ...agentFiles.instructions];
      // Decided here, before any agent runs, from the checkout as it was cloned.
      const writable = isOneTaskArmId(arm) ? topLevelWritePaths(cloned.directory) : undefined;
      const scope = writable?.scope;
      if (agentFiles.settings.length > 0) {
        outcome = stamp(errored('agent_settings', scope), { agentFiles: found });
      } else if (writable !== undefined && (writable.more || writable.paths.length > MAX_WRITE_PATHS)) {
        // More than the one task may be given. The list is not cut to fit.
        outcome = stamp(errored('too_many_write_paths', scope), { agentFiles: found });
      } else if (writable?.paths.length === 0) {
        // No path to give the one task: the arm cannot run on this checkout.
        outcome = stamp(errored('no_write_path', scope), { agentFiles: found });
      } else {
        for (const path of [dirs.data, dirs.tmp, ...(config.home === undefined ? [dirs.home] : [])]) {
          await mkdir(path, { mode: 0o700 });
        }
        const job: ChildJob = {
          instanceId,
          repo,
          baseCommit,
          problemStatement,
          arm,
          ...(writable !== undefined ? { writePaths: writable.paths } : {}),
          ...(options !== undefined ? { options } : {}),
          ...(config.stageSettings !== undefined ? { stageSettings: config.stageSettings } : {}),
        };
        const { end, output, logKept } = await runChild({
          entry: config.childEntry,
          cwd: cloned.directory,
          env: childEnv(dirs, passEnv, disabledClis),
          job,
          timeoutMs,
          signal,
          logDir: config.logDir,
          logName: `${instanceId}-${arm}-${String(started)}`,
        });
        if (end === 'aborted') throw new HarnessFaultError('the run was cancelled');
        if (end === 'timeout') {
          outcome = stamp(errored('timeout', scope), { agentFiles: found, ...kept(logKept) });
        } else {
          const read =
            end === 'exited' && output !== ''
              ? readOutcome(output, {
                  instanceId,
                  arm,
                  baseCommit,
                  durationMs: now() - started,
                  ...(scope !== undefined ? { writeScope: scope } : {}),
                })
              : undefined;
          // The runner in the child records a failing pipeline itself, so anything else is a harness fault.
          if (read === undefined)
            throw new HarnessFaultError('the child process did not return a usable outcome');
          outcome = stamp(read, { agentFiles: found, ...kept(logKept) });
        }
      }
    } catch (error) {
      await removeAll(cloned);
      throw error;
    }
    const removed = await removeAll(cloned);
    return stamp(outcome, { checkoutRemoved: removed });
  };
}

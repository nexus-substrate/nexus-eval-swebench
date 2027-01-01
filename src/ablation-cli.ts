/**
 * Command line of the ablation: reads a file of instances, and runs each one
 * under each arm through the process runner and the batch.
 *
 * Without `--confirm-model-calls` it prints what it would run and starts
 * nothing. With it, every run calls models.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, basename, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

import { type BatchInput, type BatchSummary, PILOT_LIMIT, assertBatch } from './ablation-batch.js';
import { assertCheckout } from './ablation-checkout.js';
import { mirrorPath } from './ablation-mirror.js';
import type { ProcessConfig } from './ablation-process.js';
import { ISOLATIONS, type Isolation, TASK_FIELDS, assertInstanceId } from './ablation-record.js';
import { ALL_ARM_IDS, type AnyArmId, isAnyArmId } from './arms.js';
import type { SweBenchInstance } from './types.js';

/** The file whoever sets up a virtual machine for runs makes in it, as root. */
export const VM_MARKER = '/etc/nexus-eval-vm';

export const ABLATION_HELP = `nexus-eval-ablation: run SWE-bench instances through nexus-agents arms

Usage:
  nexus-eval-ablation --instances <file> --arms <a,b> --out <dir> --work-root <dir> --isolation <kind> [options]

Required:
  --instances <file>      JSON lines; each line has instance_id, repo, base_commit, problem_statement.
                          A line with any other field but version, created_at and
                          environment_setup_commit is refused: strip the fix, tests and hints first.
  --arms <list>           Comma-separated: ${ALL_ARM_IDS.join(', ')}.
  --out <dir>             Output directory (outcomes, records, predictions, manifest).
  --work-root <dir>       Scratch directory for checkouts. Must not be inside a repository.
  --isolation <kind>      ${ISOLATIONS.join(' | ')}.
                          'container' and 'vm' are refused when no sign of one is found;
                          'vm' also needs the marker file ${VM_MARKER}
                          (a guard against accidents, not a proof).

Options:
  --mirror <dir>          Take repositories from this local mirror instead of GitHub. Build it with
                          nexus-eval-ablation-mirror: it must hold only each task's base commit.
  --home <dir>            Home directory for the runs (the one holding the CLI logins). The run's
                          agents can read it. Default: a fresh empty directory per run.
  --disable-cli <list>    Comma-separated CLI slots the pipeline must not use, e.g. opencode.
  --timeout-ms <n>        Limit for one run. Default: one hour.
  --log-dir <dir>         Keep each run's error output here.
  --quick                 Three voters instead of seven.
  --expect-outcomes-sha256 <hex>
                          Resume only if the outcomes file still has this fingerprint,
                          as an earlier call printed it.
  --approved-by <text>    Who approved a batch larger than ${String(PILOT_LIMIT.instances)} instances x ${String(PILOT_LIMIT.arms)} arms.
  --confirm-model-calls   Start the runs. Without it the plan is printed and nothing runs.
  --help
`;

/** What one call of the command line asked for. */
export interface AblationPlan {
  /** The instances file, as a full path. */
  readonly instancesFile: string;
  readonly instances: readonly SweBenchInstance[];
  readonly arms: readonly AnyArmId[];
  readonly outDir: string;
  readonly workRoot: string;
  readonly isolation: Isolation;
  readonly home?: string;
  /** A local mirror to take repositories from, as a full path. */
  readonly mirror?: string;
  readonly disabledClis: readonly string[];
  readonly timeoutMs?: number;
  readonly logDir?: string;
  readonly quick: boolean;
  readonly approvedBy?: string;
  readonly expectOutcomesSha256?: string;
  readonly confirmed: boolean;
}

/** The parts of the system the command line reaches, so tests can stand in for them. */
export interface AblationCliDeps {
  readonly readFile: (path: string) => string;
  /** True when this process runs inside a container. */
  readonly inContainer: () => boolean;
  /** True when this process runs inside a virtual machine. */
  readonly inVm: () => boolean;
  /** True when an SSH agent is reachable from this process. */
  readonly sshAgent: () => boolean;
  /** The path with links followed, as far as it exists. */
  readonly realPath: (path: string) => string;
  /** Refuses a home directory that is missing or holds push access. `assertHome` in a real run. */
  readonly assertHome: (home: string, isolation: Isolation) => Promise<void>;
  /** Refuses a work root inside a repository. `assertOutsideRepository` in a real run. */
  readonly assertWorkRoot: (workRoot: string) => Promise<void>;
  /** True when something is at the path. */
  readonly exists: (path: string) => boolean;
  /** Builds the function that runs one instance under one arm. */
  readonly createRunner: (
    config: Omit<ProcessConfig, 'clone' | 'childEntry'>,
    /** The local mirror to take repositories from, when one was named. */
    mirror?: string,
  ) => BatchInput['runOne'];
  readonly runBatch: (input: BatchInput) => Promise<BatchSummary>;
  readonly write: (text: string) => void;
  readonly signal?: AbortSignal;
}

/**
 * Looks for a sign of a container: the file Docker or Podman leaves, or the
 * variable Kubernetes sets. Anyone can make these, so it guards against
 * accidents only.
 */
export function inContainer(
  exists: (path: string) => boolean = existsSync,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    exists('/.dockerenv') || exists('/run/.containerenv') || (env['KUBERNETES_SERVICE_HOST'] ?? '') !== ''
  );
}

/**
 * Looks for a virtual machine that was set up for runs: the flag a hypervisor
 * sets on the guest's processors (x86) or the hypervisor entry Linux shows,
 * and the marker file its operator made. A KVM host has no such flag. Many
 * machines people work on are virtual too, which is why the marker is asked
 * for. It guards against accidents only.
 */

export function inVm(
  read: (path: string) => string = (path) => readFileSync(path, 'utf8'),
  exists: (path: string) => boolean = existsSync,
): boolean {
  if (!exists(VM_MARKER)) return false;
  if (exists('/sys/hypervisor/type')) return true;
  try {
    return /^flags\s*:.*\bhypervisor\b/m.test(read('/proc/cpuinfo'));
  } catch {
    return false;
  }
}

/** Follows links in the part of a path that exists, and keeps the rest as written. */
export function realPathOf(path: string): string {
  const full = resolve(path);
  if (existsSync(full)) return realpathSync(full);
  const parent = dirname(full);
  return parent === full ? full : join(realPathOf(parent), basename(full));
}

function within(inner: string, outer: string): boolean {
  return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}

/**
 * Results, logs and the instances file must be out of reach of the directories
 * a run's agents work in. The same user can still read them; only the
 * container's mounts stop that.
 */
export function assertApart(plan: AblationPlan, realPath: (path: string) => string): void {
  const reach = [
    ['--work-root', plan.workRoot],
    ...(plan.home !== undefined ? [['--home', plan.home]] : []),
  ].map(([flag, path]) => [flag, realPath(path as string)] as const);
  const kept = [
    ['--out', plan.outDir],
    ['--instances', plan.instancesFile],
    ...(plan.logDir !== undefined ? [['--log-dir', plan.logDir]] : []),
    ...(plan.mirror !== undefined ? [['--mirror', plan.mirror]] : []),
  ].map(([flag, path]) => [flag, realPath(path as string)] as const);
  for (const [keptFlag, keptPath] of kept) {
    for (const [reachFlag, reachPath] of reach) {
      if (within(keptPath, reachPath)) throw new Error(`${keptFlag} must not be inside ${reachFlag}`);
      // The instances file is a file, so nothing can be inside it.
      if (keptFlag !== '--instances' && within(reachPath, keptPath)) {
        throw new Error(`${reachFlag} must not be inside ${keptFlag}`);
      }
    }
  }
  const [work, home] = reach;
  if (work !== undefined && home !== undefined && (within(work[1], home[1]) || within(home[1], work[1]))) {
    throw new Error('--work-root and --home must not be inside one another');
  }
}

/**
 * The only fields a row may have. Datasets name the fix, the tests and hints
 * in many ways, so everything not listed is refused.
 */
const ALLOWED_FIELDS = new Set<string>(TASK_FIELDS);

/** The longest delay a timer takes; a longer one would fire at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;

function text(value: unknown, name: string, line: number): string {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`instances line ${String(line)}: ${name} is missing or not text`);
  }
  return value;
}

/**
 * Reads instances from JSON lines. A row that carries the reference fix, the
 * tests or hints is refused: a run's agents work as the same user and could
 * open the file, so only a stripped file may be used.
 */
export function parseInstances(content: string): SweBenchInstance[] {
  const instances: SweBenchInstance[] = [];
  const seen = new Set<string>();
  content
    .replace(/^\uFEFF/, '')
    .split('\n')
    .forEach((raw, index) => {
      if (raw.trim() === '') return;
      const line = index + 1;
      let row: unknown;
      try {
        row = JSON.parse(raw);
      } catch {
        throw new Error(`instances line ${String(line)}: not JSON`);
      }
      if (typeof row !== 'object' || row === null || Array.isArray(row)) {
        throw new Error(`instances line ${String(line)}: not an object`);
      }
      const fields = row as Record<string, unknown>;
      const answers = Object.keys(fields).filter((name) => !ALLOWED_FIELDS.has(name));
      if (answers.length > 0) {
        throw new Error(
          `instances line ${String(line)}: carries ${answers.join(', ')}; a row may hold only ${[...ALLOWED_FIELDS].join(', ')}`,
        );
      }
      const instanceId = text(fields['instance_id'], 'instance_id', line);
      assertInstanceId(instanceId);
      if (seen.has(instanceId))
        throw new Error(`instances line ${String(line)}: ${instanceId} is listed twice`);
      seen.add(instanceId);
      const repo = text(fields['repo'], 'repo', line);
      const baseCommit = text(fields['base_commit'], 'base_commit', line);
      try {
        assertCheckout({ instanceId, repo, baseCommit });
      } catch (error) {
        throw new Error(`instances line ${String(line)}: ${(error as Error).message}`, { cause: error });
      }
      instances.push({
        instanceId,
        repo,
        baseCommit,
        problemStatement: text(fields['problem_statement'], 'problem_statement', line),
        testPatch: '',
        patch: '',
      });
    });
  if (instances.length === 0) throw new Error('the instances file holds no instance');
  return instances;
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

function required(value: string | undefined, flag: string): string {
  if (value === undefined || value === '') throw new Error(`${flag} is required`);
  return value;
}

function parseArms(value: string | undefined): AnyArmId[] {
  const names = list(required(value, '--arms'));
  const arms: AnyArmId[] = [];
  for (const name of names) {
    if (!isAnyArmId(name))
      throw new Error(`unknown arm ${JSON.stringify(name)}; known: ${ALL_ARM_IDS.join(', ')}`);
    if (arms.includes(name)) throw new Error(`arm ${name} is listed twice`);
    arms.push(name);
  }
  return arms;
}

function parseTimeout(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value)) throw new Error('--timeout-ms must be a whole number above zero');
  if (Number(value) > MAX_TIMEOUT_MS) {
    throw new Error(`--timeout-ms must be at most ${String(MAX_TIMEOUT_MS)}`);
  }
  return Number(value);
}

/** Turns arguments into a plan. Returns `'help'` when help was asked for. */
export function parseAblationArgs(
  args: readonly string[],
  readFile: (path: string) => string,
): AblationPlan | 'help' {
  const { values } = parseArgs({
    args: [...args],
    options: {
      instances: { type: 'string' },
      arms: { type: 'string' },
      out: { type: 'string' },
      'work-root': { type: 'string' },
      isolation: { type: 'string' },
      home: { type: 'string' },
      mirror: { type: 'string' },
      'disable-cli': { type: 'string' },
      'timeout-ms': { type: 'string' },
      'log-dir': { type: 'string' },
      quick: { type: 'boolean', default: false },
      'approved-by': { type: 'string' },
      'expect-outcomes-sha256': { type: 'string' },
      'confirm-model-calls': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    allowPositionals: false,
    strict: true,
  });
  if (values.help) return 'help';

  const isolation = required(values.isolation, '--isolation');
  if (!(ISOLATIONS as readonly string[]).includes(isolation)) {
    throw new Error(`unknown isolation ${JSON.stringify(isolation)}; known: ${ISOLATIONS.join(', ')}`);
  }
  const timeoutMs = parseTimeout(values['timeout-ms']);
  const expected = values['expect-outcomes-sha256'];
  if (expected !== undefined && !/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error('--expect-outcomes-sha256 must be 64 lowercase hex digits');
  }
  const instancesFile = resolve(required(values.instances, '--instances'));
  return {
    instancesFile,
    instances: parseInstances(readFile(instancesFile)),
    arms: parseArms(values.arms),
    outDir: resolve(required(values.out, '--out')),
    workRoot: resolve(required(values['work-root'], '--work-root')),
    isolation: isolation as Isolation,
    ...(values.home !== undefined && { home: resolve(values.home) }),
    ...(values.mirror !== undefined && { mirror: resolve(values.mirror) }),
    disabledClis: list(values['disable-cli']),
    ...(timeoutMs !== undefined && { timeoutMs }),
    ...(values['log-dir'] !== undefined && { logDir: resolve(values['log-dir']) }),
    quick: values.quick,
    ...(values['approved-by'] !== undefined && { approvedBy: values['approved-by'] }),
    ...(expected !== undefined && { expectOutcomesSha256: expected }),
    confirmed: values['confirm-model-calls'],
  };
}

function describe(plan: AblationPlan): string {
  const runs = plan.instances.length * plan.arms.length;
  return [
    `instances: ${String(plan.instances.length)} (${plan.instances.map((one) => one.instanceId).join(', ')})`,
    `arms: ${plan.arms.join(', ')}`,
    `runs: ${String(runs)}, each one calls models`,
    `isolation: ${plan.isolation}`,
    `home: ${plan.home ?? 'a fresh empty directory per run'}`,
    `repositories from: ${plan.mirror ?? 'GitHub'}`,
    `CLI slots switched off: ${plan.disabledClis.length > 0 ? plan.disabledClis.join(', ') : 'none'}`,
    `voters, in the arms that hold a vote: ${plan.quick ? 'three' : 'seven'}`,
    `approved by: ${plan.approvedBy ?? 'nobody (pilot size)'}`,
    `output: ${plan.outDir}`,
    '',
  ].join('\n');
}

/** Runs the command line. Returns the exit code. */
export async function runAblationCli(args: readonly string[], deps: AblationCliDeps): Promise<number> {
  const plan = parseAblationArgs(args, deps.readFile);
  if (plan === 'help') {
    deps.write(ABLATION_HELP);
    return 0;
  }
  if (plan.isolation === 'container' && !deps.inContainer()) {
    throw new Error(
      '--isolation container was stated, but no sign of a container was found ' +
        '(no /.dockerenv, no /run/.containerenv, no KUBERNETES_SERVICE_HOST)',
    );
  }
  // The agents run as this user and could use the agent's keys, whatever the child is given.
  if (deps.sshAgent()) {
    throw new Error('an SSH agent is reachable (SSH_AUTH_SOCK is set); start the run without one');
  }
  if (plan.isolation === 'vm' && !deps.inVm()) {
    throw new Error(
      '--isolation vm was stated, but this is not a virtual machine set up for runs: it needs the file ' +
        `${VM_MARKER}, made by whoever set the machine up, and a hypervisor flag in /proc/cpuinfo ` +
        '(x86 only) or /sys/hypervisor/type',
    );
  }
  // Everything is checked before anything is printed, so a refused setting stops a dry run too.
  const batch = {
    instances: plan.instances,
    arms: plan.arms,
    ...(plan.approvedBy !== undefined && { approvedBy: plan.approvedBy }),
  };
  assertBatch(batch);
  assertApart(plan, deps.realPath);
  const mirror = plan.mirror;
  if (mirror !== undefined) {
    const missing = plan.instances.filter(
      (one) => !deps.exists(mirrorPath(mirror, one.repo, one.baseCommit)),
    );
    if (missing.length > 0) {
      throw new Error(`--mirror lacks ${missing.map((one) => one.instanceId).join(', ')}`);
    }
  }
  await deps.assertWorkRoot(plan.workRoot);
  if (plan.home !== undefined) await deps.assertHome(plan.home, plan.isolation);
  const runOne = deps.createRunner(
    {
      workRoot: plan.workRoot,
      isolation: plan.isolation,
      disabledClis: plan.disabledClis,
      stageSettings: { quickMode: plan.quick },
      ...(plan.home !== undefined && { home: plan.home }),
      ...(plan.timeoutMs !== undefined && { timeoutMs: plan.timeoutMs }),
      ...(plan.logDir !== undefined && { logDir: plan.logDir }),
    },
    plan.mirror,
  );
  deps.write(describe(plan));
  if (!plan.confirmed) {
    deps.write('Nothing was run. Add --confirm-model-calls to start.\n');
    return 0;
  }
  const summary = await deps.runBatch({
    ...batch,
    runOne,
    outDir: plan.outDir,
    ...(plan.expectOutcomesSha256 !== undefined && { expectOutcomesSha256: plan.expectOutcomesSha256 }),
    ...(deps.signal !== undefined && { signal: deps.signal }),
  });
  deps.write(
    `ran ${String(summary.ran)}, skipped ${String(summary.skipped)}${summary.cancelled ? ', cancelled' : ''}\n`,
  );
  // For the operator to note somewhere the runs cannot reach.
  deps.write(`outcomes sha256: ${summary.outcomesSha256}\n`);
  if (summary.outcomesTampered) {
    deps.write(
      'THE OUTCOMES FILE WAS CHANGED DURING THE RUN by something other than this command. Do not use it.\n',
    );
    return 4;
  }
  return summary.cancelled ? 130 : 0;
}

/** Reads a file as text, for the real command line. */
export function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

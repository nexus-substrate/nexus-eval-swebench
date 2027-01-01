/**
 * Command line of the ablation: reads a file of instances, and runs each one
 * under each arm through the process runner and the batch.
 *
 * Without `--confirm-model-calls` it prints what it would run and starts
 * nothing. With it, every run calls models.
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { type BatchInput, type BatchSummary, PILOT_LIMIT } from './ablation-batch.js';
import type { ProcessConfig } from './ablation-process.js';
import { ISOLATIONS, type Isolation, assertInstanceId } from './ablation-record.js';
import { ARM_IDS, type ArmId, isArmId } from './arms.js';
import type { SweBenchInstance } from './types.js';

export const ABLATION_HELP = `nexus-eval-ablation: run SWE-bench instances through nexus-agents arms

Usage:
  nexus-eval-ablation --instances <file> --arms <a,b> --out <dir> --work-root <dir> --isolation <kind> [options]

Required:
  --instances <file>      JSON lines; each line has instance_id, repo, base_commit, problem_statement.
  --arms <list>           Comma-separated: ${ARM_IDS.join(', ')}.
  --out <dir>             Output directory (outcomes, records, predictions, manifest).
  --work-root <dir>       Scratch directory for checkouts. Must not be inside a repository.
  --isolation <kind>      ${ISOLATIONS.join(' | ')}. 'container' is refused outside a container.

Options:
  --home <dir>            Home directory for the runs (the one holding the CLI logins).
  --disable-cli <list>    Comma-separated CLI slots the pipeline must not use, e.g. opencode.
  --timeout-ms <n>        Limit for one run. Default: one hour.
  --log-dir <dir>         Keep each run's error output here.
  --quick                 Three voters instead of seven.
  --approved-by <text>    Who approved a batch larger than ${String(PILOT_LIMIT.instances)} instances x ${String(PILOT_LIMIT.arms)} arms.
  --confirm-model-calls   Start the runs. Without it the plan is printed and nothing runs.
  --help
`;

/** What one call of the command line asked for. */
export interface AblationPlan {
  readonly instances: readonly SweBenchInstance[];
  readonly arms: readonly ArmId[];
  readonly outDir: string;
  readonly workRoot: string;
  readonly isolation: Isolation;
  readonly home?: string;
  readonly disabledClis: readonly string[];
  readonly timeoutMs?: number;
  readonly logDir?: string;
  readonly quick: boolean;
  readonly approvedBy?: string;
  readonly confirmed: boolean;
}

/** The parts of the system the command line reaches, so tests can stand in for them. */
export interface AblationCliDeps {
  readonly readFile: (path: string) => string;
  /** True when this process runs inside a container. */
  readonly inContainer: () => boolean;
  /** Builds the function that runs one instance under one arm. */
  readonly createRunner: (config: Omit<ProcessConfig, 'clone' | 'childEntry'>) => BatchInput['runOne'];
  readonly runBatch: (input: BatchInput) => Promise<BatchSummary>;
  readonly write: (text: string) => void;
  readonly signal?: AbortSignal;
}

/** Docker and Podman each leave one of these files in a container. */
export function inContainer(): boolean {
  return existsSync('/.dockerenv') || existsSync('/run/.containerenv');
}

function text(value: unknown, name: string, line: number): string {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`instances line ${String(line)}: ${name} is missing or not text`);
  }
  return value;
}

/**
 * Reads instances from JSON lines. The reference fix and the test patch are
 * left out on purpose: nothing in a run may see them.
 */
export function parseInstances(content: string): SweBenchInstance[] {
  const instances: SweBenchInstance[] = [];
  const seen = new Set<string>();
  content.split('\n').forEach((raw, index) => {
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
    const instanceId = text(fields['instance_id'], 'instance_id', line);
    assertInstanceId(instanceId);
    if (seen.has(instanceId))
      throw new Error(`instances line ${String(line)}: ${instanceId} is listed twice`);
    seen.add(instanceId);
    instances.push({
      instanceId,
      repo: text(fields['repo'], 'repo', line),
      baseCommit: text(fields['base_commit'], 'base_commit', line),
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

function parseArms(value: string | undefined): ArmId[] {
  const names = list(required(value, '--arms'));
  const arms: ArmId[] = [];
  for (const name of names) {
    if (!isArmId(name)) throw new Error(`unknown arm ${JSON.stringify(name)}; known: ${ARM_IDS.join(', ')}`);
    if (arms.includes(name)) throw new Error(`arm ${name} is listed twice`);
    arms.push(name);
  }
  return arms;
}

function parseTimeout(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value)) throw new Error('--timeout-ms must be a whole number above zero');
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
      'disable-cli': { type: 'string' },
      'timeout-ms': { type: 'string' },
      'log-dir': { type: 'string' },
      quick: { type: 'boolean', default: false },
      'approved-by': { type: 'string' },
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
  return {
    instances: parseInstances(readFile(required(values.instances, '--instances'))),
    arms: parseArms(values.arms),
    outDir: resolve(required(values.out, '--out')),
    workRoot: resolve(required(values['work-root'], '--work-root')),
    isolation: isolation as Isolation,
    ...(values.home !== undefined && { home: resolve(values.home) }),
    disabledClis: list(values['disable-cli']),
    ...(timeoutMs !== undefined && { timeoutMs }),
    ...(values['log-dir'] !== undefined && { logDir: resolve(values['log-dir']) }),
    quick: values.quick,
    ...(values['approved-by'] !== undefined && { approvedBy: values['approved-by'] }),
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
    `CLI slots switched off: ${plan.disabledClis.length > 0 ? plan.disabledClis.join(', ') : 'none'}`,
    `voters: ${plan.quick ? 'three' : 'seven'}`,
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
    throw new Error('--isolation container was stated, but this process is not in a container');
  }
  // Built before anything is printed, so a refused setting stops a dry run too.
  const runOne = deps.createRunner({
    workRoot: plan.workRoot,
    isolation: plan.isolation,
    disabledClis: plan.disabledClis,
    stageSettings: { quickMode: plan.quick },
    ...(plan.home !== undefined && { home: plan.home }),
    ...(plan.timeoutMs !== undefined && { timeoutMs: plan.timeoutMs }),
    ...(plan.logDir !== undefined && { logDir: plan.logDir }),
  });
  deps.write(describe(plan));
  if (!plan.confirmed) {
    deps.write('Nothing was run. Add --confirm-model-calls to start.\n');
    return 0;
  }
  const summary = await deps.runBatch({
    instances: plan.instances,
    arms: plan.arms,
    runOne,
    outDir: plan.outDir,
    ...(plan.approvedBy !== undefined && { approvedBy: plan.approvedBy }),
    ...(deps.signal !== undefined && { signal: deps.signal }),
  });
  deps.write(
    `ran ${String(summary.ran)}, skipped ${String(summary.skipped)}${summary.cancelled ? ', cancelled' : ''}\n`,
  );
  return summary.cancelled ? 130 : 0;
}

/** Reads a file as text, for the real command line. */
export function readText(path: string): string {
  return readFileSync(path, 'utf8');
}

/**
 * The command that reads what one run of the SWE-bench evaluation left behind
 * and writes a verdict for each patch that was submitted to it. The rules are
 * in `ablation-report.ts`; see `docs/ablation-scoring-design.md`.
 *
 * The run directory comes out of the machine that ran the tests, so everything
 * in it is untrusted. Which patches were submitted is taken from the caller's
 * own `runs.jsonl`, written by `nexus-eval-ablation-score-prep`, never from the
 * run directory. Paths into the run directory are built only from checked ids
 * and fixed names. Before a file is read, its directory is resolved and must be
 * inside the run directory, and the file itself must not be a link. That is
 * checked a moment before the read and not held across it, and a hard link to
 * a file elsewhere is read like any file. What is read never leaves this
 * command: only a verdict from a fixed list does.
 *
 * It runs no program and calls no model. It has been tried on made-up files
 * only, never on files the evaluation wrote.
 *
 * @module ablation-score-read
 */

import { createHash } from 'node:crypto';
import { dirname, join, sep } from 'node:path';

import { armModelName, assertInstanceId, jsonLine } from './ablation-record.js';
import { openScoringRun } from './ablation-report.js';
import type { TaskFault, TaskVerdict } from './ablation-report.js';
import { assertApart } from './ablation-score-prep.js';
import { ALL_ARM_IDS, isAnyArmId } from './arms.js';
import type { AnyArmId } from './arms.js';

export const SCORE_READ_HELP = `nexus-eval-ablation-score-read: read the verdicts of one scoring run

Usage:
  nexus-eval-ablation-score-read --run-dir <dir> --run-id <id> --arm <arm> --runs <file>
                                 --timeout <seconds> --out <new dir>

  --run-dir <dir>      The directory the evaluation was run in, as brought out of the scoring machine.
  --run-id <id>        The run id the evaluation was given. One run id, one directory, used once.
  --arm <arm>          The arm whose predictions were scored. One of: ${ALL_ARM_IDS.join(', ')}.
  --runs <file>        runs.jsonl as nexus-eval-ablation-score-prep wrote it. Your own copy.
  --timeout <seconds>  The --timeout the evaluation was given.
  --out <new dir>      Where to write. It must not exist, and must be apart from --run-dir.
  --help               Print this and exit.

Writes verdicts.jsonl and read-summary.json.
Exit 0: every submitted patch has a verdict and no task was out of place.
Exit 3: written, but something about a task did not add up, or a file of a task could not
        be read; see read-summary.json.
Exit 2: refused or failed: bad arguments, a summary that is missing or cannot be used, or a
        failure while writing, which leaves --out incomplete and says so.
It scores nothing itself and calls no model. A resolved verdict is the evaluation's, read from
test output a patch controls; this command cannot tell a forged one.
`;

const MAX_RUNS_BYTES = 64 * 1024 * 1024;
const MAX_SUMMARY_BYTES = 64 * 1024 * 1024;
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const MAX_LOG_BYTES = 64 * 1024 * 1024;

export interface ScoreReadDeps {
  /** The bytes of a plain file, at most `maxBytes`; undefined when nothing is at the path. Rejects otherwise. */
  readonly readPlainIfThere: (path: string, maxBytes: number) => Promise<Uint8Array | undefined>;
  /** The path with every link resolved as the system resolves it; undefined when it does not exist. */
  readonly realPathIfThere: (path: string) => string | undefined;
  readonly makeNewDir: (path: string) => Promise<void>;
  readonly writeNew: (path: string, text: string) => Promise<void>;
  readonly write: (text: string) => void;
}

interface Plan {
  readonly runDir: string;
  readonly runId: string;
  readonly arm: AnyArmId;
  readonly runs: string;
  readonly timeoutSeconds: number;
  readonly out: string;
}

const FLAGS = ['--run-dir', '--run-id', '--arm', '--runs', '--timeout', '--out'] as const;
type Flag = (typeof FLAGS)[number];
const isFlag = (arg: string): arg is Flag => (FLAGS as readonly string[]).includes(arg);

/** A run id becomes a directory name and part of a file name, so it is held to plain characters. */
export const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function parseArgs(args: readonly string[]): Plan {
  const values = new Map<Flag, string>();
  for (let at = 0; at < args.length; at += 2) {
    const arg = args[at] ?? '';
    if (!isFlag(arg)) throw new Error('unknown argument; see --help');
    const value = args[at + 1];
    if (value === undefined || value === '' || value.startsWith('--'))
      throw new Error(`${arg} needs a value`);
    if (values.has(arg)) throw new Error(`${arg} is given twice`);
    values.set(arg, value);
  }
  const need = (flag: Flag): string => {
    const value = values.get(flag);
    if (value === undefined) throw new Error(`${flag} is required`);
    return value;
  };
  const runId = need('--run-id');
  if (!RUN_ID.test(runId)) {
    throw new Error(
      '--run-id must be at most 64 letters, digits, ".", "_" or "-", and start with a letter or digit',
    );
  }
  const arm = need('--arm');
  if (!isAnyArmId(arm)) throw new Error('--arm names an arm that is not known');
  const timeout = need('--timeout');
  if (!/^[1-9][0-9]{0,6}$/.test(timeout)) throw new Error('--timeout must be a whole number of seconds');
  return {
    runDir: need('--run-dir'),
    runId,
    arm,
    runs: need('--runs'),
    timeoutSeconds: Number(timeout),
    out: need('--out'),
  };
}

function decode(bytes: Uint8Array, what: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${what} is not UTF-8 text`);
  }
}

/** The ids of the arm's runs that score-prep marked for scoring, in file order. */
function submittedOf(text: string, arm: AnyArmId): string[] {
  const ids: string[] = [];
  text.split('\n').forEach((line, index) => {
    const row = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (row === '') return;
    const where = `runs line ${String(index + 1)}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row);
    } catch {
      throw new Error(`${where}: not JSON`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${where}: not an object`);
    }
    const { instanceId, arm: rowArm, state } = parsed as Record<string, unknown>;
    if (typeof instanceId !== 'string' || typeof rowArm !== 'string' || typeof state !== 'string') {
      throw new Error(`${where}: not a run as score-prep writes one`);
    }
    if (rowArm !== arm || state !== 'to_score') return;
    assertInstanceId(instanceId);
    ids.push(instanceId);
  });
  return ids;
}

export async function runScoreReadCli(args: readonly string[], deps: ScoreReadDeps): Promise<number> {
  if (args.length === 1 && args[0] === '--help') {
    deps.write(SCORE_READ_HELP);
    return 0;
  }
  const plan = parseArgs(args);
  const exists = (path: string): string => {
    const real = deps.realPathIfThere(path);
    if (real === undefined) throw new Error('a directory that was named does not exist');
    return real;
  };
  try {
    assertApart(plan.runDir, plan.out, exists);
  } catch (error) {
    // The shared check words its refusal for another command's flags.
    if (error instanceof Error && error.message.includes('must be apart')) {
      throw new Error('--out and --run-dir must be apart', { cause: error });
    }
    throw error;
  }
  const realRunDir = exists(plan.runDir);

  const runsBytes = await deps.readPlainIfThere(plan.runs, MAX_RUNS_BYTES);
  if (runsBytes === undefined) throw new Error('the runs file is not there');
  const submitted = submittedOf(decode(runsBytes, 'the runs file'), plan.arm);
  // Written beside every verdict, so that a verdict cannot be counted with the runs of another batch.
  const runsSha256 = createHash('sha256').update(runsBytes).digest('hex');
  if (submitted.length === 0) throw new Error('the runs file marks no run of this arm for scoring');

  /** A file of the run directory, read only when its directory really is inside the run directory. */
  const readInside = async (path: string, maxBytes: number): Promise<Uint8Array | undefined> => {
    const realDir = deps.realPathIfThere(dirname(path));
    if (realDir === undefined) return undefined;
    const base = realRunDir.endsWith(sep) ? realRunDir : realRunDir + sep;
    if (realDir !== realRunDir && !realDir.startsWith(base)) {
      throw new Error('a directory of the run leads outside the run directory');
    }
    return deps.readPlainIfThere(path, maxBytes);
  };

  // The evaluation replaces a slash in the model name; this harness's names have none.
  const model = armModelName(plan.arm);
  const summaryBytes = await readInside(join(plan.runDir, `${model}.${plan.runId}.json`), MAX_SUMMARY_BYTES);
  if (summaryBytes === undefined) throw new Error('the summary of the run is not there');
  const summary = decode(summaryBytes, 'the summary of the run');

  const run = openScoringRun({ submitted, timeoutSeconds: plan.timeoutSeconds, summary });
  const verdicts: TaskVerdict[] = [];
  const faults: TaskFault[] = [];
  // One task at a time, and nothing of a task is kept but its verdict: a run can hold many large logs.
  for (const id of submitted) {
    const dir = join(plan.runDir, 'logs', 'run_evaluation', plan.runId, model, id);
    try {
      const report = await readInside(join(dir, 'report.json'), MAX_REPORT_BYTES);
      // The log decides only a task that has no report, so it is read only then.
      const log =
        report === undefined ? await readInside(join(dir, 'run_instance.log'), MAX_LOG_BYTES) : undefined;
      const read = run.readTask(id, {
        // A report that is not text is given as it is not: the reader then calls it out of form.
        ...(report === undefined ? {} : { report: new TextDecoder('utf-8').decode(report) }),
        // A log holds raw test output, which need not be text; what cannot be read becomes a mark.
        ...(log === undefined ? {} : { log: new TextDecoder('utf-8').decode(log) }),
      });
      verdicts.push(read.verdict);
      if (read.fault !== undefined) faults.push(read.fault);
    } catch {
      // One task whose files cannot be read must not cost every other task its verdict.
      verdicts.push({ instanceId: id, verdict: 'error' });
      faults.push({
        instanceId: id,
        reason: 'a file of the task could not be read as a plain file inside the run',
      });
    }
  }

  const faulted = new Set(faults.map(({ instanceId }) => instanceId));
  const counts: Record<string, number> = {};
  for (const { verdict } of verdicts) counts[verdict] = (counts[verdict] ?? 0) + 1;
  const readSummary = {
    arm: plan.arm,
    runId: plan.runId,
    runsSha256,
    timeoutSeconds: plan.timeoutSeconds,
    submitted: submitted.length,
    verdicts: counts,
    faults,
    otherIdsInSummary: run.otherIdsInSummary,
  };

  await deps.makeNewDir(plan.out);
  try {
    await deps.writeNew(
      join(plan.out, 'verdicts.jsonl'),
      verdicts
        .map((verdict) =>
          jsonLine({
            arm: plan.arm,
            ...verdict,
            ...(faulted.has(verdict.instanceId) ? { fault: true } : {}),
            runId: plan.runId,
            runsSha256,
          }),
        )
        .join(''),
    );
    await deps.writeNew(join(plan.out, 'read-summary.json'), `${JSON.stringify(readSummary, null, 2)}\n`);
  } catch (error) {
    throw new Error('writing failed: --out is incomplete; remove it before another try', { cause: error });
  }

  const order = ['resolved', 'unresolved', 'patch_did_not_apply', 'timeout', 'error'];
  deps.write(`verdicts: ${order.map((name) => `${name} ${String(counts[name] ?? 0)}`).join(', ')}\n`);
  if (run.otherIdsInSummary > 0) {
    deps.write(`the summary lists ${String(run.otherIdsInSummary)} id(s) that were not submitted\n`);
  }
  if (faults.length > 0)
    deps.write(`${String(faults.length)} task(s) did not add up; see read-summary.json\n`);
  return faults.length > 0 ? 3 : 0;
}

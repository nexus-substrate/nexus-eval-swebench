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
import { join } from 'node:path';

import { armModelName, assertInstanceId, jsonLine } from './ablation-record.js';
import {
  assertRunDirApart,
  assertRunId,
  decodeText,
  parseRunTimeout,
  readRunVerdicts,
} from './ablation-run-files.js';
import type { RunFilesDeps } from './ablation-run-files.js';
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

export interface ScoreReadDeps extends RunFilesDeps {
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
  assertRunId(runId);
  const arm = need('--arm');
  if (!isAnyArmId(arm)) throw new Error('--arm names an arm that is not known');
  const timeoutSeconds = parseRunTimeout(need('--timeout'));
  return {
    runDir: need('--run-dir'),
    runId,
    arm,
    runs: need('--runs'),
    timeoutSeconds,
    out: need('--out'),
  };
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
  const realRunDir = assertRunDirApart(plan.runDir, plan.out, deps);

  const runsBytes = await deps.readPlainIfThere(plan.runs, MAX_RUNS_BYTES);
  if (runsBytes === undefined) throw new Error('the runs file is not there');
  const submitted = submittedOf(decodeText(runsBytes, 'the runs file'), plan.arm);
  // Written beside every verdict, so that a verdict cannot be counted with the runs of another batch.
  const runsSha256 = createHash('sha256').update(runsBytes).digest('hex');
  if (submitted.length === 0) throw new Error('the runs file marks no run of this arm for scoring');

  const { verdicts, faults, otherIdsInSummary } = await readRunVerdicts(
    {
      runDir: plan.runDir,
      realRunDir,
      runId: plan.runId,
      // The evaluation replaces a slash in the model name; this harness's names have none.
      model: armModelName(plan.arm),
      submitted,
      timeoutSeconds: plan.timeoutSeconds,
    },
    deps,
  );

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
    otherIdsInSummary,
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
  if (otherIdsInSummary > 0) {
    deps.write(`the summary lists ${String(otherIdsInSummary)} id(s) that were not submitted\n`);
  }
  if (faults.length > 0)
    deps.write(`${String(faults.length)} task(s) did not add up; see read-summary.json\n`);
  return faults.length > 0 ? 3 : 0;
}

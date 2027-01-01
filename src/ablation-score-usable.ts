/**
 * The command that reads the evaluation's run of the reference fixes and
 * writes down which instances can be used to score a patch.
 *
 * An instance is usable only when its own reference fix was resolved on the
 * scoring machine, in the state patches will be scored in. Every other picked
 * instance is listed with the reason, and the results table leaves it out of
 * every arm.
 *
 * The run directory comes from a machine that ran the repositories' tests, so
 * it is untrusted: see `ablation-run-files.ts`. Which instances were to be run
 * is taken from the record of the caller's own rows file, never from the run.
 *
 * It runs no program and calls no model. It has been tried on made-up files
 * only, never on files the evaluation wrote.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { assertInstanceId } from './ablation-record.js';
import {
  assertRunDirApart,
  assertRunId,
  decodeText,
  parseRunTimeout,
  readRunVerdicts,
} from './ablation-run-files.js';
import type { RunFilesDeps } from './ablation-run-files.js';
import { ROW_REFUSALS } from './ablation-score-rows.js';
import type { RowRefusal } from './ablation-score-rows.js';

/** The name the evaluation gives its run of the reference fixes. */
const REFERENCE_MODEL = 'gold';
const MAX_ROWS_RECORD_BYTES = 16 * 1024 * 1024;

export const SCORE_USABLE_HELP = `nexus-eval-ablation-score-usable: list the instances whose reference fix passed

Usage:
  nexus-eval-ablation-score-usable --run-dir <dir> --run-id <id> --rows-record <file>
      --timeout <seconds> --out <new dir>

  --run-dir <dir>        What the evaluation's run of the reference fixes left behind.
  --run-id <id>          The run id that run was given.
  --rows-record <file>   rows-record.json, as score-rows wrote it beside the rows that were run.
  --timeout <seconds>    The time limit that run was given.
  --out <new dir>        Where to write. It must not exist yet, and must be apart from --run-dir.
  --help

Writes usable.txt (one id per line, for the results table) and usable-record.json.
Every picked instance that is not listed in usable.txt is unusable, and left out of every arm.
Run it before any patch is scored, so that no verdict can influence the list.
Exit 0: every picked instance is usable.
Exit 3: written, with at least one picked instance unusable. A task that did not add up (a lost
        file, an id that was not run) says nothing about its reference fix: explain it, and run the
        reference fixes again, before going on.
Exit 2: refused or failed. A failure while writing leaves --out incomplete, and says so.
It scores nothing itself and calls no model.
`;

export interface ScoreUsableDeps extends RunFilesDeps {
  /** Makes one directory that must not exist yet. */
  readonly makeNewDir: (path: string) => Promise<void>;
  /** Writes a file that must not exist yet. */
  readonly writeNew: (path: string, text: string) => Promise<void>;
  readonly write: (text: string) => void;
}

const FLAGS = ['--run-dir', '--run-id', '--rows-record', '--timeout', '--out'] as const;
type Flag = (typeof FLAGS)[number];
const isFlag = (arg: string): arg is Flag => (FLAGS as readonly string[]).includes(arg);

interface Plan {
  readonly runDir: string;
  readonly runId: string;
  readonly rowsRecord: string;
  readonly timeoutSeconds: number;
  readonly out: string;
}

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
  const plan = {
    runDir: need('--run-dir'),
    runId: need('--run-id'),
    rowsRecord: need('--rows-record'),
    timeoutSeconds: parseRunTimeout(need('--timeout')),
    out: need('--out'),
  };
  assertRunId(plan.runId);
  return plan;
}

interface RowsRecord {
  readonly rowsSha256: string;
  readonly picked: readonly string[];
  readonly accepted: ReadonlySet<string>;
  readonly refused: ReadonlyMap<string, RowRefusal>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isIds = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => typeof id === 'string');

/** Every picked id must be accounted for once: taken, or left out with a reason. */
function readRowsRecord(text: string): RowsRecord {
  const fail = (): never => {
    throw new Error('the rows record is not one score-rows wrote');
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail();
  }
  if (!isObject(parsed)) return fail();
  const { rowsSha256, picked, accepted, refused } = parsed;
  if (typeof rowsSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(rowsSha256)) return fail();
  if (!isIds(picked) || !isIds(accepted) || !Array.isArray(refused)) return fail();
  const reasons = new Map<string, RowRefusal>();
  for (const entry of refused as unknown[]) {
    if (!isObject(entry) || typeof entry['id'] !== 'string') return fail();
    const reason = ROW_REFUSALS.find((known) => known === entry['reason']);
    if (reason === undefined || reasons.has(entry['id'])) return fail();
    reasons.set(entry['id'], reason);
  }
  const taken = new Set(accepted);
  if (taken.size === 0 || taken.size !== accepted.length) return fail();
  if (new Set(picked).size !== picked.length || picked.length !== taken.size + reasons.size) return fail();
  if (!picked.every((id) => taken.has(id) !== reasons.has(id))) return fail();
  try {
    for (const id of picked) assertInstanceId(id);
  } catch {
    return fail();
  }
  return { rowsSha256, picked, accepted: taken, refused: reasons };
}

export async function runScoreUsableCli(args: readonly string[], deps: ScoreUsableDeps): Promise<number> {
  if (args.length === 1 && args[0] === '--help') {
    deps.write(SCORE_USABLE_HELP);
    return 0;
  }
  const plan = parseArgs(args);
  const realRunDir = assertRunDirApart(plan.runDir, plan.out, deps);
  const recordBytes = await deps.readPlainIfThere(plan.rowsRecord, MAX_ROWS_RECORD_BYTES);
  if (recordBytes === undefined) throw new Error('the rows record is not there');
  const rows = readRowsRecord(decodeText(recordBytes, 'the rows record'));

  const { verdicts, faults, otherIdsInSummary } = await readRunVerdicts(
    {
      runDir: plan.runDir,
      realRunDir,
      runId: plan.runId,
      model: REFERENCE_MODEL,
      submitted: rows.picked.filter((id) => rows.accepted.has(id)),
      timeoutSeconds: plan.timeoutSeconds,
    },
    deps,
  );
  const verdictOf = new Map(verdicts.map(({ instanceId, verdict }) => [instanceId, verdict]));
  const usable = rows.picked.filter((id) => verdictOf.get(id) === 'resolved');
  const unusable = rows.picked
    .filter((id) => verdictOf.get(id) !== 'resolved')
    .map((instanceId) => {
      const refusal = rows.refused.get(instanceId);
      return {
        instanceId,
        because: refusal === undefined ? (verdictOf.get(instanceId) ?? 'error') : `row_${refusal}`,
      };
    });
  const record = {
    runId: plan.runId,
    timeoutSeconds: plan.timeoutSeconds,
    rowsRecordSha256: createHash('sha256').update(recordBytes).digest('hex'),
    rowsSha256: rows.rowsSha256,
    usable,
    unusable,
    faults,
    otherIdsInSummary,
  };

  await deps.makeNewDir(plan.out);
  try {
    await deps.writeNew(join(plan.out, 'usable.txt'), usable.map((id) => `${id}\n`).join(''));
    await deps.writeNew(join(plan.out, 'usable-record.json'), `${JSON.stringify(record, null, 2)}\n`);
  } catch (error) {
    throw new Error('writing failed: --out is incomplete; remove it before another try', { cause: error });
  }

  // Ids passed the instance-id check, and every reason is from a fixed list.
  deps.write(`usable: ${String(usable.length)} of ${String(rows.picked.length)} picked instances\n`);
  for (const { instanceId, because } of unusable) deps.write(`unusable ${instanceId}: ${because}\n`);
  if (faults.length > 0) {
    deps.write(
      `${String(faults.length)} task(s) did not add up (see usable-record.json) ` +
        'and say nothing about the reference fix\n',
    );
  }
  if (otherIdsInSummary > 0) {
    deps.write(`the summary lists ${String(otherIdsInSummary)} id(s) that are not in the rows\n`);
  }
  return unusable.length > 0 ? 3 : 0;
}

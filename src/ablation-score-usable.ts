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
 * is taken from the caller's own files, never from the run. That the run was
 * made from the rows given here, and with the time limit given, cannot be seen
 * in what it left behind. Neither can a run whose files were altered.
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
import { MAX_ROWS_BYTES, ROW_REFUSALS } from './ablation-score-rows.js';
import type { RowRefusal } from './ablation-score-rows.js';
import { parseRows } from './ablation-tasks.js';

/** The name the evaluation gives its run of the reference fixes. */
const REFERENCE_MODEL = 'gold';
const MAX_ROWS_RECORD_BYTES = 16 * 1024 * 1024;

export const SCORE_USABLE_HELP = `nexus-eval-ablation-score-usable: list the instances whose reference fix passed

Usage:
  nexus-eval-ablation-score-usable --run-dir <dir> --run-id <id> --rows <file>
      --rows-record <file> --timeout <seconds> --out <new dir>

  --run-dir <dir>        What the evaluation's run of the reference fixes left behind.
  --run-id <id>          The run id that run was given.
  --rows <file>          The rows file that run was given, your own copy of it.
  --rows-record <file>   rows-record.json, as score-rows wrote it when that file was first made.
  --timeout <seconds>    The time limit that run was given.
  --out <new dir>        Where to write. It must not exist yet, and must be apart from --run-dir.
  --help

Writes usable.txt (one id per line, for the results table) and usable-record.json.
Every picked instance that is not listed in usable.txt is unusable, and left out of every arm.
Run it before any patch is scored, so that no verdict can influence the list.
Exit 0: every picked instance is usable.
Exit 3: written, but a picked instance is unusable, or the run lists an id that is not in the rows,
        which means it was made from another file. An error (a lost file, an id that was not run, a
        fault of the machine) may say nothing about the reference fix: explain each, and run all the
        reference fixes again under a new run id, before going on.
Exit 2: refused or failed. A failure while writing leaves --out incomplete, and says so.
It checks that the rows hold the instances of the record. It cannot check that the run was made from
them, or with this time limit. Whoever can write to the run directory can make an unusable instance
look usable, and nothing here can tell.
It scores nothing itself and calls no model.
`;

export interface ScoreUsableDeps extends RunFilesDeps {
  /** Makes one directory that must not exist yet. */
  readonly makeNewDir: (path: string) => Promise<void>;
  /** Writes a file that must not exist yet. */
  readonly writeNew: (path: string, text: string) => Promise<void>;
  readonly write: (text: string) => void;
}

const FLAGS = ['--run-dir', '--run-id', '--rows', '--rows-record', '--timeout', '--out'] as const;
type Flag = (typeof FLAGS)[number];
const isFlag = (arg: string): arg is Flag => (FLAGS as readonly string[]).includes(arg);

interface Plan {
  readonly runDir: string;
  readonly runId: string;
  readonly rows: string;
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
    rows: need('--rows'),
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

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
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

/** The rows the run was given must be those of the record: the same instances, each once. */
function assertRowsOf(record: RowsRecord, text: string): void {
  const ids = parseRows(text).map((row) => row['instance_id']);
  const known = ids.every((id) => typeof id === 'string' && record.accepted.has(id));
  if (!known || ids.length !== record.accepted.size || new Set(ids).size !== ids.length) {
    throw new Error('the rows file does not hold the instances its record says were taken');
  }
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
  const rowsBytes = await deps.readPlainIfThere(plan.rows, MAX_ROWS_BYTES);
  if (rowsBytes === undefined) throw new Error('the rows file is not there');
  assertRowsOf(rows, decodeText(rowsBytes, 'the rows file'));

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
  const readOf = new Map(verdicts.map((read) => [read.instanceId, read]));
  const usable = rows.picked.filter((id) => readOf.get(id)?.verdict === 'resolved');
  const unusable = rows.picked
    .filter((id) => readOf.get(id)?.verdict !== 'resolved')
    .map((instanceId) => {
      const refusal = rows.refused.get(instanceId);
      const read = readOf.get(instanceId);
      return {
        instanceId,
        because: refusal === undefined ? (read?.verdict ?? 'error') : `row_${refusal}`,
        ...(read?.ungradable === true ? { ungradable: true } : {}),
        ...(read?.fromPatchWritableLog === true ? { fromPatchWritableLog: true } : {}),
      };
    });
  const record = {
    runId: plan.runId,
    timeoutSeconds: plan.timeoutSeconds,
    rowsRecordSha256: sha256(recordBytes),
    // The file the run was given. It differs from the first one once the images are pinned in it.
    rowsSha256: sha256(rowsBytes),
    firstRowsSha256: rows.rowsSha256,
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
  const errors = unusable.filter(({ because }) => because === 'error').length;
  if (errors > 0) {
    deps.write(
      `${String(errors)} task(s) ended in an error, which may say nothing about the reference fix: ` +
        'explain each (see usable-record.json) before using this list\n',
    );
  }
  if (otherIdsInSummary > 0) {
    deps.write(
      `the run lists ${String(otherIdsInSummary)} id(s) that are not in the rows: it was made from another file\n`,
    );
  }
  return unusable.length > 0 || otherIdsInSummary > 0 ? 3 : 0;
}

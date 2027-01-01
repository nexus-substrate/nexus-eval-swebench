/**
 * Joins the verdicts of every arm to the runs of the batch, and counts.
 *
 * The rules were fixed before any patch was scored:
 *
 * - An instance is compared only when every arm was measured on it. One that
 *   is refused, unscored or not run in any arm, or whose reference fix did not
 *   pass, is left out of every arm's total, and listed with the reason.
 * - On a compared instance, anything but `resolved` counts against the arm,
 *   `error` included. A patch can cause an error, so leaving errors out would
 *   let an arm drop its own failures. The cost is that a fault of the scoring
 *   machine counts against an arm too, so errors are shown beside the total.
 *
 * It counts and draws no conclusion: no rate, no interval, no test. A resolved
 * verdict is what the evaluation tool said, and a patch can forge one.
 *
 * Nothing here calls a model, the network or the evaluation tool.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { assertInstanceId, jsonLine } from './ablation-record.js';
import { PRE_SCORE_STATES, SCORE_VERDICTS } from './ablation-scoring.js';
import type { PreScoreState, ScoreVerdict } from './ablation-scoring.js';
import { anyStubbedStagesOf, isAnyArmId } from './arms.js';
import type { AnyArmId, OneTaskStubbedStage } from './arms.js';

/** What score-read writes for a patch that was submitted. */
const READ_VERDICTS = ['resolved', 'unresolved', 'patch_did_not_apply', 'timeout', 'error'] as const;
type ReadVerdict = (typeof READ_VERDICTS)[number];

/** An outcome that says the arm was not measured on the instance. */
const NOT_MEASURED: readonly ScoreVerdict[] = ['unusable_task', 'refused', 'unscored', 'not_run'];

export interface TableInput {
  /** `runs.jsonl`, as score-prep wrote it. */
  readonly runs: string;
  /** The `verdicts.jsonl` files score-read wrote, one per arm that had a patch to score. */
  readonly verdicts: readonly string[];
  /** The ids whose reference fix passed on the scoring machine, one per line. Any other is unusable. */
  readonly usable: string;
}

export interface TableResult {
  readonly arm: AnyArmId;
  readonly instanceId: string;
  readonly outcome: ScoreVerdict;
  /** Whether the instance counts in the totals, which is the same for every arm. */
  readonly compared: boolean;
  readonly fromPatchWritableLog?: true;
  readonly ungradable?: true;
}

export interface ArmTotal {
  readonly arm: AnyArmId;
  /** The stages that were stubbed. An arm is not readable beside another without them. */
  readonly stubbed: readonly OneTaskStubbedStage[];
  readonly resolved: number;
  /** The compared instances: the same number for every arm. */
  readonly of: number;
  /** Over every instance of the batch, compared or not. */
  readonly refused: number;
  /** Every outcome over every instance of the batch, compared or not. */
  readonly outcomes: Readonly<Record<ScoreVerdict, number>>;
  readonly fromPatchWritableLog: number;
  readonly ungradable: number;
}

/** How two arms did on the compared instances, instance by instance. */
export interface ArmPair {
  readonly first: AnyArmId;
  readonly second: AnyArmId;
  readonly both: number;
  readonly onlyFirst: number;
  readonly onlySecond: number;
  readonly neither: number;
}

export interface ScoreTable {
  readonly instances: number;
  readonly compared: readonly string[];
  readonly left: readonly {
    readonly instanceId: string;
    readonly because: readonly { readonly arm: AnyArmId; readonly outcome: ScoreVerdict }[];
  }[];
  readonly arms: readonly ArmTotal[];
  readonly pairs: readonly ArmPair[];
  readonly results: readonly TableResult[];
}

interface Verdict {
  readonly verdict: ReadVerdict;
  readonly fromPatchWritableLog: boolean;
  readonly ungradable: boolean;
}

const key = (arm: string, instanceId: string): string => `${arm}\u0000${instanceId}`;
const isOneOf = <T extends string>(value: unknown, allowed: readonly T[]): value is T =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value);

/** The lines that are not empty, each with its number counted from 1. */
function linesOf(text: string): { row: string; number: number }[] {
  return text
    .split('\n')
    .map((line, index) => ({ row: line.endsWith('\r') ? line.slice(0, -1) : line, number: index + 1 }))
    .filter(({ row }) => row !== '');
}

/** The objects of a JSON lines file. What is wrong is said by place, never by quoting the line. */
function objectsOf(text: string, file: string): { fields: Record<string, unknown>; where: string }[] {
  return linesOf(text).map(({ row, number }) => {
    const where = `${file}, line ${String(number)}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row);
    } catch {
      throw new Error(`${where}: not JSON`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${where}: not an object`);
    }
    return { fields: parsed as Record<string, unknown>, where };
  });
}

/** Every arm with every instance, once each: a run that is missing must not pass for one that was left out. */
function readRuns(text: string): {
  arms: AnyArmId[];
  ids: string[];
  states: Map<string, PreScoreState>;
} {
  const arms = new Set<AnyArmId>();
  const ids = new Set<string>();
  const states = new Map<string, PreScoreState>();
  for (const { fields, where } of objectsOf(text, 'runs file')) {
    const { instanceId, arm, state } = fields;
    if (
      typeof instanceId !== 'string' ||
      typeof arm !== 'string' ||
      !isAnyArmId(arm) ||
      !isOneOf(state, PRE_SCORE_STATES)
    ) {
      throw new Error(`${where}: not a run as score-prep writes one`);
    }
    assertInstanceId(instanceId);
    if (states.has(key(arm, instanceId))) throw new Error(`${where}: the run is listed twice`);
    arms.add(arm);
    ids.add(instanceId);
    states.set(key(arm, instanceId), state);
  }
  if (states.size === 0) throw new Error('the runs file has no run');
  if (states.size !== arms.size * ids.size) {
    throw new Error('the runs file does not have every instance for every arm');
  }
  return { arms: [...arms], ids: [...ids], states };
}

function readVerdicts(
  files: readonly string[],
  states: ReadonlyMap<string, PreScoreState>,
): Map<string, Verdict> {
  const found = new Map<string, Verdict>();
  files.forEach((text, index) => {
    for (const { fields, where } of objectsOf(text, `verdicts file ${String(index + 1)}`)) {
      const { arm, instanceId, verdict, fromPatchWritableLog, ungradable } = fields;
      const flags = [fromPatchWritableLog, ungradable];
      if (
        typeof arm !== 'string' ||
        typeof instanceId !== 'string' ||
        !isOneOf(verdict, READ_VERDICTS) ||
        !flags.every((flag) => flag === undefined || flag === true)
      ) {
        throw new Error(`${where}: not a verdict as score-read writes one`);
      }
      const id = key(arm, instanceId);
      const state = states.get(id);
      if (state === undefined) throw new Error(`${where}: the run is not in the runs file`);
      if (state !== 'to_score') throw new Error(`${where}: the run was not marked for scoring`);
      if (found.has(id)) throw new Error(`${where}: the run has more than one verdict`);
      found.set(id, {
        verdict,
        fromPatchWritableLog: fromPatchWritableLog === true,
        ungradable: ungradable === true,
      });
    }
  });
  return found;
}

function readUsable(text: string, ids: readonly string[]): Set<string> {
  const usable = linesOf(text).map(({ row }) => row);
  if (usable.length === 0) throw new Error('the usable file names no instance');
  if (new Set(usable).size !== usable.length) throw new Error('the usable file names an instance twice');
  if (!usable.every((id) => ids.includes(id))) {
    throw new Error('the usable file names an instance that is not in the runs file');
  }
  return new Set(usable);
}

export function buildScoreTable(input: TableInput): ScoreTable {
  const { arms, ids, states } = readRuns(input.runs);
  const verdicts = readVerdicts(input.verdicts, states);
  const usable = readUsable(input.usable, ids);

  const outcomeOf = (arm: AnyArmId, instanceId: string): ScoreVerdict => {
    const state = states.get(key(arm, instanceId)) ?? 'not_run';
    // Said first, so that a refusal still shows on an instance that is unusable as well.
    if (state === 'refused' || state === 'unscored' || state === 'not_run') return state;
    if (!usable.has(instanceId)) return 'unusable_task';
    if (state === 'empty_patch') return state;
    const read = verdicts.get(key(arm, instanceId));
    if (read === undefined) throw new Error(`arm ${arm}: a run marked for scoring has no verdict`);
    return read.verdict;
  };
  const outcomes = new Map(
    arms.flatMap((arm) => ids.map((id) => [key(arm, id), outcomeOf(arm, id)] as const)),
  );
  const at = (arm: AnyArmId, id: string): ScoreVerdict => outcomes.get(key(arm, id)) ?? 'not_run';

  const left = ids
    .map((instanceId) => ({
      instanceId,
      because: arms
        .map((arm) => ({ arm, outcome: at(arm, instanceId) }))
        .filter(({ outcome }) => NOT_MEASURED.includes(outcome)),
    }))
    .filter(({ because }) => because.length > 0);
  const out = new Set(left.map(({ instanceId }) => instanceId));
  const compared = ids.filter((id) => !out.has(id));

  const results = arms.flatMap((arm) =>
    ids.map((instanceId): TableResult => {
      const outcome = at(arm, instanceId);
      const read = NOT_MEASURED.includes(outcome) ? undefined : verdicts.get(key(arm, instanceId));
      return {
        arm,
        instanceId,
        outcome,
        compared: !out.has(instanceId),
        ...(read?.fromPatchWritableLog === true ? { fromPatchWritableLog: true } : {}),
        ...(read?.ungradable === true ? { ungradable: true } : {}),
      };
    }),
  );

  const resolved = (arm: AnyArmId, id: string): boolean => at(arm, id) === 'resolved';
  const totals = arms.map((arm): ArmTotal => {
    const own = results.filter((result) => result.arm === arm);
    const counts = Object.fromEntries(
      SCORE_VERDICTS.map((name) => [name, own.filter(({ outcome }) => outcome === name).length]),
    ) as Record<ScoreVerdict, number>;
    return {
      arm,
      stubbed: anyStubbedStagesOf(arm),
      resolved: compared.filter((id) => resolved(arm, id)).length,
      of: compared.length,
      refused: counts.refused,
      outcomes: counts,
      fromPatchWritableLog: own.filter((result) => result.fromPatchWritableLog).length,
      ungradable: own.filter((result) => result.ungradable).length,
    };
  });

  const pairs = arms.flatMap((first, index) =>
    arms.slice(index + 1).map((second): ArmPair => {
      const count = (a: boolean, b: boolean): number =>
        compared.filter((id) => resolved(first, id) === a && resolved(second, id) === b).length;
      return {
        first,
        second,
        both: count(true, true),
        onlyFirst: count(true, false),
        onlySecond: count(false, true),
        neither: count(false, false),
      };
    }),
  );
  return { instances: ids.length, compared, left, arms: totals, pairs, results };
}

export const SCORE_TABLE_HELP = `nexus-eval-ablation-score-table: join the verdicts to the runs, and count

Usage:
  nexus-eval-ablation-score-table --runs <file> --verdicts <file> [--verdicts <file> ...]
      --usable <file> --out <new dir>

  --runs <file>       runs.jsonl, as score-prep wrote it.
  --verdicts <file>   verdicts.jsonl, as score-read wrote it. Once for each arm.
  --usable <file>     The ids whose reference fix passed on the scoring machine, one per line.
                      Any other instance is unusable, and left out of every arm.
  --out <new dir>     Where to write. It must not exist yet.
  --help

Writes results.jsonl (one line per arm and instance) and table.json.
An instance counts only when every arm was measured on it. On those, anything but resolved counts
against the arm, an error included, whoever caused it: read the errors beside the totals.
Exit 0: every instance was compared.
Exit 3: written, with at least one instance left out of every arm.
Exit 2: refused or failed. A failure while writing leaves --out incomplete, and says so.
It counts and draws no conclusion. A few instances cannot separate two arms, and a resolved
verdict is what the evaluation tool said: a patch can forge one. It has been run on made-up
files only.
`;

/** Each of these files has one short line per run. */
const MAX_TABLE_INPUT_BYTES = 64 * 1024 * 1024;

export interface ScoreTableDeps {
  /** The bytes of a plain file; rejects when it holds more than `maxBytes` or is not a plain file. */
  readonly readPlain: (path: string, maxBytes: number) => Promise<Uint8Array>;
  /** Makes one directory that must not exist yet. */
  readonly makeNewDir: (path: string) => Promise<void>;
  /** Writes a file that must not exist yet. */
  readonly writeNew: (path: string, text: string) => Promise<void>;
  readonly write: (text: string) => void;
}

interface Plan {
  readonly runs: string;
  readonly verdicts: readonly string[];
  readonly usable: string;
  readonly out: string;
}

const FLAGS = ['--runs', '--verdicts', '--usable', '--out'] as const;
type Flag = (typeof FLAGS)[number];

function parseArgs(args: readonly string[]): Plan {
  const values = new Map<Flag, string[]>();
  for (let at = 0; at < args.length; at += 2) {
    const flag = args[at];
    if (!isOneOf(flag, FLAGS)) throw new Error('unknown argument; see --help');
    const value = args[at + 1];
    if (value === undefined || value === '' || value.startsWith('--')) {
      throw new Error(`${flag} needs a value`);
    }
    const given = values.get(flag) ?? [];
    if (given.length > 0 && flag !== '--verdicts') throw new Error(`${flag} is given twice`);
    values.set(flag, [...given, value]);
  }
  const need = (flag: Flag): [string, ...string[]] => {
    const [first, ...rest] = values.get(flag) ?? [];
    if (first === undefined) throw new Error(`${flag} is required`);
    return [first, ...rest];
  };
  return {
    runs: need('--runs')[0],
    verdicts: need('--verdicts'),
    usable: need('--usable')[0],
    out: need('--out')[0],
  };
}

export async function runScoreTableCli(args: readonly string[], deps: ScoreTableDeps): Promise<number> {
  if (args.length === 1 && args[0] === '--help') {
    deps.write(SCORE_TABLE_HELP);
    return 0;
  }
  const plan = parseArgs(args);
  const read = async (path: string, what: string): Promise<{ text: string; sha256: string }> => {
    const bytes = await deps.readPlain(path, MAX_TABLE_INPUT_BYTES);
    try {
      return {
        text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    } catch {
      throw new Error(`the ${what} file is not UTF-8 text`);
    }
  };
  const runs = await read(plan.runs, 'runs');
  const verdicts = [];
  for (const path of plan.verdicts) verdicts.push(await read(path, 'verdicts'));
  const usable = await read(plan.usable, 'usable');

  const { results, ...table } = buildScoreTable({
    runs: runs.text,
    verdicts: verdicts.map(({ text }) => text),
    usable: usable.text,
  });
  const inputs = {
    runsSha256: runs.sha256,
    verdictsSha256: verdicts.map(({ sha256 }) => sha256),
    usableSha256: usable.sha256,
  };

  await deps.makeNewDir(plan.out);
  try {
    await deps.writeNew(join(plan.out, 'results.jsonl'), results.map((result) => jsonLine(result)).join(''));
    await deps.writeNew(join(plan.out, 'table.json'), `${JSON.stringify({ inputs, ...table }, null, 2)}\n`);
  } catch (error) {
    throw new Error('writing failed: --out is incomplete; remove it before another try', { cause: error });
  }

  // Arms, outcomes and stages are from fixed lists, and every id passed the instance-id check.
  deps.write(`compared: ${String(table.compared.length)} of ${String(table.instances)} instances\n`);
  if (table.compared.length === 0) deps.write('no instance can be compared\n');
  for (const { instanceId, because } of table.left) {
    const why = because.map(({ arm, outcome }) => `${arm} ${outcome}`).join(', ');
    deps.write(`left out ${instanceId}: ${why}\n`);
  }
  for (const total of table.arms) {
    const stubbed = total.stubbed.length === 0 ? 'none' : total.stubbed.join(', ');
    // The errors among the compared instances: those are the ones in the total beside them.
    const errors = results.filter(
      (result) => result.arm === total.arm && result.compared && result.outcome === 'error',
    ).length;
    deps.write(
      `${total.arm}: resolved ${String(total.resolved)} of ${String(total.of)}; ` +
        `refused ${String(total.refused)}; error ${String(errors)}; stubbed: ${stubbed}\n`,
    );
  }
  for (const pair of table.pairs) {
    deps.write(
      `${pair.first} and ${pair.second}: both ${String(pair.both)}, only ${pair.first} ${String(pair.onlyFirst)}, ` +
        `only ${pair.second} ${String(pair.onlySecond)}, neither ${String(pair.neither)}\n`,
    );
  }
  return table.left.length > 0 ? 3 : 0;
}

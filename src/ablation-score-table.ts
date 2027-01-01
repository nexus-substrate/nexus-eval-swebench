/**
 * Joins the verdicts of every arm to the runs of the batch, and counts.
 *
 * The rules were fixed before any patch was scored:
 *
 * - An instance is compared only when every arm was measured on it. One that
 *   is refused, not started, unscored or not run in any arm, or whose reference
 *   fix did not pass, is left out of every arm's total, and listed with the
 *   reason. That can take a win from another arm, so each arm's resolved
 *   patches among those left out are counted too.
 * - On a compared instance, anything but `resolved` counts against the arm,
 *   `error` and a run that was cut off included. A patch can cause an error,
 *   and an arm can run into the time limit, so leaving these out would let an
 *   arm drop its own failures. The cost is that a fault of a machine, or a
 *   login that ran out, counts against an arm too. Errors and runs that were
 *   cut off are counted apart; a pipeline that went on after its calls failed
 *   ends as an empty patch with no cause known.
 *
 * It counts and draws no conclusion: no rate, no interval, no test. A resolved
 * verdict is what the evaluation tool said, and a patch can forge one.
 *
 * Nothing here calls a model, the network or the evaluation tool.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { assertInstanceId, jsonLine } from './ablation-record.js';
import { CUT_OFFS, PRE_SCORE_STATES, SCORE_VERDICTS } from './ablation-scoring.js';
import type { CutOff, PreScoreState, ScoreVerdict } from './ablation-scoring.js';
import { RUN_ID } from './ablation-score-read.js';
import { anyStubbedStagesOf, isAnyArmId } from './arms.js';
import type { AnyArmId, OneTaskStubbedStage } from './arms.js';

/** What score-read writes for a patch that was submitted. */
const READ_VERDICTS = ['resolved', 'unresolved', 'patch_did_not_apply', 'timeout', 'error'] as const;
type ReadVerdict = (typeof READ_VERDICTS)[number];

/** The states of a run that say the arm was not measured on the instance. */
const NOT_MEASURED_STATES = ['refused', 'not_started', 'unscored', 'not_run'] as const;
/** The outcomes that say so: those, and an instance that cannot be scored for any arm. */
const NOT_MEASURED: readonly ScoreVerdict[] = ['unusable_task', ...NOT_MEASURED_STATES];

export interface TableInput {
  /** `runs.jsonl`, as score-prep wrote it. */
  readonly runs: string;
  /** The fingerprint of that file, which score-read wrote beside each verdict. */
  readonly runsSha256: string;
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
  /** Set on an empty patch of a run that did not get to its end. */
  readonly cutOffBy?: CutOff;
  /** Set when the files of the scoring run did not add up for this patch. */
  readonly fault?: true;
  readonly fromPatchWritableLog?: true;
  readonly ungradable?: true;
}

/** One number for each thing a reader has to see beside a total. */
export interface Tally {
  readonly outcomes: Readonly<Record<ScoreVerdict, number>>;
  readonly cutOffByPipeline: number;
  readonly cutOffByTimeout: number;
  readonly faults: number;
  readonly fromPatchWritableLog: number;
  readonly ungradable: number;
}

export interface ArmTotal {
  readonly arm: AnyArmId;
  /** The stages that were stubbed. An arm is not readable beside another without them. */
  readonly stubbed: readonly OneTaskStubbedStage[];
  /** The scoring run the arm's verdicts were read from, or null when it had no patch to score. */
  readonly runId: string | null;
  readonly resolved: number;
  /** The compared instances: the same number for every arm. */
  readonly of: number;
  /** Over the compared instances only. */
  readonly compared: Tally;
  /** Over every instance of the batch. */
  readonly all: Tally;
  /** Patches that were resolved on an instance that is left out because of another arm. */
  readonly resolvedLeftOut: number;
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

interface Run {
  readonly state: PreScoreState;
  readonly cutOffBy?: CutOff;
}

interface Verdict {
  readonly verdict: ReadVerdict;
  readonly fault: boolean;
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
  states: Map<string, Run>;
} {
  const arms = new Set<AnyArmId>();
  const ids = new Set<string>();
  const states = new Map<string, Run>();
  for (const { fields, where } of objectsOf(text, 'runs file')) {
    const { instanceId, arm, state, cutOffBy } = fields;
    if (
      typeof instanceId !== 'string' ||
      typeof arm !== 'string' ||
      !isAnyArmId(arm) ||
      !isOneOf(state, PRE_SCORE_STATES) ||
      !(cutOffBy === undefined || (state === 'empty_patch' && isOneOf(cutOffBy, CUT_OFFS)))
    ) {
      throw new Error(`${where}: not a run as score-prep writes one`);
    }
    assertInstanceId(instanceId);
    if (states.has(key(arm, instanceId))) throw new Error(`${where}: the run is listed twice`);
    arms.add(arm);
    ids.add(instanceId);
    states.set(key(arm, instanceId), { state, ...(cutOffBy === undefined ? {} : { cutOffBy }) });
  }
  if (states.size === 0) throw new Error('the runs file has no run');
  if (states.size !== arms.size * ids.size) {
    throw new Error('the runs file does not have every instance for every arm');
  }
  return { arms: [...arms], ids: [...ids], states };
}

function readVerdicts(
  files: readonly string[],
  runsSha256: string,
  states: ReadonlyMap<string, Run>,
): { verdicts: Map<string, Verdict>; runIds: Map<string, string> } {
  const found = new Map<string, Verdict>();
  const runIds = new Map<string, string>();
  files.forEach((text, index) => {
    for (const { fields, where } of objectsOf(text, `verdicts file ${String(index + 1)}`)) {
      const { arm, instanceId, verdict, runId, fault, fromPatchWritableLog, ungradable } = fields;
      const flags = [fault, fromPatchWritableLog, ungradable];
      if (
        typeof arm !== 'string' ||
        typeof instanceId !== 'string' ||
        !isOneOf(verdict, READ_VERDICTS) ||
        typeof runId !== 'string' ||
        !RUN_ID.test(runId) ||
        !flags.every((flag) => flag === undefined || flag === true)
      ) {
        throw new Error(`${where}: not a verdict as score-read writes one`);
      }
      if (fields['runsSha256'] !== runsSha256) {
        throw new Error(`${where}: the verdict was read for another runs file`);
      }
      const id = key(arm, instanceId);
      const state = states.get(id)?.state;
      if (state === undefined) throw new Error(`${where}: the run is not in the runs file`);
      if (state !== 'to_score') throw new Error(`${where}: the run was not marked for scoring`);
      if (found.has(id)) throw new Error(`${where}: the run has more than one verdict`);
      if ((runIds.get(arm) ?? runId) !== runId) {
        throw new Error(`${where}: the arm has verdicts of more than one scoring run`);
      }
      runIds.set(arm, runId);
      found.set(id, {
        verdict,
        fault: fault === true,
        fromPatchWritableLog: fromPatchWritableLog === true,
        ungradable: ungradable === true,
      });
    }
  });
  return { verdicts: found, runIds };
}

/** No usable instance is an answer too: nothing can be compared, and the table says so. */
function readUsable(text: string, ids: readonly string[]): Set<string> {
  const known = new Set(ids);
  const usable = new Set<string>();
  for (const { row } of linesOf(text)) {
    if (!known.has(row)) throw new Error('the usable file names an instance that is not in the runs file');
    if (usable.has(row)) throw new Error('the usable file names an instance twice');
    usable.add(row);
  }
  return usable;
}

function tallyOf(results: readonly TableResult[]): Tally {
  const count = (wanted: (result: TableResult) => boolean): number => results.filter(wanted).length;
  return {
    outcomes: Object.fromEntries(
      SCORE_VERDICTS.map((name) => [name, count(({ outcome }) => outcome === name)]),
    ) as Record<ScoreVerdict, number>,
    cutOffByPipeline: count(({ cutOffBy }) => cutOffBy === 'pipeline'),
    cutOffByTimeout: count(({ cutOffBy }) => cutOffBy === 'timeout'),
    faults: count(({ fault }) => fault === true),
    fromPatchWritableLog: count(({ fromPatchWritableLog }) => fromPatchWritableLog === true),
    ungradable: count(({ ungradable }) => ungradable === true),
  };
}

export function buildScoreTable(input: TableInput): ScoreTable {
  const { arms, ids, states } = readRuns(input.runs);
  const { verdicts, runIds } = readVerdicts(input.verdicts, input.runsSha256, states);
  const usable = readUsable(input.usable, ids);

  const outcomeOf = (arm: AnyArmId, instanceId: string): ScoreVerdict => {
    const state = states.get(key(arm, instanceId))?.state ?? 'not_run';
    // Said first, so that a refusal still shows on an instance that is unusable as well.
    if (isOneOf(state, NOT_MEASURED_STATES)) return state;
    if (!usable.has(instanceId)) {
      // Such a patch is never given to the tool, so its verdict can only be an error for want of
      // files. Any other says the list of usable instances is wrong, or is not the one that was used.
      const verdict = verdicts.get(key(arm, instanceId))?.verdict ?? 'error';
      if (verdict !== 'error') {
        throw new Error(`arm ${arm}: an instance that is not in the usable file was scored`);
      }
      return 'unusable_task';
    }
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
      const cutOffBy = states.get(key(arm, instanceId))?.cutOffBy;
      const read = NOT_MEASURED.includes(outcome) ? undefined : verdicts.get(key(arm, instanceId));
      return {
        arm,
        instanceId,
        outcome,
        compared: !out.has(instanceId),
        ...(outcome === 'empty_patch' && cutOffBy !== undefined ? { cutOffBy } : {}),
        ...(read?.fault === true ? { fault: true } : {}),
        ...(read?.fromPatchWritableLog === true ? { fromPatchWritableLog: true } : {}),
        ...(read?.ungradable === true ? { ungradable: true } : {}),
      };
    }),
  );

  const resolved = (arm: AnyArmId, id: string): boolean => at(arm, id) === 'resolved';
  const totals = arms.map((arm): ArmTotal => {
    const own = results.filter((result) => result.arm === arm);
    return {
      arm,
      stubbed: anyStubbedStagesOf(arm),
      runId: runIds.get(arm) ?? null,
      resolved: compared.filter((id) => resolved(arm, id)).length,
      of: compared.length,
      compared: tallyOf(own.filter((result) => result.compared)),
      all: tallyOf(own),
      resolvedLeftOut: own.filter((result) => !result.compared && result.outcome === 'resolved').length,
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
  nexus-eval-ablation-score-table --runs <file> [--verdicts <file> ...]
      --usable <file> --out <new dir>

  --runs <file>       runs.jsonl, as score-prep wrote it.
  --verdicts <file>   verdicts.jsonl, as score-read wrote it. Once for each arm that had a patch
                      to score; not at all when none had.
  --usable <file>     The ids whose reference fix passed on the scoring machine, one per line,
                      written down before any patch was scored.
                      Any other instance is unusable, and left out of every arm.
  --out <new dir>     Where to write. It must not exist yet.
  --help

Writes results.jsonl (one line per arm and instance) and table.json.
An instance counts only when every arm was measured on it. One that is unusable, or is refused,
not_started, unscored or not_run in any arm, is left out of every arm. That can take a win from
another arm, and a file altered on the run machine could bring it about: read what was left out.
On the others, anything but resolved counts against the arm, whoever caused it. Under each total are
the runs that were cut off (the pipeline threw, or met the time limit) and the errors. They do not
show every outage: a pipeline goes on when a call to a model fails, so a login or quota that ran out
can end as an empty patch whose cause is not known. Any resolved verdict can be forged by its patch;
only timeouts have a count of their own for that.
Exit 0: every instance was compared, and no scoring fault counts in a total.
Exit 3: written, but an instance was left out of every arm, or a scoring fault counts in a total.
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
  const need = (flag: Flag): string => {
    const value = values.get(flag)?.[0];
    if (value === undefined) throw new Error(`${flag} is required`);
    return value;
  };
  return {
    runs: need('--runs'),
    verdicts: values.get('--verdicts') ?? [],
    usable: need('--usable'),
    out: need('--out'),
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
    runsSha256: runs.sha256,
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
    const { compared, all } = total;
    const stubbed = total.stubbed.length === 0 ? 'none' : total.stubbed.join(', ');
    const noCause = compared.outcomes.empty_patch - compared.cutOffByPipeline - compared.cutOffByTimeout;
    const n = (name: ScoreVerdict): string => String(all.outcomes[name]);
    deps.write(
      `${total.arm}: resolved ${String(total.resolved)} of ${String(total.of)} compared; stubbed: ${stubbed}; scoring run: ${total.runId ?? 'none'}\n` +
        `  counted against it: unresolved ${String(compared.outcomes.unresolved)}, ` +
        `did not apply ${String(compared.outcomes.patch_did_not_apply)}, ` +
        `test timeout ${String(compared.outcomes.timeout)}, ` +
        `error ${String(compared.outcomes.error)} (scoring fault ${String(compared.faults)}, ` +
        `ungradable ${String(compared.ungradable)}), ` +
        `empty patch ${String(compared.outcomes.empty_patch)} ` +
        `(pipeline threw ${String(compared.cutOffByPipeline)}, time limit ${String(compared.cutOffByTimeout)}, ` +
        `cause not known ${String(noCause)})\n` +
        `  timeouts read from a log a patch can write: ${String(compared.fromPatchWritableLog)}\n` +
        `  of all ${String(table.instances)}: unusable ${n('unusable_task')}, refused ${n('refused')}, ` +
        `not started ${n('not_started')}, unscored ${n('unscored')}, not run ${n('not_run')}; ` +
        `resolved but left out ${String(total.resolvedLeftOut)}\n`,
    );
  }
  for (const pair of table.pairs) {
    deps.write(
      `${pair.first} and ${pair.second}: both ${String(pair.both)}, only ${pair.first} ${String(pair.onlyFirst)}, ` +
        `only ${pair.second} ${String(pair.onlySecond)}, neither ${String(pair.neither)}\n`,
    );
  }
  const faults = table.arms.reduce((sum, { compared }) => sum + compared.faults, 0);
  if (faults > 0) {
    deps.write(`${String(faults)} scoring fault(s) count in the totals: explain each before using them\n`);
  }
  return table.left.length > 0 || faults > 0 ? 3 : 0;
}

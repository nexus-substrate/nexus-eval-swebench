/**
 * The command that gets a batch's results ready for scoring, on the machine
 * that holds the task list: it reads `outcomes.jsonl` from a results directory
 * that was brought out of the machine the agents ran on, and writes what
 * scoring needs into a new directory. See `docs/ablation-scoring-design.md`.
 *
 * The batch (its tasks and arms) is taken from the caller's own task file and
 * flags, never from the results directory: everything in that directory is
 * untrusted. The checks themselves are in `ablation-scoring.ts`.
 *
 * It scores nothing, runs no program and calls no model.
 *
 * @module ablation-score-prep
 */

import { join, sep } from 'node:path';

import { parseInstances } from './ablation-cli.js';
import { jsonLine } from './ablation-record.js';
import { MAX_OUTCOMES_BYTES, PRE_SCORE_STATES, rebuildFromOutcomes } from './ablation-scoring.js';
import { ARM_IDS, isArmId } from './arms.js';
import type { ArmId } from './arms.js';

export const SCORE_PREP_HELP = `nexus-eval-ablation-score-prep: get a batch's results ready for scoring

Usage:
  nexus-eval-ablation-score-prep --instances <file> --arms <a,b> --results <dir> --out <new dir>
                                 (--expect-outcomes-sha256 <hex> | --no-fingerprint)

  --instances <file>   The task file the batch was run with. Your own copy, not one from the results.
  --arms <list>        The arms the batch was run with. Comma-separated: ${ARM_IDS.join(', ')}.
  --results <dir>      The batch's output directory, as brought out. Only outcomes.jsonl is read.
  --out <new dir>      Where to write. It must not exist, and must be apart from --results.
  --expect-outcomes-sha256 <hex>
                       The fingerprint the batch printed. A file with another is not read.
  --no-fingerprint     Go on without comparing a fingerprint. The summary says so.
  --help               Print this and exit.

Writes predictions-<arm>.jsonl, records.jsonl, runs.jsonl and summary.json.
Exit 0: every line was used. Exit 3: written, but a line was a fault or a run is unscored.
It scores nothing and calls no model.
`;

/** The task file is the caller's own and small. */
const MAX_INSTANCES_BYTES = 64 * 1024 * 1024;

export interface ScorePrepDeps {
  /** The bytes of a plain file, at most `maxBytes` of them. Rejects for a link, a pipe or a directory. */
  readonly readPlain: (path: string, maxBytes: number) => Promise<Uint8Array>;
  /** Makes one directory that must not exist yet. */
  readonly makeNewDir: (path: string) => Promise<void>;
  /** Writes a file that must not exist yet. */
  readonly writeNew: (path: string, text: string) => Promise<void>;
  /** The path with links resolved, as far as it exists. */
  readonly realPath: (path: string) => string;
  readonly write: (text: string) => void;
}

interface Plan {
  readonly instances: string;
  readonly arms: readonly ArmId[];
  readonly results: string;
  readonly out: string;
  readonly expectSha256: string | undefined;
}

const VALUE_FLAGS = ['--instances', '--arms', '--results', '--out', '--expect-outcomes-sha256'] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];
const isValueFlag = (arg: string): arg is ValueFlag => (VALUE_FLAGS as readonly string[]).includes(arg);

function parseArgs(args: readonly string[]): Plan {
  const values = new Map<ValueFlag, string>();
  let noFingerprint = false;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? '';
    if (arg === '--no-fingerprint') {
      noFingerprint = true;
    } else if (isValueFlag(arg)) {
      const value = args[at + 1];
      if (value === undefined || value === '' || value.startsWith('--'))
        throw new Error(`${arg} needs a value`);
      if (values.has(arg)) throw new Error(`${arg} is given twice`);
      values.set(arg, value);
      at += 1;
    } else {
      throw new Error('unknown argument; see --help');
    }
  }
  const need = (flag: ValueFlag): string => {
    const value = values.get(flag);
    if (value === undefined) throw new Error(`${flag} is required`);
    return value;
  };
  const instances = need('--instances');
  const names = need('--arms').split(',');
  const arms = names.filter(isArmId);
  if (arms.length !== names.length) throw new Error('--arms names an arm that is not known');
  if (new Set(arms).size !== arms.length) throw new Error('--arms names an arm twice');
  const results = need('--results');
  const out = need('--out');
  const expectSha256 = values.get('--expect-outcomes-sha256');
  if (expectSha256 !== undefined && noFingerprint) {
    throw new Error('give --expect-outcomes-sha256 or --no-fingerprint, not both');
  }
  if (expectSha256 === undefined && !noFingerprint) {
    throw new Error('give --expect-outcomes-sha256 or --no-fingerprint');
  }
  return { instances, arms, results, out, expectSha256 };
}

/** Neither directory may be the other or hold it: the results are never written into. */
function assertApart(results: string, out: string, realPath: (path: string) => string): void {
  const a = realPath(results);
  const b = realPath(out);
  const holds = (outer: string, inner: string): boolean =>
    inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
  if (holds(a, b) || holds(b, a)) throw new Error('--out and --results must be apart');
}

export async function runScorePrepCli(args: readonly string[], deps: ScorePrepDeps): Promise<number> {
  if (args.includes('--help')) {
    deps.write(SCORE_PREP_HELP);
    return 0;
  }
  const plan = parseArgs(args);
  assertApart(plan.results, plan.out, deps.realPath);

  const taskText = new TextDecoder('utf-8', { fatal: true }).decode(
    await deps.readPlain(plan.instances, MAX_INSTANCES_BYTES),
  );
  const instances = parseInstances(taskText).map((instance) => instance.instanceId);
  if (instances.length === 0) throw new Error('the task file names no instance');

  const bytes = await deps.readPlain(join(plan.results, 'outcomes.jsonl'), MAX_OUTCOMES_BYTES);
  const rebuilt = rebuildFromOutcomes(bytes, {
    instances,
    arms: plan.arms,
    ...(plan.expectSha256 === undefined ? {} : { expectSha256: plan.expectSha256 }),
  });

  const states = Object.fromEntries(
    PRE_SCORE_STATES.map((state) => [state, rebuilt.runs.filter((run) => run.state === state).length]),
  );
  const summary = {
    outcomesSha256: rebuilt.outcomesSha256,
    fingerprintChecked: rebuilt.fingerprintChecked,
    states,
    faultCount: rebuilt.faultCount,
    faults: rebuilt.faults,
  };

  // Everything is checked before the first byte is written, so a refusal leaves nothing behind.
  await deps.makeNewDir(plan.out);
  for (const arm of plan.arms) {
    await deps.writeNew(join(plan.out, `predictions-${arm}.jsonl`), rebuilt.predictions.get(arm) ?? '');
  }
  await deps.writeNew(join(plan.out, 'records.jsonl'), rebuilt.records);
  await deps.writeNew(join(plan.out, 'runs.jsonl'), rebuilt.runs.map((run) => jsonLine(run)).join(''));
  await deps.writeNew(join(plan.out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);

  deps.write(`outcomes sha256: ${rebuilt.outcomesSha256}\n`);
  deps.write(
    rebuilt.fingerprintChecked
      ? 'fingerprint: matches the expected one\n'
      : 'fingerprint: not compared (--no-fingerprint)\n',
  );
  deps.write(
    `runs: ${PRE_SCORE_STATES.map((state) => `${state} ${String(states[state] ?? 0)}`).join(', ')}\n`,
  );
  if (rebuilt.faultCount > 0) {
    deps.write(
      `${String(rebuilt.faultCount)} line(s) could not be tied to a run of the batch; see summary.json\n`,
    );
  }
  const unscored = states['unscored'] ?? 0;
  if (unscored > 0) deps.write(`${String(unscored)} run(s) are unscored; see runs.jsonl for why\n`);
  return rebuilt.faultCount > 0 || unscored > 0 ? 3 : 0;
}

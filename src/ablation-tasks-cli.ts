/**
 * Command line that picks tasks from full dataset rows and writes the three
 * files a run is prepared from. Run it where the full rows are kept, not on
 * the machine the runs happen on.
 */

import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { pickTasks, toInstancesJsonl, toMirrorList } from './ablation-tasks.js';

export const TASKS_HELP = `nexus-eval-ablation-tasks: pick tasks and write what a run may see

Usage:
  nexus-eval-ablation-tasks --rows <file> --out-dir <dir> --count <n> --seed <text> [options]

Required:
  --rows <file>          Full dataset rows: JSON lines, or replies of the Hugging Face rows API.
  --out-dir <dir>        Where to write instances.jsonl, mirror.tsv and selection.json.
                         Existing files are not overwritten; remove the directory to pick again.
  --count <n>            How many tasks to pick.
  --seed <text>          Any text. The same rows, seed and options give the same tasks.
                         Write the seed and filters down before looking at the rows.

Options:
  --created-after <date>       Keep only tasks created after this date (UTC).
  --max-statement-chars <n>    Keep only tasks with a problem statement this short.
  --per-repo <n>               At most this many tasks from one repository. Default: 1.
  --note <text>                Recorded in selection.json, e.g. which rule was relaxed and why.
  --help

The rows hold the fix and the tests. Only instances.jsonl may go to the machine the runs happen on.
`;

export interface TasksCliDeps {
  readonly readFile: (path: string) => string;
  /** Writes a new file, and fails when the file exists. */
  readonly writeNew: (path: string, text: string) => void;
  readonly makeDir: (path: string) => void;
  readonly write: (text: string) => void;
}

function whole(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d{0,8}$/.test(value)) throw new Error(`${flag} must be a whole number above zero`);
  return Number(value);
}

function required(value: string | undefined, flag: string): string {
  if (value === undefined || value === '') throw new Error(`${flag} is required`);
  return value;
}

/** Runs the command line. Returns the exit code. */
export function runTasksCli(args: readonly string[], deps: TasksCliDeps): number {
  const { values } = parseArgs({
    args: [...args],
    options: {
      rows: { type: 'string' },
      'out-dir': { type: 'string' },
      count: { type: 'string' },
      seed: { type: 'string' },
      'created-after': { type: 'string' },
      'max-statement-chars': { type: 'string' },
      'per-repo': { type: 'string' },
      note: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    allowPositionals: false,
    strict: true,
  });
  if (values.help) {
    deps.write(TASKS_HELP);
    return 0;
  }
  const rowsFile = resolve(required(values.rows, '--rows'));
  const outDir = resolve(required(values['out-dir'], '--out-dir'));
  const count = whole(required(values.count, '--count'), '--count') ?? 0;
  const maxStatementChars = whole(values['max-statement-chars'], '--max-statement-chars');
  const perRepo = whole(values['per-repo'], '--per-repo');
  const note = values.note ?? '';
  // eslint-disable-next-line no-control-regex
  if (note.length > 500 || /[\u0000-\u001f\u007f]/.test(note))
    throw new Error('--note must be one line of at most 500 characters');

  const selection = pickTasks(deps.readFile(rowsFile), {
    count,
    seed: required(values.seed, '--seed'),
    ...(values['created-after'] !== undefined && { createdAfter: values['created-after'] }),
    ...(maxStatementChars !== undefined && { maxStatementChars }),
    ...(perRepo !== undefined && { perRepo }),
  });

  deps.makeDir(outDir);
  // The record first: if it exists, this directory already holds a pick and nothing is written.
  deps.writeNew(
    join(outDir, 'selection.json'),
    `${JSON.stringify({ ...selection.record, note: note === '' ? null : note }, null, 2)}\n`,
  );
  deps.writeNew(join(outDir, 'instances.jsonl'), toInstancesJsonl(selection));
  deps.writeNew(join(outDir, 'mirror.tsv'), toMirrorList(selection));
  deps.write(
    `picked ${String(selection.tasks.length)} of ${String(selection.record.rowsEligible)} eligible ` +
      `(${String(selection.record.rowsRead)} rows read): ${selection.record.picked.join(', ')}\n`,
  );
  return 0;
}

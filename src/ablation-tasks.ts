/**
 * Picks tasks for an ablation from full dataset rows and writes what a run may
 * see: the stripped instances file, the list of repositories to mirror, and a
 * record of how the tasks were picked.
 *
 * The full rows hold the fix and the tests. They are read here and must stay
 * off the machine the runs happen on; only the stripped file goes there.
 *
 * Nothing here calls a model or the network.
 */

import { createHash } from 'node:crypto';

import { assertCheckout } from './ablation-checkout.js';
import { TASK_FIELDS } from './ablation-record.js';

export { TASK_FIELDS };

const REQUIRED = ['instance_id', 'repo', 'base_commit', 'problem_statement'] as const;

export type TaskRow = Readonly<Record<string, unknown>>;

export interface PickOptions {
  /** How many tasks to pick. */
  readonly count: number;
  /** Any text. The same rows, seed and options give the same tasks in the same order. */
  readonly seed: string;
  /** Keep only tasks created after this moment (ISO date or date and time, read as UTC). */
  readonly createdAfter?: string;
  /** Keep only tasks whose problem statement is at most this many characters. */
  readonly maxStatementChars?: number;
  /** At most this many tasks from one repository. Defaults to 1, so a pick spans repositories. */
  readonly perRepo?: number;
}

export interface TaskSelection {
  /** The picked rows, stripped to the fields a run may see, in pick order. */
  readonly tasks: readonly Readonly<Record<string, string>>[];
  /** One entry per repository and base commit to mirror. */
  readonly mirror: readonly { readonly repo: string; readonly baseCommit: string }[];
  readonly record: {
    readonly seed: string;
    readonly count: number;
    readonly createdAfter: string | null;
    readonly maxStatementChars: number | null;
    readonly perRepo: number;
    /** Rows read, and rows left after the filters. */
    readonly rowsRead: number;
    readonly rowsEligible: number;
    /** Hash of the rows text, so the pick can be tied to the exact input. */
    readonly rowsSha256: string;
    /** Hash of the sorted instance ids of all rows: the same for the same tasks in any order or layout. */
    readonly idsSha256: string;
    /** Every eligible task in pick order, so that the pick can be checked and a changed seed or filter shows. */
    readonly ranked: readonly string[];
    readonly picked: readonly string[];
    /** Length and hash of each picked problem statement, which goes to the agents as written. */
    readonly statements: readonly { readonly id: string; readonly chars: number; readonly sha256: string }[];
  };
}

/**
 * Reads rows from JSON lines, or from the reply of the Hugging Face rows API
 * (`{ "rows": [{ "row": {...} }] }`), one or several replies one after another.
 */
export function parseRows(content: string): TaskRow[] {
  const text = content.replace(/^\uFEFF/, '');
  const rows: TaskRow[] = [];
  const take = (value: unknown, where: string): void => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error(`${where}: not an object`);
    }
    const fields = value as Record<string, unknown>;
    if (Array.isArray(fields['rows'])) {
      fields['rows'].forEach((entry, index) => {
        const each = `${where}, row ${String(index + 1)}`;
        const { row, truncated_cells: cut } = (entry ?? {}) as { row?: unknown; truncated_cells?: unknown };
        if (Array.isArray(cut) && cut.length > 0)
          throw new Error(`${each}: the reply cut some of its fields short`);
        take(row, each);
      });
      return;
    }
    rows.push(fields);
  };
  let whole: unknown;
  let isWhole = true;
  try {
    // One document, however it is laid out: a saved reply of the rows API.
    whole = JSON.parse(text);
  } catch {
    isWhole = false;
  }
  if (isWhole) {
    take(whole, 'rows');
  } else {
    text.split('\n').forEach((raw, index) => {
      if (raw.trim() === '') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(`rows line ${String(index + 1)}: not JSON`);
      }
      take(parsed, `rows line ${String(index + 1)}`);
    });
  }
  if (rows.length === 0) throw new Error('the rows file holds no row');
  return rows;
}

const DATE = /^(\d{4}-\d{2}-\d{2})([T ]\d{2}:\d{2}:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/;

/** Datasets write "2026-03-04 10:18:30" or an ISO form; both are read as UTC. */
function instant(value: string, what: string): number {
  const match = DATE.exec(value.trim());
  // The value is not echoed: it is text from a stranger.
  if (match === null) throw new Error(`${what} is not a date in the form 2026-03-04 or 2026-03-04 10:18:30`);
  const [, day = '', clock = 'T00:00:00', , zone = 'Z'] = match;
  const time = Date.parse(`${day}${clock.replace(' ', 'T')}${zone}`);
  // A day that does not exist, such as 30 February, is moved on by the parser; the day must come back unchanged.
  if (Number.isNaN(time) || new Date(Date.parse(`${day}T00:00:00Z`)).toISOString().slice(0, 10) !== day) {
    throw new Error(`${what} is not a real date`);
  }
  return time;
}

/** The form each kept field must have, so that nothing else can ride along in it. */
const SHAPES: Readonly<Record<string, RegExp>> = {
  version: /^[\w.+-]{1,32}$/,
  environment_setup_commit: /^[0-9a-f]{40}$/,
  created_at: DATE,
};

function strip(row: TaskRow, where: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of TASK_FIELDS) {
    const value = row[name];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') throw new Error(`${where}: ${name} is not text`);
    if (SHAPES[name]?.test(value) === false) throw new Error(`${where}: ${name} is not in the expected form`);
    out[name] = value;
  }
  for (const name of REQUIRED) {
    if ((out[name] ?? '') === '') throw new Error(`${where}: ${name} is missing`);
  }
  try {
    assertCheckout({
      instanceId: out['instance_id'] ?? '',
      repo: out['repo'] ?? '',
      baseCommit: out['base_commit'] ?? '',
    });
  } catch (error) {
    throw new Error(`${where}: ${(error as Error).message}`, { cause: error });
  }
  return out;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

function assertOptions(options: PickOptions): void {
  if (!Number.isInteger(options.count) || options.count < 1) {
    throw new Error('count must be a whole number above zero');
  }
  if (options.seed === '') throw new Error('a seed is required, so that the pick can be repeated');
  const perRepo = options.perRepo ?? 1;
  if (!Number.isInteger(perRepo) || perRepo < 1) throw new Error('perRepo must be a whole number above zero');
  const max = options.maxStatementChars;
  if (max !== undefined && (!Number.isInteger(max) || max < 1)) {
    throw new Error('maxStatementChars must be a whole number above zero');
  }
}

/**
 * Picks tasks. The order is by a hash of the seed and the instance id, so it
 * does not depend on the order of the rows, and nothing about a task's content
 * or difficulty enters the choice.
 *
 * What this cannot stop: trying seeds or filters until the tasks look good.
 * The record lists the whole order so a pick can be checked, but only a seed
 * and filters written down before the rows are looked at rule that out. A
 * limit on statement length leans the pick toward shorter, likely easier
 * tasks. One task per repository is even over neither repositories nor tasks.
 */
export function pickTasks(content: string, options: PickOptions): TaskSelection {
  assertOptions(options);
  const perRepo = options.perRepo ?? 1;
  const rows = parseRows(content);
  const after =
    options.createdAfter === undefined ? undefined : instant(options.createdAfter, 'createdAfter');

  const seen = new Set<string>();
  const eligible: Record<string, string>[] = [];
  rows.forEach((row, index) => {
    const task = strip(row, `row ${String(index + 1)}`);
    const id = task['instance_id'] ?? '';
    if (seen.has(id)) throw new Error(`row ${String(index + 1)}: ${id} is listed twice`);
    seen.add(id);
    if (after !== undefined) {
      const created = task['created_at'];
      if (created === undefined) throw new Error(`row ${String(index + 1)}: created_at is missing`);
      if (instant(created, `row ${String(index + 1)}: created_at`) <= after) return;
    }
    const max = options.maxStatementChars;
    if (max !== undefined && (task['problem_statement'] ?? '').length > max) return;
    eligible.push(task);
  });

  const rank = (id: string): string => sha256(`${options.seed}\u0000${id}`);
  const ordered = eligible
    .map((task) => ({ task, rank: rank(task['instance_id'] ?? '') }))
    .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));

  const tasks: Record<string, string>[] = [];
  const perRepoCount = new Map<string, number>();
  for (const { task } of ordered) {
    if (tasks.length === options.count) break;
    // GitHub takes names in any case as one repository.
    const repo = (task['repo'] ?? '').toLowerCase();
    const used = perRepoCount.get(repo) ?? 0;
    if (used >= perRepo) continue;
    perRepoCount.set(repo, used + 1);
    tasks.push(task);
  }
  if (tasks.length < options.count) {
    throw new Error(
      `only ${String(tasks.length)} of ${String(options.count)} tasks could be picked ` +
        `(${String(eligible.length)} of ${String(rows.length)} rows passed the filters)`,
    );
  }

  return {
    tasks,
    mirror: tasks.map((task) => ({ repo: task['repo'] ?? '', baseCommit: task['base_commit'] ?? '' })),
    record: {
      seed: options.seed,
      count: options.count,
      createdAfter: options.createdAfter ?? null,
      maxStatementChars: options.maxStatementChars ?? null,
      perRepo,
      rowsRead: rows.length,
      rowsEligible: eligible.length,
      rowsSha256: sha256(content),
      idsSha256: sha256([...seen].sort().join('\n')),
      ranked: ordered.map(({ task }) => task['instance_id'] ?? ''),
      picked: tasks.map((task) => task['instance_id'] ?? ''),
      statements: tasks.map((task) => ({
        id: task['instance_id'] ?? '',
        chars: (task['problem_statement'] ?? '').length,
        sha256: sha256(task['problem_statement'] ?? ''),
      })),
    },
  };
}

/** The instances file: one stripped task per line. */
export function toInstancesJsonl(selection: TaskSelection): string {
  return selection.tasks.map((task) => `${JSON.stringify(task)}\n`).join('');
}

/** The mirror list: repository and base commit, separated by a tab, one per line. */
export function toMirrorList(selection: TaskSelection): string {
  return selection.mirror.map(({ repo, baseCommit }) => `${repo}\t${baseCommit}\n`).join('');
}

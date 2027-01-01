import { describe, expect, it } from 'vitest';

import { parseInstances } from './ablation-cli.js';
import { TASK_FIELDS, parseRows, pickTasks, toInstancesJsonl, toMirrorList } from './ablation-tasks.js';
import { type TasksCliDeps, runTasksCli } from './ablation-tasks-cli.js';

const sha = (n: number): string => n.toString(16).padStart(40, '0');

/** A full dataset row, with the fields a run must never see. */
function row(n: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    repo: `owner${String(n % 4)}/repo${String(n % 4)}`,
    instance_id: `owner__repo-${String(n)}`,
    base_commit: sha(n),
    patch: 'THE FIX',
    test_patch: 'THE TESTS',
    problem_statement: `problem ${String(n)}`,
    hints_text: 'a hint',
    created_at: `2026-03-${String((n % 27) + 1).padStart(2, '0')} 10:00:00`,
    version: '1.0',
    meta: { num_modified_files: 1 },
    install_config: { install: 'pip install -e .' },
    FAIL_TO_PASS: ['t::a'],
    PASS_TO_PASS: ['t::b'],
    environment_setup_commit: sha(n),
    docker_image: 'image:latest',
    image_name: 'image:latest',
    interface: null,
    harbor_cpus: null,
    ...over,
  };
}
const rowsText = (count: number): string =>
  Array.from({ length: count }, (_, n) => JSON.stringify(row(n + 1))).join('\n') + '\n';

describe('parseRows', () => {
  it('reads JSON lines', () => {
    expect(parseRows(rowsText(3))).toHaveLength(3);
  });

  it('reads replies of the rows API, one or several', () => {
    const reply = (from: number): string =>
      JSON.stringify({
        features: [],
        rows: [
          { row_idx: 0, row: row(from) },
          { row_idx: 1, row: row(from + 1) },
        ],
      });
    expect(parseRows(`${reply(1)}\n${reply(3)}\n`).map((r) => r['instance_id'])).toEqual([
      'owner__repo-1',
      'owner__repo-2',
      'owner__repo-3',
      'owner__repo-4',
    ]);
  });

  it.each([
    ['text that is not JSON', 'x', /line 1: not JSON/],
    ['a list', '[]', /line 1: not an object/],
    ['a reply whose entry has no row', JSON.stringify({ rows: [{}] }), /line 1, row 1: not an object/],
    ['nothing', '\n', /holds no row/],
  ])('refuses %s', (_name, content, message) => {
    expect(() => parseRows(content)).toThrow(message);
  });
});

describe('pickTasks', () => {
  it('keeps only the fields a run may see', () => {
    const { tasks } = pickTasks(rowsText(8), { count: 2, seed: 's' });
    for (const task of tasks) {
      expect(Object.keys(task).every((name) => (TASK_FIELDS as readonly string[]).includes(name))).toBe(true);
      expect(JSON.stringify(task)).not.toMatch(/THE FIX|THE TESTS|a hint|t::a|image:latest/);
    }
  });

  it('writes a file the run command line accepts', () => {
    const selection = pickTasks(rowsText(8), { count: 3, seed: 's' });
    const instances = parseInstances(toInstancesJsonl(selection));
    expect(instances.map((one) => one.instanceId)).toEqual(selection.record.picked);
  });

  it('gives the same pick for the same seed, whatever the order of the rows', () => {
    const forward = rowsText(12);
    const backward = forward.trim().split('\n').reverse().join('\n');
    const a = pickTasks(forward, { count: 3, seed: 'pilot' });
    const b = pickTasks(backward, { count: 3, seed: 'pilot' });
    expect(a.record.picked).toEqual(b.record.picked);
    expect(a.record.rowsSha256).not.toBe(b.record.rowsSha256);
  });

  it('gives another pick for another seed', () => {
    const a = pickTasks(rowsText(40), { count: 3, seed: 'one', perRepo: 40 });
    const b = pickTasks(rowsText(40), { count: 3, seed: 'two', perRepo: 40 });
    expect(a.record.picked).not.toEqual(b.record.picked);
  });

  it('takes one task per repository unless told otherwise', () => {
    const { tasks } = pickTasks(rowsText(20), { count: 4, seed: 's' });
    expect(new Set(tasks.map((task) => task['repo'])).size).toBe(4);
    expect(() => pickTasks(rowsText(20), { count: 5, seed: 's' })).toThrow(/only 4 of 5 tasks/);
    expect(pickTasks(rowsText(20), { count: 5, seed: 's', perRepo: 2 }).tasks).toHaveLength(5);
  });

  it('keeps only tasks created after a date, read as UTC', () => {
    const { record, tasks } = pickTasks(rowsText(27), {
      count: 2,
      seed: 's',
      createdAfter: '2026-03-20',
      perRepo: 9,
    });
    expect(record.rowsEligible).toBe(8);
    for (const task of tasks) expect((task['created_at'] ?? '') > '2026-03-20').toBe(true);
  });

  it('does not count a task created at the very moment named', () => {
    const one = JSON.stringify(row(1, { created_at: '2026-03-05T10:00:00Z' }));
    expect(() => pickTasks(one, { count: 1, seed: 's', createdAfter: '2026-03-05 10:00:00' })).toThrow(
      /only 0 of 1/,
    );
    expect(pickTasks(one, { count: 1, seed: 's', createdAfter: '2026-03-05 09:59:59' }).tasks).toHaveLength(
      1,
    );
  });

  it('keeps only short enough problem statements', () => {
    const text = [row(1, { problem_statement: 'x'.repeat(50) }), row(2)]
      .map((r) => JSON.stringify(r))
      .join('\n');
    const { record } = pickTasks(text, { count: 1, seed: 's', maxStatementChars: 20 });
    expect(record.picked).toEqual(['owner__repo-2']);
  });

  it('lists what to mirror and records how the pick was made', () => {
    const selection = pickTasks(rowsText(8), { count: 2, seed: 'pilot' });
    expect(toMirrorList(selection)).toBe(
      selection.tasks.map((task) => `${task['repo'] ?? ''}\t${task['base_commit'] ?? ''}\n`).join(''),
    );
    expect(selection.record).toMatchObject({
      seed: 'pilot',
      count: 2,
      createdAfter: null,
      maxStatementChars: null,
      perRepo: 1,
      rowsRead: 8,
      rowsEligible: 8,
    });
    expect(selection.record.rowsSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    [
      'a row listed twice',
      `${JSON.stringify(row(1))}\n${JSON.stringify(row(1))}`,
      {},
      /row 2: owner__repo-1 is listed twice/,
    ],
    [
      'a row with no problem statement',
      JSON.stringify(row(1, { problem_statement: '' })),
      {},
      /row 1: problem_statement is missing/,
    ],
    [
      'a base commit that is not a hash',
      JSON.stringify(row(1, { base_commit: 'main' })),
      {},
      /row 1: base commit/,
    ],
    ['a field that is not text', JSON.stringify(row(1, { version: 3 })), {}, /row 1: version is not text/],
    [
      'a date that cannot be read',
      JSON.stringify(row(1, { created_at: 'soon' })),
      { createdAfter: '2026-01-01' },
      /created_at is not a date/,
    ],
    [
      'a date filter on a row with no date',
      JSON.stringify(row(1, { created_at: null })),
      { createdAfter: '2026-01-01' },
      /created_at is missing/,
    ],
    [
      'a filter date that cannot be read',
      JSON.stringify(row(1)),
      { createdAfter: 'spring' },
      /createdAfter is not a date/,
    ],
    ['no seed', JSON.stringify(row(1)), { seed: '' }, /seed is required/],
    ['a count of zero', JSON.stringify(row(1)), { count: 0 }, /count must be/],
  ])('refuses %s', (_name, content, over, message) => {
    expect(() => pickTasks(content, { count: 1, seed: 's', ...over })).toThrow(message);
  });
});

describe('runTasksCli', () => {
  function deps(text = rowsText(8)): { deps: TasksCliDeps; files: Map<string, string>; out: string[] } {
    const files = new Map<string, string>();
    const out: string[] = [];
    return {
      files,
      out,
      deps: {
        readFile: () => text,
        makeDir: () => undefined,
        writeNew: (path, content) => {
          if (files.has(path)) throw new Error(`EEXIST ${path}`);
          files.set(path, content);
        },
        write: (line) => out.push(line),
      },
    };
  }
  const ARGS = ['--rows', 'rows.jsonl', '--out-dir', '/o', '--count', '2', '--seed', 'pilot'];

  it('writes the three files and says what it picked', () => {
    const { deps: d, files, out } = deps();
    expect(runTasksCli([...ARGS, '--note', 'release-date rule relaxed for the pilot'], d)).toBe(0);
    expect([...files.keys()]).toEqual(['/o/selection.json', '/o/instances.jsonl', '/o/mirror.tsv']);
    const record = JSON.parse(files.get('/o/selection.json') ?? '') as { picked: string[]; note: string };
    expect(record.note).toBe('release-date rule relaxed for the pilot');
    expect(parseInstances(files.get('/o/instances.jsonl') ?? '').map((one) => one.instanceId)).toEqual(
      record.picked,
    );
    expect(out.join('')).toContain(`picked 2 of 8 eligible (8 rows read): ${record.picked.join(', ')}`);
  });

  it('writes nothing when the directory already holds a pick', () => {
    const { deps: d, files } = deps();
    runTasksCli(ARGS, d);
    const before = new Map(files);
    expect(() => runTasksCli([...ARGS.slice(0, 7), 'other'], d)).toThrow(/EEXIST/);
    expect(files).toEqual(before);
  });

  it('writes nothing when the pick fails', () => {
    const { deps: d, files } = deps();
    expect(() => runTasksCli([...ARGS.slice(0, 5), '9', ...ARGS.slice(6)], d)).toThrow(/only 4 of 9/);
    expect(files.size).toBe(0);
  });

  it('passes the filters on', () => {
    const { deps: d, files } = deps(rowsText(27));
    runTasksCli(
      [...ARGS, '--created-after', '2026-03-20', '--per-repo', '3', '--max-statement-chars', '100'],
      d,
    );
    expect(JSON.parse(files.get('/o/selection.json') ?? '')).toMatchObject({
      createdAfter: '2026-03-20',
      perRepo: 3,
      maxStatementChars: 100,
      rowsEligible: 8,
      note: null,
    });
  });

  it.each([
    ['no rows file', ARGS.slice(2), /--rows is required/],
    ['no output directory', [...ARGS.slice(0, 2), ...ARGS.slice(4)], /--out-dir is required/],
    ['no count', [...ARGS.slice(0, 4), ...ARGS.slice(6)], /--count is required/],
    ['no seed', ARGS.slice(0, 6), /--seed is required/],
    ['a count that is not a number', [...ARGS.slice(0, 5), '2.5', ...ARGS.slice(6)], /--count must be/],
    ['a note with a line break', [...ARGS, '--note', 'a\nb'], /--note must be one line/],
    ['an unknown flag', [...ARGS, '--all'], /all/],
  ])('refuses %s', (_name, args, message) => {
    const { deps: d, files } = deps();
    expect(() => runTasksCli(args, d)).toThrow(message);
    expect(files.size).toBe(0);
  });

  it('prints help', () => {
    const { deps: d, out } = deps();
    expect(runTasksCli(['--help'], d)).toBe(0);
    expect(out.join('')).toContain('nexus-eval-ablation-tasks');
  });
});

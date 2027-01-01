import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { SCORE_ROWS_HELP, runScoreRowsCli, scoringRows } from './ablation-score-rows.js';
import type { ScoreRowsDeps } from './ablation-score-rows.js';

const sha = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

const row = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  instance_id: id,
  repo: 'o/r',
  base_commit: 'a'.repeat(40),
  problem_statement: 'p',
  patch: 'the fix',
  test_patch: 'the tests',
  image_name: `registry.example/ns/${id}:latest`,
  install_config: { install: 'pip install -e .', test_cmd: 'pytest', python: '3.11' },
  ...over,
});
const jsonl = (rows: unknown[]): string => rows.map((each) => `${JSON.stringify(each)}\n`).join('');
const bytes = (text: string): Uint8Array => Buffer.from(text, 'utf8');
const build = (rows: unknown[], picked: string[], rowsSha256?: string) => {
  const text = jsonl(rows);
  return scoringRows(bytes(text), { picked, rowsSha256: rowsSha256 ?? sha(text) });
};

describe('scoringRows', () => {
  it('keeps the picked rows whole, in pick order, and no other row', () => {
    const rows = [row('a__a-1'), row('b__b-2'), row('c__c-3')];
    const out = build(rows, ['c__c-3', 'a__a-1']);
    expect(out.accepted).toEqual(['c__c-3', 'a__a-1']);
    expect(out.refused).toEqual([]);
    expect(out.rows).toBe(jsonl([rows[2], rows[0]]));
    expect(out.images).toEqual([
      { id: 'c__c-3', imageName: 'registry.example/ns/c__c-3:latest' },
      { id: 'a__a-1', imageName: 'registry.example/ns/a__a-1:latest' },
    ]);
  });

  it('refuses rows that are not the ones the pick was made from', () => {
    expect(() => build([row('a__a-1')], ['a__a-1'], 'f'.repeat(64))).toThrow(
      /not the file the pick was made from/,
    );
  });

  it('refuses a pick it cannot find whole in the rows', () => {
    expect(() => build([row('a__a-1')], ['b__b-2'])).toThrow(/not in the rows/);
    expect(() => build([row('a__a-1'), row('a__a-1')], ['a__a-1'])).toThrow(/more than once/);
    expect(() => build([row('a__a-1')], [])).toThrow(/names no task/);
    expect(() => build([row('a__a-1')], ['a__a-1', 'a__a-1'])).toThrow(/twice/);
    expect(() => build([row('a__a-1')], ['../x'])).toThrow(/instance id/);
  });

  it.each([
    ['has no install settings', { install_config: undefined }, 'no_install_config'],
    ['has install settings that are null', { install_config: null }, 'no_install_config'],
    ['has install settings that are text', { install_config: '{"install":"x"}' }, 'no_install_config'],
    ['has install settings that are a list', { install_config: [] }, 'no_install_config'],
    [
      'asks for a capability',
      { install_config: { docker_specs: { run_args: { cap_add: ['SYS_ADMIN'] } } } },
      'capability',
    ],
    [
      'gives capabilities as text',
      { install_config: { docker_specs: { run_args: { cap_add: 'ALL' } } } },
      'capability',
    ],
    [
      'gives run settings that are not an object',
      { install_config: { docker_specs: { run_args: 'x' } } },
      'capability',
    ],
    [
      'gives container settings that are not an object',
      { install_config: { docker_specs: 7 } },
      'capability',
    ],
    ['names no image', { image_name: undefined }, 'no_image'],
    ['names an empty image', { image_name: '' }, 'no_image'],
    ['names an image that is not text', { image_name: 7 }, 'no_image'],
    ['names an image with a space in it', { image_name: 'a b' }, 'no_image'],
    ['names an image with a control character in it', { image_name: 'a\u001b[31m' }, 'no_image'],
    ['names an image that begins with a dash', { image_name: '--privileged' }, 'no_image'],
    ['names an image longer than the limit', { image_name: 'a'.repeat(513) }, 'no_image'],
    [
      'would have the tool fetch a requirements file',
      { install_config: { packages: 'requirements.txt' } },
      'host_fetch',
    ],
    [
      'would have the tool fetch an environment file',
      { install_config: { packages: 'environment.yml' } },
      'host_fetch',
    ],
  ] as const)('leaves out a row that %s, and says why', (_name, over, reason) => {
    const out = build([row('a__a-1', over), row('b__b-2')], ['a__a-1', 'b__b-2']);
    expect(out.refused).toEqual([{ id: 'a__a-1', reason }]);
    expect(out.accepted).toEqual(['b__b-2']);
    expect(out.rows).toBe(jsonl([row('b__b-2')]));
    expect(out.images.map((image) => image.id)).toEqual(['b__b-2']);
  });

  it.each([
    ['an empty list of capabilities', { docker_specs: { run_args: { cap_add: [] } } }],
    ['container settings with no run settings', { docker_specs: {} }],
    ['packages given as a list of names', { packages: 'numpy scipy' }],
  ] as const)('takes a row with %s', (_name, config) => {
    const out = build([row('a__a-1', { install_config: config })], ['a__a-1']);
    expect(out.accepted).toEqual(['a__a-1']);
  });

  it('gives the first reason that applies', () => {
    const out = build([row('a__a-1', { install_config: undefined, image_name: undefined })], ['a__a-1']);
    expect(out.refused).toEqual([{ id: 'a__a-1', reason: 'no_install_config' }]);
  });

  it('refuses rows that are not UTF-8 text', () => {
    const bad = Buffer.concat([Buffer.from(jsonl([row('a__a-1')])), Buffer.from([0xff])]);
    expect(() => scoringRows(bad, { picked: ['a__a-1'], rowsSha256: sha(bad) })).toThrow(/UTF-8/);
  });
});

interface World {
  deps: ScoreRowsDeps;
  files: Map<string, string>;
  dirs: string[];
  printed: string[];
}
const ROWS = jsonl([row('a__a-1'), row('b__b-2', { image_name: undefined }), row('c__c-3')]);
const selection = (picked: string[], rowsSha256 = sha(ROWS)): string =>
  JSON.stringify({ seed: 's', picked, rowsSha256, ranked: picked });

function world(over: { selection?: string; existing?: string[]; failWrite?: string } = {}): World {
  const files = new Map<string, string>();
  const dirs: string[] = [...(over.existing ?? [])];
  const printed: string[] = [];
  const deps: ScoreRowsDeps = {
    readPlain: (path) => {
      if (path === '/lap/rows.jsonl') return Promise.resolve(bytes(ROWS));
      if (path === '/lap/pick/selection.json') {
        return Promise.resolve(bytes(over.selection ?? selection(['a__a-1', 'c__c-3'])));
      }
      return Promise.reject(new Error(`no such file ${path}`));
    },
    makeNewDir: (path) => {
      if (dirs.includes(path)) return Promise.reject(new Error('exists'));
      dirs.push(path);
      return Promise.resolve();
    },
    writeNew: (path, text) => {
      if (path === over.failWrite) return Promise.reject(new Error('disk full'));
      files.set(path, text);
      return Promise.resolve();
    },
    write: (text) => {
      printed.push(text);
    },
  };
  return { deps, files, dirs, printed };
}
const ARGS = [
  '--rows',
  '/lap/rows.jsonl',
  '--selection',
  '/lap/pick/selection.json',
  '--out',
  '/lap/scoring-rows',
];

describe('runScoreRowsCli', () => {
  it('prints help and touches nothing', async () => {
    const w = world();
    expect(await runScoreRowsCli(['--help'], w.deps)).toBe(0);
    expect(w.printed.join('')).toBe(SCORE_ROWS_HELP);
    expect(w.dirs).toEqual([]);
  });

  it('writes the rows and a record of them into a new directory', async () => {
    const w = world();
    expect(await runScoreRowsCli(ARGS, w.deps)).toBe(0);
    expect(w.dirs).toEqual(['/lap/scoring-rows']);
    const rows = w.files.get('/lap/scoring-rows/rows.jsonl') ?? '';
    expect(rows).toBe(jsonl([row('a__a-1'), row('c__c-3')]));
    expect(JSON.parse(w.files.get('/lap/scoring-rows/rows-record.json') ?? '{}')).toEqual({
      sourceRowsSha256: sha(ROWS),
      rowsSha256: sha(rows),
      picked: ['a__a-1', 'c__c-3'],
      accepted: ['a__a-1', 'c__c-3'],
      refused: [],
      images: [
        { id: 'a__a-1', imageName: 'registry.example/ns/a__a-1:latest' },
        { id: 'c__c-3', imageName: 'registry.example/ns/c__c-3:latest' },
      ],
    });
    expect(w.printed.join('')).toMatch(/rows: 2 accepted, 0 refused/);
  });

  it('returns 3, writes the rows it took and names the refused ones by id and reason only', async () => {
    const w = world({ selection: selection(['a__a-1', 'b__b-2']) });
    expect(await runScoreRowsCli(ARGS, w.deps)).toBe(3);
    expect(w.files.get('/lap/scoring-rows/rows.jsonl')).toBe(jsonl([row('a__a-1')]));
    expect(w.printed.join('')).toMatch(/refused b__b-2: no_image/);
    expect(w.printed.join('')).not.toContain('registry.example');
  });

  it('writes nothing when no row can be used', async () => {
    const w = world({ selection: selection(['b__b-2']) });
    await expect(runScoreRowsCli(ARGS, w.deps)).rejects.toThrow(/no row can be used/);
    expect(w.dirs).toEqual([]);
  });

  it('refuses, writing nothing, a selection it cannot use or rows of another pick', async () => {
    for (const [bad, reason] of [
      ['{oops', /selection/],
      ['[]', /selection/],
      [JSON.stringify({ picked: ['a__a-1'] }), /selection/],
      [JSON.stringify({ picked: 'a__a-1', rowsSha256: sha(ROWS) }), /selection/],
      [JSON.stringify({ picked: [7], rowsSha256: sha(ROWS) }), /selection/],
      [selection(['a__a-1'], 'F'.repeat(64)), /selection/],
      [selection(['a__a-1'], 'f'.repeat(64)), /not the file the pick was made from/],
    ] as const) {
      const w = world({ selection: bad });
      await expect(runScoreRowsCli(ARGS, w.deps), bad).rejects.toThrow(reason);
      expect(w.dirs).toEqual([]);
    }
  });

  it('refuses arguments it cannot use, and an output directory that exists', async () => {
    const w = world();
    await expect(runScoreRowsCli(ARGS.slice(0, 4), w.deps)).rejects.toThrow(/--out is required/);
    await expect(runScoreRowsCli([...ARGS, '--rows', 'x'], w.deps)).rejects.toThrow(/given twice/);
    await expect(runScoreRowsCli([...ARGS, '--more'], w.deps)).rejects.toThrow(/unknown argument/);
    await expect(runScoreRowsCli(['--help', '--rows', 'x'], w.deps)).rejects.toThrow(/by itself/);
    const there = world({ existing: ['/lap/scoring-rows'] });
    await expect(runScoreRowsCli(ARGS, there.deps)).rejects.toThrow(/exists/);
    expect(there.files.size).toBe(0);
  });

  it('says the output is incomplete when a write fails', async () => {
    const w = world({ failWrite: '/lap/scoring-rows/rows-record.json' });
    await expect(runScoreRowsCli(ARGS, w.deps)).rejects.toThrow(/incomplete/);
  });
});

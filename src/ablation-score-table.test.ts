import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { SCORE_TABLE_HELP, buildScoreTable, runScoreTableCli } from './ablation-score-table.js';
import type { ScoreTableDeps } from './ablation-score-table.js';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const run = (arm: string, instanceId: string, state = 'to_score'): string => line({ instanceId, arm, state });
const verdict = (
  arm: string,
  instanceId: string,
  value: string,
  over: Record<string, unknown> = {},
): string => line({ arm, instanceId, verdict: value, ...over });

const A = 'a__a-1';
const B = 'b__b-2';
const C = 'c__c-3';
const two = (ids: string[]): string =>
  ids.map((id) => run('full', id)).join('') + ids.map((id) => run('single-shot', id)).join('');

describe('buildScoreTable', () => {
  it('counts resolved over the instances every arm was measured on', () => {
    const out = buildScoreTable({
      runs: two([A, B]),
      verdicts: [
        verdict('full', A, 'resolved') + verdict('full', B, 'resolved'),
        verdict('single-shot', A, 'resolved') + verdict('single-shot', B, 'unresolved'),
      ],
      usable: `${A}\n${B}\n`,
    });
    expect(out.compared).toEqual([A, B]);
    expect(out.left).toEqual([]);
    expect(out.arms).toMatchObject([
      { arm: 'full', stubbed: [], resolved: 2, of: 2, refused: 0 },
      { arm: 'single-shot', resolved: 1, of: 2, refused: 0 },
    ]);
    expect(out.arms[1]?.stubbed).toContain('decompose');
    expect(out.pairs).toEqual([
      { first: 'full', second: 'single-shot', both: 1, onlyFirst: 1, onlySecond: 0, neither: 0 },
    ]);
  });

  it.each(['refused', 'unscored', 'not_run'])(
    'leaves an instance that is %s in one arm out of every arm',
    (state) => {
      const out = buildScoreTable({
        runs: run('full', A) + run('full', B) + run('single-shot', A) + run('single-shot', B, state),
        verdicts: [
          verdict('full', A, 'unresolved') +
            verdict('full', B, 'resolved') +
            verdict('single-shot', A, 'resolved'),
        ],
        usable: `${A}\n${B}`,
      });
      expect(out.compared).toEqual([A]);
      expect(out.left).toEqual([{ instanceId: B, because: [{ arm: 'single-shot', outcome: state }] }]);
      expect(out.arms).toMatchObject([
        { arm: 'full', resolved: 0, of: 1, refused: 0, outcomes: { resolved: 1, unresolved: 1 } },
        {
          arm: 'single-shot',
          resolved: 1,
          of: 1,
          refused: state === 'refused' ? 1 : 0,
          outcomes: { [state]: 1 },
        },
      ]);
    },
  );

  it('leaves out an instance whose reference fix did not pass, whatever its verdicts say', () => {
    const out = buildScoreTable({
      runs: two([A, B]),
      verdicts: [
        // The reader gives an instance that was never handed to the tool an error; the other arm has no line.
        verdict('full', A, 'resolved') + verdict('full', B, 'error'),
        verdict('single-shot', A, 'resolved'),
      ],
      usable: A,
    });
    expect(out.compared).toEqual([A]);
    expect(out.left).toEqual([
      {
        instanceId: B,
        because: [
          { arm: 'full', outcome: 'unusable_task' },
          { arm: 'single-shot', outcome: 'unusable_task' },
        ],
      },
    ]);
  });

  it('keeps a refusal visible on an instance that is unusable as well', () => {
    const out = buildScoreTable({
      runs: run('full', A) + run('full', B, 'refused'),
      verdicts: [verdict('full', A, 'resolved')],
      usable: A,
    });
    expect(out.arms[0]).toMatchObject({ refused: 1, outcomes: { refused: 1, unusable_task: 0 } });
  });

  it.each(['unresolved', 'patch_did_not_apply', 'timeout', 'error'])(
    'counts %s against the arm and does not leave the instance out',
    (value) => {
      const out = buildScoreTable({
        runs: two([A]),
        verdicts: [verdict('full', A, value) + verdict('single-shot', A, 'resolved')],
        usable: A,
      });
      expect(out.compared).toEqual([A]);
      expect(out.arms).toMatchObject([
        { resolved: 0, of: 1, outcomes: { [value]: 1 } },
        { resolved: 1, of: 1 },
      ]);
    },
  );

  it('counts an empty patch against the arm, without a verdict', () => {
    const out = buildScoreTable({
      runs: run('full', A, 'empty_patch') + run('single-shot', A),
      verdicts: [verdict('single-shot', A, 'resolved')],
      usable: A,
    });
    expect(out.arms).toMatchObject([
      { resolved: 0, of: 1, outcomes: { empty_patch: 1 } },
      { resolved: 1, of: 1 },
    ]);
    expect(out.pairs).toMatchObject([{ both: 0, onlyFirst: 0, onlySecond: 1, neither: 0 }]);
  });

  it('counts the verdicts that were read from a place a patch can write', () => {
    const out = buildScoreTable({
      runs: run('full', A) + run('full', B),
      verdicts: [
        verdict('full', A, 'timeout', { fromPatchWritableLog: true }) +
          verdict('full', B, 'error', { ungradable: true }),
      ],
      usable: `${A}\n${B}`,
    });
    expect(out.arms[0]).toMatchObject({ fromPatchWritableLog: 1, ungradable: 1 });
    expect(out.results).toEqual([
      { arm: 'full', instanceId: A, outcome: 'timeout', compared: true, fromPatchWritableLog: true },
      { arm: 'full', instanceId: B, outcome: 'error', compared: true, ungradable: true },
    ]);
  });

  it('compares every two arms', () => {
    const arms = ['full', 'minus-qa', 'worker-verifier'];
    const out = buildScoreTable({
      runs: arms.map((arm) => run(arm, A)).join(''),
      verdicts: arms.map((arm) => verdict(arm, A, arm === 'minus-qa' ? 'resolved' : 'unresolved')),
      usable: A,
    });
    expect(out.pairs).toEqual([
      { first: 'full', second: 'minus-qa', both: 0, onlyFirst: 0, onlySecond: 1, neither: 0 },
      { first: 'full', second: 'worker-verifier', both: 0, onlyFirst: 0, onlySecond: 0, neither: 1 },
      { first: 'minus-qa', second: 'worker-verifier', both: 0, onlyFirst: 1, onlySecond: 0, neither: 0 },
    ]);
  });

  const good = {
    runs: two([A]),
    verdicts: [verdict('full', A, 'resolved') + verdict('single-shot', A, 'resolved')],
    usable: A,
  };
  it.each([
    ['a patch with no verdict', { verdicts: [verdict('full', A, 'resolved')] }, /no verdict/],
    [
      'two verdicts for one run',
      { verdicts: [...good.verdicts, verdict('full', A, 'resolved')] },
      /more than one verdict/,
    ],
    [
      'a verdict for a run that is not there',
      { verdicts: [...good.verdicts, verdict('full', B, 'resolved')] },
      /not in the runs file/,
    ],
    [
      'a verdict for a run that was not marked for scoring',
      { runs: run('full', A, 'refused') + run('single-shot', A) },
      /not marked for scoring/,
    ],
    ['a verdict that is not on the list', { verdicts: [verdict('full', A, 'refused')] }, /verdict/],
    ['a verdict line that is not JSON', { verdicts: ['{oops\n'] }, /verdicts file 1, line 1/],
    [
      'a flag that is not true',
      { verdicts: [verdict('full', A, 'error', { ungradable: 'yes' })] },
      /verdict/,
    ],
    ['a run listed twice', { runs: two([A]) + run('full', A) }, /twice/],
    ['an arm that lacks an instance', { runs: two([A]) + run('full', B) }, /every arm/],
    ['an arm that is not known', { runs: run('minus-all', A) }, /runs file, line 1/],
    ['a state that is not known', { runs: run('full', A, 'fine') }, /runs file, line 1/],
    ['an id that is not one', { runs: run('full', '../x') }, /instance id/],
    ['a runs file with no run', { runs: '\n', verdicts: [] }, /no run/],
    ['a usable id that is not in the runs', { usable: `${A}\n${C}` }, /usable/],
    ['a usable id listed twice', { usable: `${A}\n${A}` }, /usable/],
    ['no usable id', { usable: '\n' }, /usable/],
  ] as const)('refuses %s', (_name, over, reason) => {
    expect(() => buildScoreTable({ ...good, ...over })).toThrow(reason);
  });

  it('reads files with carriage returns and blank lines', () => {
    const crlf = (text: string): string => `\n${text.replaceAll('\n', '\r\n')}\r\n`;
    const out = buildScoreTable({
      runs: crlf(good.runs),
      verdicts: good.verdicts.map(crlf),
      usable: crlf(A),
    });
    expect(out.compared).toEqual([A]);
  });
});

const FILES: Record<string, string> = {
  '/lap/runs.jsonl': two([A, B]),
  '/lap/v-full.jsonl': verdict('full', A, 'resolved') + verdict('full', B, 'resolved'),
  '/lap/v-one.jsonl': verdict('single-shot', A, 'error') + verdict('single-shot', B, 'resolved'),
  '/lap/usable.txt': `${A}\n${B}\n`,
};
const ARGS = [
  ...['--runs', '/lap/runs.jsonl', '--verdicts', '/lap/v-full.jsonl', '--verdicts', '/lap/v-one.jsonl'],
  ...['--usable', '/lap/usable.txt', '--out', '/lap/table'],
];

function world(
  over: { files?: Record<string, string | Uint8Array>; existing?: string[]; failWrite?: string } = {},
) {
  const files = new Map<string, string>();
  const dirs = [...(over.existing ?? [])];
  const printed: string[] = [];
  const deps: ScoreTableDeps = {
    readPlain: (path, maxBytes) => {
      const found = { ...FILES, ...over.files }[path];
      if (found === undefined) return Promise.reject(new Error(`no such file ${path}`));
      const bytes = typeof found === 'string' ? Buffer.from(found) : found;
      return bytes.length > maxBytes || maxBytes < 1024 * 1024
        ? Promise.reject(new Error('limit'))
        : Promise.resolve(bytes);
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

describe('runScoreTableCli', () => {
  it('prints help and touches nothing', async () => {
    const w = world();
    expect(await runScoreTableCli(['--help'], w.deps)).toBe(0);
    expect(w.printed.join('')).toBe(SCORE_TABLE_HELP);
    expect(w.dirs).toEqual([]);
  });

  it('writes the results and the table, with the fingerprints of what it read', async () => {
    const w = world();
    expect(await runScoreTableCli(ARGS, w.deps)).toBe(0);
    expect(w.files.get('/lap/table/results.jsonl')?.split('\n')).toHaveLength(5);
    const table = JSON.parse(w.files.get('/lap/table/table.json') ?? '{}') as Record<string, unknown>;
    expect(table).toMatchObject({
      inputs: {
        runsSha256: sha(FILES['/lap/runs.jsonl'] ?? ''),
        verdictsSha256: [sha(FILES['/lap/v-full.jsonl'] ?? ''), sha(FILES['/lap/v-one.jsonl'] ?? '')],
        usableSha256: sha(FILES['/lap/usable.txt'] ?? ''),
      },
      instances: 2,
      compared: [A, B],
      left: [],
    });
    expect(table).not.toHaveProperty('results');
    const text = w.printed.join('');
    expect(text).toMatch(/compared: 2 of 2 instances/);
    expect(text).toMatch(/full: resolved 2 of 2; refused 0; error 0; stubbed: none/);
    expect(text).toMatch(
      /single-shot: resolved 1 of 2; refused 0; error 1; stubbed: research, plan, vote, decompose, qaReview/,
    );
    expect(text).toMatch(/full and single-shot: both 1, only full 1, only single-shot 0, neither 0/);
  });

  it('returns 3 and says so when an instance was left out, or none is left', async () => {
    const some = world({ files: { '/lap/usable.txt': A } });
    expect(await runScoreTableCli(ARGS, some.deps)).toBe(3);
    expect(some.printed.join('')).toMatch(/compared: 1 of 2 instances/);
    expect(some.printed.join('')).toMatch(/left out b__b-2: full unusable_task, single-shot unusable_task/);
    const none = world({
      files: {
        '/lap/runs.jsonl': run('full', A, 'refused') + run('single-shot', A),
        '/lap/v-full.jsonl': '',
        '/lap/v-one.jsonl': verdict('single-shot', A, 'resolved'),
        '/lap/usable.txt': A,
      },
    });
    expect(await runScoreTableCli(ARGS, none.deps)).toBe(3);
    expect(none.printed.join('')).toMatch(/no instance can be compared/);
  });

  it('refuses arguments it cannot use, and writes nothing', async () => {
    const w = world();
    await expect(runScoreTableCli(ARGS.slice(2), w.deps)).rejects.toThrow(/--runs is required/);
    await expect(runScoreTableCli(ARGS.slice(0, 2), w.deps)).rejects.toThrow(/--verdicts is required/);
    await expect(runScoreTableCli([...ARGS, '--out', 'x'], w.deps)).rejects.toThrow(/given twice/);
    await expect(runScoreTableCli([...ARGS, '--more'], w.deps)).rejects.toThrow(/unknown argument/);
    await expect(runScoreTableCli(['--runs', '--out'], w.deps)).rejects.toThrow(/needs a value/);
    await expect(runScoreTableCli(['--runs', ''], w.deps)).rejects.toThrow(/needs a value/);
    await expect(runScoreTableCli(['--runs'], w.deps)).rejects.toThrow(/needs a value/);
    const binary = world({ files: { '/lap/usable.txt': Uint8Array.from([0xff]) } });
    await expect(runScoreTableCli(ARGS, binary.deps)).rejects.toThrow(/usable file is not UTF-8/);
    expect([...w.dirs, ...binary.dirs]).toEqual([]);
    await expect(runScoreTableCli(ARGS, world({ existing: ['/lap/table'] }).deps)).rejects.toThrow(/exists/);
  });

  it('says the output is incomplete when a write fails', async () => {
    await expect(runScoreTableCli(ARGS, world({ failWrite: '/lap/table/table.json' }).deps)).rejects.toThrow(
      /incomplete/,
    );
  });
});

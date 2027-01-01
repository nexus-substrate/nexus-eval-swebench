import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { SCORE_TABLE_HELP, buildScoreTable, runScoreTableCli } from './ablation-score-table.js';
import type { ScoreTableDeps, TableInput } from './ablation-score-table.js';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const run = (arm: string, instanceId: string, state = 'to_score'): string => line({ instanceId, arm, state });
const RUNS_SHA = 'ab'.repeat(32);
const verdict = (
  arm: string,
  instanceId: string,
  value: string,
  over: Record<string, unknown> = {},
): string => line({ arm, instanceId, verdict: value, runId: `${arm}-1`, runsSha256: RUNS_SHA, ...over });
const table = (input: Omit<TableInput, 'runsSha256'>) => buildScoreTable({ runsSha256: RUNS_SHA, ...input });

const A = 'a__a-1';
const B = 'b__b-2';
const C = 'c__c-3';
const two = (ids: string[]): string =>
  ids.map((id) => run('full', id)).join('') + ids.map((id) => run('single-shot', id)).join('');

describe('buildScoreTable', () => {
  it('counts resolved over the instances every arm was measured on', () => {
    const out = table({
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
      { arm: 'full', stubbed: [], resolved: 2, of: 2 },
      { arm: 'single-shot', resolved: 1, of: 2 },
    ]);
    expect(out.arms[1]?.stubbed).toContain('decompose');
    expect(out.pairs).toEqual([
      { first: 'full', second: 'single-shot', both: 1, onlyFirst: 1, onlySecond: 0, neither: 0 },
    ]);
  });

  it.each(['refused', 'not_started', 'unscored', 'not_run'])(
    'leaves an instance that is %s in one arm out of every arm',
    (state) => {
      const out = table({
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
        {
          arm: 'full',
          resolved: 0,
          of: 1,
          resolvedLeftOut: 1,
          all: { outcomes: { resolved: 1, unresolved: 1 } },
        },
        { arm: 'single-shot', resolved: 1, of: 1, resolvedLeftOut: 0, all: { outcomes: { [state]: 1 } } },
      ]);
    },
  );

  it('leaves out an instance whose reference fix did not pass, whatever its verdicts say', () => {
    const out = table({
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
    const out = table({
      runs: run('full', A) + run('full', B, 'refused'),
      verdicts: [verdict('full', A, 'resolved')],
      usable: A,
    });
    expect(out.arms[0]).toMatchObject({ all: { outcomes: { refused: 1, unusable_task: 0 } } });
  });

  it.each(['unresolved', 'patch_did_not_apply', 'timeout', 'error'])(
    'counts %s against the arm and does not leave the instance out',
    (value) => {
      const out = table({
        runs: two([A]),
        verdicts: [verdict('full', A, value) + verdict('single-shot', A, 'resolved')],
        usable: A,
      });
      expect(out.compared).toEqual([A]);
      expect(out.arms).toMatchObject([
        { resolved: 0, of: 1, compared: { outcomes: { [value]: 1 } } },
        { resolved: 1, of: 1 },
      ]);
    },
  );

  it('counts an empty patch against the arm, without a verdict', () => {
    const out = table({
      runs: run('full', A, 'empty_patch') + run('single-shot', A),
      verdicts: [verdict('single-shot', A, 'resolved')],
      usable: A,
    });
    expect(out.arms).toMatchObject([
      { resolved: 0, of: 1, compared: { outcomes: { empty_patch: 1 } } },
      { resolved: 1, of: 1 },
    ]);
    expect(out.pairs).toMatchObject([{ both: 0, onlyFirst: 0, onlySecond: 1, neither: 0 }]);
  });

  it('counts the verdicts that were read from a place a patch can write', () => {
    const out = table({
      runs: run('full', A) + run('full', B),
      verdicts: [
        verdict('full', A, 'timeout', { fromPatchWritableLog: true }) +
          verdict('full', B, 'error', { ungradable: true }),
      ],
      usable: `${A}\n${B}`,
    });
    expect(out.arms[0]).toMatchObject({ compared: { fromPatchWritableLog: 1, ungradable: 1, faults: 0 } });
    expect(out.results).toEqual([
      { arm: 'full', instanceId: A, outcome: 'timeout', compared: true, fromPatchWritableLog: true },
      { arm: 'full', instanceId: B, outcome: 'error', compared: true, ungradable: true },
    ]);
  });

  it('keeps what is compared apart from the whole batch', () => {
    const cut = (id: string, cutOffBy: string): string =>
      line({ instanceId: id, arm: 'full', state: 'empty_patch', cutOffBy });
    const out = table({
      runs:
        run('full', A) +
        cut(B, 'timeout') +
        cut(C, 'pipeline') +
        run('full', 'd__d-4') +
        run('single-shot', A) +
        run('single-shot', B) +
        run('single-shot', C, 'refused') +
        run('single-shot', 'd__d-4', 'unscored'),
      verdicts: [
        verdict('full', A, 'error', { fault: true }) +
          verdict('full', 'd__d-4', 'error', { fault: true, ungradable: true, fromPatchWritableLog: true }),
        verdict('single-shot', A, 'resolved') + verdict('single-shot', B, 'resolved'),
      ],
      usable: [A, B, C, 'd__d-4'].join('\n'),
    });
    expect(out.compared).toEqual([A, B]);
    expect(out.arms[0]).toMatchObject({
      resolved: 0,
      of: 2,
      compared: {
        cutOffByTimeout: 1,
        cutOffByPipeline: 0,
        faults: 1,
        ungradable: 0,
        fromPatchWritableLog: 0,
        outcomes: { error: 1, empty_patch: 1 },
      },
      all: {
        cutOffByTimeout: 1,
        cutOffByPipeline: 1,
        faults: 2,
        ungradable: 1,
        fromPatchWritableLog: 1,
        outcomes: { error: 2, empty_patch: 2 },
      },
    });
    expect(out.results.slice(0, 4)).toEqual([
      { arm: 'full', instanceId: A, outcome: 'error', compared: true, fault: true },
      { arm: 'full', instanceId: B, outcome: 'empty_patch', compared: true, cutOffBy: 'timeout' },
      { arm: 'full', instanceId: C, outcome: 'empty_patch', compared: false, cutOffBy: 'pipeline' },
      {
        arm: 'full',
        instanceId: 'd__d-4',
        outcome: 'error',
        compared: false,
        fault: true,
        fromPatchWritableLog: true,
        ungradable: true,
      },
    ]);
  });

  it('does not carry the fault of a patch that was never given to the tool', () => {
    const out = table({
      runs: run('full', A),
      verdicts: [verdict('full', A, 'error', { fault: true })],
      usable: '',
    });
    expect(out.results).toEqual([{ arm: 'full', instanceId: A, outcome: 'unusable_task', compared: false }]);
    expect(out.arms[0]).toMatchObject({ all: { faults: 0 } });
  });

  it('takes an empty patch on an unusable instance as unusable, and not as a failure', () => {
    const out = table({
      runs: run('full', A, 'empty_patch') + run('full', B, 'empty_patch'),
      verdicts: [],
      usable: B,
    });
    expect(out.results.map(({ outcome }) => outcome)).toEqual(['unusable_task', 'empty_patch']);
  });

  it('compares nothing when no reference fix passed', () => {
    const out = table({ runs: two([A]), verdicts: [], usable: '\n' });
    expect(out.compared).toEqual([]);
    expect(out.arms).toMatchObject([
      { resolved: 0, of: 0 },
      { resolved: 0, of: 0 },
    ]);
  });

  it('compares every two arms', () => {
    const arms = ['full', 'minus-qa', 'worker-verifier'];
    const out = table({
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
    [
      'verdicts of two scoring runs for one arm',
      {
        runs: two([A, B]),
        verdicts: [...good.verdicts, verdict('full', B, 'resolved', { runId: 'full-2' })],
      },
      /more than one scoring run/,
    ],
    [
      'a verdict with no run id',
      { verdicts: [verdict('full', A, 'resolved', { runId: undefined })] },
      /not a verdict/,
    ],
    [
      'a run id that is not one',
      { verdicts: [verdict('full', A, 'resolved', { runId: 'a\u001b[31m' })] },
      /not a verdict/,
    ],
    [
      'a verdict read for another runs file',
      { verdicts: [verdict('full', A, 'resolved', { runsSha256: 'f'.repeat(64) })] },
      /another runs file/,
    ],
    [
      'a verdict that names no runs file',
      { verdicts: [verdict('full', A, 'resolved', { runsSha256: undefined })] },
      /another runs file/,
    ],
    [
      'a cut-off that is not on the list',
      { runs: line({ instanceId: A, arm: 'full', state: 'empty_patch', cutOffBy: 'x' }) },
      /runs file, line 1/,
    ],
    [
      'a cut-off on a run with a patch',
      { runs: line({ instanceId: A, arm: 'full', state: 'to_score', cutOffBy: 'timeout' }) },
      /runs file, line 1/,
    ],
    [
      'a verdict on an instance that is not usable',
      {
        runs: two([A, B]),
        verdicts: [...good.verdicts, verdict('full', B, 'unresolved'), verdict('single-shot', B, 'error')],
      },
      /not in the usable file/,
    ],
  ] as const)('refuses %s', (_name, over, reason) => {
    expect(() => table({ ...good, ...over })).toThrow(reason);
  });

  it('reads files with carriage returns and blank lines', () => {
    const crlf = (text: string): string => `\n${text.replaceAll('\n', '\r\n')}\r\n`;
    const out = table({
      runs: crlf(good.runs),
      verdicts: good.verdicts.map(crlf),
      usable: crlf(A),
    });
    expect(out.compared).toEqual([A]);
  });
});

const CLI_RUNS = two([A, B]);
const bound = (arm: string, id: string, value: string, over: Record<string, unknown> = {}): string =>
  verdict(arm, id, value, { runsSha256: sha(CLI_RUNS), ...over });
const FILES: Record<string, string> = {
  '/lap/runs.jsonl': CLI_RUNS,
  '/lap/v-full.jsonl': bound('full', A, 'resolved') + bound('full', B, 'resolved'),
  '/lap/v-one.jsonl':
    bound('single-shot', A, 'error', { ungradable: true }) + bound('single-shot', B, 'resolved'),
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
    const written = JSON.parse(w.files.get('/lap/table/table.json') ?? '{}') as Record<string, unknown>;
    expect(written).toMatchObject({
      inputs: {
        runsSha256: sha(FILES['/lap/runs.jsonl'] ?? ''),
        verdictsSha256: [sha(FILES['/lap/v-full.jsonl'] ?? ''), sha(FILES['/lap/v-one.jsonl'] ?? '')],
        usableSha256: sha(FILES['/lap/usable.txt'] ?? ''),
      },
      instances: 2,
      compared: [A, B],
      left: [],
    });
    expect(written).not.toHaveProperty('results');
    expect(w.printed.join('')).toBe(
      [
        'compared: 2 of 2 instances',
        'full: resolved 2 of 2 compared; stubbed: none; scoring run: full-1',
        '  counted against it: unresolved 0, did not apply 0, test timeout 0, error 0 (scoring fault 0, ungradable 0), empty patch 0 (pipeline threw 0, time limit 0, cause not known 0)',
        '  timeouts read from a log a patch can write: 0',
        '  of all 2: unusable 0, refused 0, not started 0, unscored 0, not run 0; resolved but left out 0',
        'single-shot: resolved 1 of 2 compared; stubbed: research, plan, vote, decompose, qaReview; scoring run: single-shot-1',
        '  counted against it: unresolved 0, did not apply 0, test timeout 0, error 1 (scoring fault 0, ungradable 1), empty patch 0 (pipeline threw 0, time limit 0, cause not known 0)',
        '  timeouts read from a log a patch can write: 0',
        '  of all 2: unusable 0, refused 0, not started 0, unscored 0, not run 0; resolved but left out 0',
        'full and single-shot: both 1, only full 1, only single-shot 0, neither 0',
        '',
      ].join('\n'),
    );
  });

  it('returns 3 and says so when an instance was left out, with the wins that went with it', async () => {
    const runs = two([A]) + run('full', B) + run('single-shot', B, 'refused');
    const own = { runsSha256: sha(runs) };
    const w = world({
      files: {
        '/lap/runs.jsonl': runs,
        '/lap/v-full.jsonl':
          verdict('full', A, 'timeout', { ...own, fromPatchWritableLog: true }) +
          verdict('full', B, 'resolved', own),
        '/lap/v-one.jsonl': verdict('single-shot', A, 'resolved', own),
      },
    });
    expect(await runScoreTableCli(ARGS, w.deps)).toBe(3);
    const text = w.printed.join('');
    expect(text).toMatch(/^compared: 1 of 2 instances\nleft out b__b-2: single-shot refused\n/);
    expect(text).not.toMatch(/no instance can be compared|scoring fault\(s\)/);
    expect(text).toMatch(
      /full: resolved 0 of 1 compared;.*\n.*test timeout 1,.*\n.*can write: 1\n.*refused 0,.*left out 1\n/,
    );
    expect(text).toMatch(
      /single-shot: resolved 1 of 1 compared;.*\n.*\n.*can write: 0\n.*refused 1,.*left out 0\n/,
    );
  });

  it('returns 3 when a scoring fault counts in a total', async () => {
    const w = world({
      files: {
        '/lap/v-full.jsonl': bound('full', A, 'error', { fault: true }) + bound('full', B, 'resolved'),
      },
    });
    expect(await runScoreTableCli(ARGS, w.deps)).toBe(3);
    expect(w.printed.join('')).toMatch(/1 scoring fault\(s\) count in the totals/);
  });

  it('says how many runs ended without a patch and with no cause known', async () => {
    const empty = (id: string, over = {}): string =>
      line({ instanceId: id, arm: 'full', state: 'empty_patch', ...over });
    const runs = empty(A) + empty(B, { cutOffBy: 'timeout' }) + empty(C);
    const w = world({ files: { '/lap/runs.jsonl': runs, '/lap/usable.txt': [A, B, C].join('\n') } });
    const args = ['--runs', '/lap/runs.jsonl', '--usable', '/lap/usable.txt', '--out', '/lap/table'];
    expect(await runScoreTableCli(args, w.deps)).toBe(0);
    expect(w.printed.join('')).toMatch(/empty patch 3 \(pipeline threw 0, time limit 1, cause not known 2\)/);
    expect(w.printed.join('')).toMatch(/stubbed: none; scoring run: none/);
  });

  it('needs no verdicts when no run had a patch to score', async () => {
    const w = world({ files: { '/lap/runs.jsonl': run('full', A, 'not_started'), '/lap/usable.txt': '' } });
    const args = ['--runs', '/lap/runs.jsonl', '--usable', '/lap/usable.txt', '--out', '/lap/table'];
    expect(await runScoreTableCli(args, w.deps)).toBe(3);
    expect(w.printed.join('')).toMatch(/no instance can be compared/);
  });

  it('refuses arguments it cannot use, and writes nothing', async () => {
    const w = world();
    await expect(runScoreTableCli(ARGS.slice(2), w.deps)).rejects.toThrow(/--runs is required/);
    await expect(runScoreTableCli(ARGS.slice(0, 2), w.deps)).rejects.toThrow(/--usable is required/);
    for (const flag of ['--runs', '--usable', '--out']) {
      await expect(runScoreTableCli([...ARGS, flag, 'x'], w.deps), flag).rejects.toThrow(/given twice/);
    }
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

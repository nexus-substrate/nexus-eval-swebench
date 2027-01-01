import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { SCORE_READ_HELP, runScoreReadCli } from './ablation-score-read.js';
import { ONE_TASK_ARM_IDS } from './arms.js';
import type { ScoreReadDeps } from './ablation-score-read.js';

const TS = '2027-01-01 12:00:00,123';
const APPLIED = `${TS} - INFO - >>>>> Applied Patch:\nok\n`;
const FAILED = `${TS} - INFO - >>>>> Patch Apply Failed:\nno\n`;
const MODEL = 'nexus-agents+full';
const RUN = '/s/run';
const TASKS = `${RUN}/logs/run_evaluation/r1/${MODEL}`;

const runsLine = (instanceId: string, arm: string, state: string): string =>
  `${JSON.stringify({ instanceId, arm, state })}\n`;
const RUNS =
  runsLine('a__a-1', 'full', 'to_score') +
  runsLine('b__b-2', 'full', 'to_score') +
  runsLine('c__c-3', 'full', 'empty_patch') +
  runsLine('a__a-1', 'minus-qa', 'to_score');

const RUNS_SHA = createHash('sha256').update(RUNS).digest('hex');
const report = (id: string, resolved: boolean): string =>
  JSON.stringify({ [id]: { patch_successfully_applied: true, resolved } });
const summary = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    completed_ids: ['a__a-1'],
    incomplete_ids: [],
    empty_patch_ids: [],
    submitted_ids: ['a__a-1', 'b__b-2'],
    resolved_ids: ['a__a-1'],
    unresolved_ids: [],
    error_ids: ['b__b-2'],
    schema_version: 2,
    ...over,
  });

function goodFiles(): Record<string, string | Uint8Array> {
  return {
    '/lap/runs.jsonl': RUNS,
    [`${RUN}/${MODEL}.r1.json`]: summary(),
    [`${TASKS}/a__a-1/report.json`]: report('a__a-1', true),
    [`${TASKS}/a__a-1/run_instance.log`]: APPLIED,
    [`${TASKS}/b__b-2/run_instance.log`]: FAILED,
  };
}

interface World {
  deps: ScoreReadDeps;
  written: Map<string, string>;
  dirs: string[];
  printed: string[];
  reads: [string, number][];
}

function world(
  files: Record<string, string | Uint8Array> = goodFiles(),
  over: {
    real?: Record<string, string | undefined>;
    existing?: string[];
    failWrite?: string;
    readError?: string;
  } = {},
): World {
  const written = new Map<string, string>();
  const dirs = [...(over.existing ?? [])];
  const printed: string[] = [];
  const reads: [string, number][] = [];
  const known = new Set<string>(['/', '/lap', '/s']);
  for (const path of Object.keys(files)) {
    for (let dir = path.slice(0, path.lastIndexOf('/')); dir !== ''; dir = dir.slice(0, dir.lastIndexOf('/')))
      known.add(dir);
  }
  known.add(RUN);
  const deps: ScoreReadDeps = {
    readPlainIfThere: (path, maxBytes) => {
      reads.push([path, maxBytes]);
      if (over.readError !== undefined && path.endsWith(over.readError)) {
        return Promise.reject(new Error(`${over.readError} is not a plain file`));
      }
      const found = files[path];
      if (found === undefined) return Promise.resolve(undefined);
      return Promise.resolve(typeof found === 'string' ? Buffer.from(found) : found);
    },
    realPathIfThere: (path) => {
      if (over.real !== undefined && path in over.real) return over.real[path];
      return known.has(path) ? path : undefined;
    },
    makeNewDir: (path) => {
      if (dirs.includes(path)) return Promise.reject(new Error('exists'));
      dirs.push(path);
      return Promise.resolve();
    },
    writeNew: (path, text) => {
      if (over.failWrite !== undefined && path.endsWith(over.failWrite))
        return Promise.reject(new Error('EFBIG SECRET-PATH'));
      written.set(path, text);
      return Promise.resolve();
    },
    write: (text) => {
      printed.push(text);
    },
  };
  return { deps, written, dirs, printed, reads };
}

const ARGS = [
  '--run-dir',
  RUN,
  '--run-id',
  'r1',
  '--arm',
  'full',
  '--runs',
  '/lap/runs.jsonl',
  '--timeout',
  '1800',
  '--out',
  '/lap/verdicts',
];
const swap = (flag: string, value: string): string[] => {
  const args = [...ARGS];
  args[args.indexOf(flag) + 1] = value;
  return args;
};
const lines = (text: string | undefined): unknown[] =>
  (text ?? '')
    .split('\n')
    .filter((row) => row !== '')
    .map((row) => JSON.parse(row) as unknown);

describe('runScoreReadCli', () => {
  it('prints help and touches nothing', async () => {
    const w = world();
    expect(await runScoreReadCli(['--help'], w.deps)).toBe(0);
    expect(w.printed.join('')).toBe(SCORE_READ_HELP);
    expect(w.reads).toEqual([]);
  });

  it('writes a verdict for each patch of the arm that was marked for scoring, and no other', async () => {
    const w = world();
    expect(await runScoreReadCli(ARGS, w.deps)).toBe(0);
    expect(w.dirs).toEqual(['/lap/verdicts']);
    expect(lines(w.written.get('/lap/verdicts/verdicts.jsonl'))).toEqual([
      { arm: 'full', instanceId: 'a__a-1', verdict: 'resolved', runId: 'r1', runsSha256: RUNS_SHA },
      {
        arm: 'full',
        instanceId: 'b__b-2',
        verdict: 'patch_did_not_apply',
        runId: 'r1',
        runsSha256: RUNS_SHA,
      },
    ]);
    expect(JSON.parse(w.written.get('/lap/verdicts/read-summary.json') ?? '{}')).toEqual({
      arm: 'full',
      runId: 'r1',
      runsSha256: RUNS_SHA,
      timeoutSeconds: 1800,
      submitted: 2,
      verdicts: { resolved: 1, patch_did_not_apply: 1 },
      faults: [],
      otherIdsInSummary: 0,
    });
    expect(w.printed.join('')).toMatch(/resolved 1, unresolved 0, patch_did_not_apply 1, timeout 0, error 0/);
  });

  it('reads only the files of the submitted tasks, each with a size limit', async () => {
    const w = world();
    await runScoreReadCli(ARGS, w.deps);
    expect(w.reads.map(([path]) => path)).toEqual([
      '/lap/runs.jsonl',
      `${RUN}/${MODEL}.r1.json`,
      `${TASKS}/a__a-1/report.json`,
      `${TASKS}/b__b-2/report.json`,
      `${TASKS}/b__b-2/run_instance.log`,
    ]);
    expect(w.reads.every(([, max]) => Number.isSafeInteger(max) && max > 0 && max <= 64 * 1024 * 1024)).toBe(
      true,
    );
  });

  it('returns 3 and still writes when a task does not add up', async () => {
    const files = goodFiles();
    delete files[`${TASKS}/b__b-2/run_instance.log`];
    const w = world(files, {});
    expect(await runScoreReadCli(ARGS, w.deps)).toBe(3);
    expect(lines(w.written.get('/lap/verdicts/verdicts.jsonl'))).toHaveLength(2);
    expect(w.printed.join('')).toMatch(/1 task\(s\) did not add up/);
  });

  it('refuses, writing nothing, when the summary is missing or cannot be used', async () => {
    const missing = goodFiles();
    delete missing[`${RUN}/${MODEL}.r1.json`];
    const a = world(missing);
    await expect(runScoreReadCli(ARGS, a.deps)).rejects.toThrow(/summary of the run is not there/);
    const bad = world({ ...goodFiles(), [`${RUN}/${MODEL}.r1.json`]: '{oops' });
    await expect(runScoreReadCli(ARGS, bad.deps)).rejects.toThrow(/summary/);
    const binary = world({ ...goodFiles(), [`${RUN}/${MODEL}.r1.json`]: new Uint8Array([0xff]) });
    await expect(runScoreReadCli(ARGS, binary.deps)).rejects.toThrow(/not UTF-8/);
    expect(a.dirs.concat(bad.dirs, binary.dirs)).toEqual([]);
  });

  it('takes a report that is not text as out of form, and a log that is not text as it can', async () => {
    const w = world({
      ...goodFiles(),
      [`${TASKS}/a__a-1/report.json`]: new Uint8Array([0xff, 0xfe]),
      [`${TASKS}/b__b-2/run_instance.log`]: Buffer.concat([Buffer.from(FAILED), Buffer.from([0xff, 0x0a])]),
    });
    expect(await runScoreReadCli(ARGS, w.deps)).toBe(3);
    expect(lines(w.written.get('/lap/verdicts/verdicts.jsonl'))).toEqual([
      { arm: 'full', instanceId: 'a__a-1', verdict: 'error', fault: true, runId: 'r1', runsSha256: RUNS_SHA },
      {
        arm: 'full',
        instanceId: 'b__b-2',
        verdict: 'patch_did_not_apply',
        runId: 'r1',
        runsSha256: RUNS_SHA,
      },
    ]);
  });

  it('gives a task whose files cannot be read an error and a fault, and still reads the others', async () => {
    const reason = 'a file of the task could not be read as a plain file inside the run';
    const outside = world(goodFiles(), { real: { [`${TASKS}/a__a-1`]: '/etc' } });
    expect(await runScoreReadCli(ARGS, outside.deps)).toBe(3);
    expect(outside.reads.map(([path]) => path)).not.toContain(`${TASKS}/a__a-1/report.json`);
    expect(lines(outside.written.get('/lap/verdicts/verdicts.jsonl'))).toEqual([
      { arm: 'full', instanceId: 'a__a-1', verdict: 'error', fault: true, runId: 'r1', runsSha256: RUNS_SHA },
      {
        arm: 'full',
        instanceId: 'b__b-2',
        verdict: 'patch_did_not_apply',
        runId: 'r1',
        runsSha256: RUNS_SHA,
      },
    ]);
    expect(JSON.parse(outside.written.get('/lap/verdicts/read-summary.json') ?? '{}')).toMatchObject({
      faults: [{ instanceId: 'a__a-1', reason }],
    });

    const sibling = world(goodFiles(), { real: { [`${TASKS}/a__a-1`]: '/s/run-other/x' } });
    expect(await runScoreReadCli(ARGS, sibling.deps)).toBe(3);
    expect(sibling.reads.map(([path]) => path)).not.toContain(`${TASKS}/a__a-1/report.json`);

    const notPlain = world(goodFiles(), { readError: 'a__a-1/report.json' });
    expect(await runScoreReadCli(ARGS, notPlain.deps)).toBe(3);
    expect(lines(notPlain.written.get('/lap/verdicts/verdicts.jsonl'))).toHaveLength(2);
    expect(notPlain.written.get('/lap/verdicts/read-summary.json')).not.toContain('not a plain file');
  });

  it('refuses, writing nothing, when the summary is not a plain file', async () => {
    const notPlain = world(goodFiles(), { readError: '.r1.json' });
    await expect(runScoreReadCli(ARGS, notPlain.deps)).rejects.toThrow(/not a plain file/);
    expect(notPlain.dirs).toEqual([]);
  });

  it('builds its paths from the arm it was given', async () => {
    const model = 'nexus-agents+minus-qa';
    const dir = `${RUN}/logs/run_evaluation/r1/${model}/a__a-1`;
    const w = world({
      '/lap/runs.jsonl': RUNS,
      [`${RUN}/${model}.r1.json`]: summary({ error_ids: [], submitted_ids: ['a__a-1'] }),
      [`${dir}/report.json`]: report('a__a-1', true),
    });
    expect(await runScoreReadCli(swap('--arm', 'minus-qa'), w.deps)).toBe(0);
    expect(lines(w.written.get('/lap/verdicts/verdicts.jsonl'))).toEqual([
      { arm: 'minus-qa', instanceId: 'a__a-1', verdict: 'resolved', runId: 'r1', runsSha256: RUNS_SHA },
    ]);
  });

  it.each(ONE_TASK_ARM_IDS)('reads the verdicts of the one-task arm %s', async (arm) => {
    const model = `nexus-agents+${arm}`;
    const dir = `${RUN}/logs/run_evaluation/r1/${model}/a__a-1`;
    const runs = RUNS + runsLine('a__a-1', arm, 'to_score') + runsLine('b__b-2', arm, 'refused');
    const w = world({
      '/lap/runs.jsonl': runs,
      [`${RUN}/${model}.r1.json`]: summary({ error_ids: [], submitted_ids: ['a__a-1'] }),
      [`${dir}/report.json`]: report('a__a-1', true),
    });
    expect(await runScoreReadCli(swap('--arm', arm), w.deps)).toBe(0);
    // The refused run was never submitted, so it has no verdict here.
    expect(lines(w.written.get('/lap/verdicts/verdicts.jsonl'))).toEqual([
      {
        arm,
        instanceId: 'a__a-1',
        verdict: 'resolved',
        runId: 'r1',
        runsSha256: createHash('sha256').update(runs).digest('hex'),
      },
    ]);
  });

  it('holds a timeout to the limit it was told the run had', async () => {
    const timedOut = `${APPLIED}${TS} - ERROR - Error in evaluating model for b__b-2: b__b-2: Test timed out after 1800 seconds.\n`;
    const files = { ...goodFiles(), [`${TASKS}/b__b-2/run_instance.log`]: timedOut };
    const same = world(files);
    await runScoreReadCli(ARGS, same.deps);
    expect(lines(same.written.get('/lap/verdicts/verdicts.jsonl'))[1]).toEqual({
      arm: 'full',
      instanceId: 'b__b-2',
      verdict: 'timeout',
      fromPatchWritableLog: true,
      runId: 'r1',
      runsSha256: RUNS_SHA,
    });
    const other = world(files);
    await runScoreReadCli(swap('--timeout', '60'), other.deps);
    expect(lines(other.written.get('/lap/verdicts/verdicts.jsonl'))[1]).toMatchObject({ verdict: 'error' });
  });

  it('says how many ids the summary lists that were not submitted, and still exits 0', async () => {
    const w = world({
      ...goodFiles(),
      [`${RUN}/${MODEL}.r1.json`]: summary({ submitted_ids: ['a__a-1', 'b__b-2', 'z__z-9'] }),
    });
    expect(await runScoreReadCli(ARGS, w.deps)).toBe(0);
    expect(w.printed.join('')).toMatch(/lists 1 id\(s\) that were not submitted/);
  });

  it('reads a runs file with carriage returns and blank lines', async () => {
    const w = world({ ...goodFiles(), '/lap/runs.jsonl': RUNS.replaceAll('\n', '\r\n') + '\r\n\n' });
    expect(await runScoreReadCli(ARGS, w.deps)).toBe(0);
  });

  it('takes --help only by itself', async () => {
    const w = world();
    await expect(runScoreReadCli(['--out', '--help'], w.deps)).rejects.toThrow(/needs a value/);
    await expect(runScoreReadCli([...ARGS, '--help'], w.deps)).rejects.toThrow(/unknown argument/);
  });

  it('refuses an output directory inside or around the run directory, or one that exists', async () => {
    const inside = world();
    await expect(runScoreReadCli(swap('--out', `${RUN}/v`), inside.deps)).rejects.toThrow(/apart/);
    const around = world();
    await expect(runScoreReadCli(swap('--out', '/s'), around.deps)).rejects.toThrow(/apart/);
    const exists = world(goodFiles(), { existing: ['/lap/verdicts'] });
    await expect(runScoreReadCli(ARGS, exists.deps)).rejects.toThrow(/exists/);
    const noParent = world();
    await expect(runScoreReadCli(swap('--out', '/nope/v'), noParent.deps)).rejects.toThrow(/does not exist/);
    expect(inside.written.size + around.written.size + exists.written.size + noParent.written.size).toBe(0);
  });

  it('refuses arguments it cannot use', async () => {
    const w = world();
    await expect(runScoreReadCli(swap('--run-id', '../r'), w.deps)).rejects.toThrow(/--run-id/);
    await expect(runScoreReadCli(swap('--run-id', '.r'), w.deps)).rejects.toThrow(/--run-id/);
    await expect(runScoreReadCli(swap('--arm', 'minus-all'), w.deps)).rejects.toThrow(/not known/);
    // A one-task arm is a known arm: it gets as far as the runs file, which here names no run of it.
    await expect(runScoreReadCli(swap('--arm', 'single-shot'), w.deps)).rejects.toThrow(
      /marks no run of this arm/,
    );
    for (const bad of ['0', '-1', '1.5', '1e3', '18000000000']) {
      await expect(runScoreReadCli(swap('--timeout', bad), w.deps), bad).rejects.toThrow(
        /--timeout|needs a value/,
      );
    }
    await expect(runScoreReadCli(ARGS.slice(2), w.deps)).rejects.toThrow(/--run-dir is required/);
    await expect(runScoreReadCli([...ARGS, '--arm', 'full'], w.deps)).rejects.toThrow(/given twice/);
    await expect(runScoreReadCli([...ARGS, '--what', 'x'], w.deps)).rejects.toThrow(/unknown/);
    await expect(runScoreReadCli([...ARGS.slice(0, -1)], w.deps)).rejects.toThrow(/needs a value/);
    expect(w.dirs).toEqual([]);
  });

  it('refuses a runs file it cannot use, and one that marks nothing of the arm for scoring', async () => {
    const cases: [string, string | undefined, RegExp][] = [
      ['missing', undefined, /runs file is not there/],
      ['not JSON', '{oops\n', /runs line 1: not JSON/],
      ['not a run', '{"instanceId":1}\n', /runs line 1: not a run/],
      ['a bad id', runsLine('../x', 'full', 'to_score'), /instance id/],
      ['nothing to score', runsLine('a__a-1', 'full', 'empty_patch'), /marks no run of this arm/],
      ['a run twice', runsLine('a__a-1', 'full', 'to_score').repeat(2), /twice/],
    ];
    for (const [name, text, message] of cases) {
      const files = goodFiles();
      if (text === undefined) delete files['/lap/runs.jsonl'];
      else files['/lap/runs.jsonl'] = text;
      const w = world(files);
      await expect(runScoreReadCli(ARGS, w.deps), name).rejects.toThrow(message);
      expect(w.dirs, name).toEqual([]);
    }
  });

  it('says the output is incomplete when a write fails', async () => {
    const w = world(goodFiles(), { failWrite: 'read-summary.json' });
    let message = '';
    try {
      await runScoreReadCli(ARGS, w.deps);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/incomplete/);
    expect(message).not.toContain('SECRET-PATH');
  });

  it('puts nothing from the run directory into what it prints or writes', async () => {
    const w = world({
      ...goodFiles(),
      [`${TASKS}/a__a-1/report.json`]: JSON.stringify({
        'a__a-1': { patch_successfully_applied: true, resolved: true, x: 'SECRET-MARK' },
      }),
      [`${TASKS}/a__a-1/run_instance.log`]: `${APPLIED}SECRET-MARK\n`,
      [`${TASKS}/b__b-2/run_instance.log`]: `${FAILED}SECRET-MARK\n`,
      [`${RUN}/${MODEL}.r1.json`]: summary({ note: 'SECRET-MARK', resolved_ids: ['a__a-1', 'SECRET-MARK'] }),
    });
    await runScoreReadCli(ARGS, w.deps);
    expect(w.printed.join('')).not.toContain('SECRET-MARK');
    expect([...w.written.values()].join('')).not.toContain('SECRET-MARK');
  });
});

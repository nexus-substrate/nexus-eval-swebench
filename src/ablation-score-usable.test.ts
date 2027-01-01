import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { SCORE_USABLE_HELP, runScoreUsableCli } from './ablation-score-usable.js';
import type { ScoreUsableDeps } from './ablation-score-usable.js';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const A = 'a__a-1';
const B = 'b__b-2';
const C = 'c__c-3';
const TS = '2027-01-01 12:00:00,123';
const TASKS = '/s/run/logs/run_evaluation/gold-1/gold';
const report = (id: string, resolved: boolean, graded = true): string =>
  JSON.stringify({ [id]: { patch_successfully_applied: graded, resolved } });
const summary = (over: Record<string, string[]> = {}): string =>
  JSON.stringify({
    completed_ids: [A, B],
    incomplete_ids: [],
    empty_patch_ids: [],
    submitted_ids: [A, B],
    resolved_ids: [A, B],
    unresolved_ids: [],
    error_ids: [],
    schema_version: 2,
    ...over,
  });
const rowsRecord = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    sourceRowsSha256: 'c'.repeat(64),
    rowsSha256: 'd'.repeat(64),
    picked: [A, B],
    accepted: [A, B],
    refused: [],
    images: [],
    ...over,
  });
const good = (): Record<string, string> => ({
  '/lap/rows-record.json': rowsRecord(),
  '/s/run/gold.gold-1.json': summary(),
  [`${TASKS}/${A}/report.json`]: report(A, true),
  [`${TASKS}/${B}/report.json`]: report(B, true),
});
const ARGS = [
  ...['--run-dir', '/s/run', '--run-id', 'gold-1', '--rows-record', '/lap/rows-record.json'],
  ...['--timeout', '1800', '--out', '/lap/usable'],
];
const swap = (flag: string, value: string): string[] =>
  ARGS.map((arg, index) => (ARGS[index - 1] === flag ? value : arg));

function world(
  files: Record<string, string> = good(),
  over: { existing?: string[]; failWrite?: string } = {},
) {
  const written = new Map<string, string>();
  const dirs = [...(over.existing ?? [])];
  const printed: string[] = [];
  const deps: ScoreUsableDeps = {
    readPlainIfThere: (path) =>
      Promise.resolve(files[path] === undefined ? undefined : Buffer.from(files[path] ?? '')),
    realPathIfThere: (path) =>
      path === '/lap' || Object.keys(files).some((file) => file.startsWith(`${path}/`)) ? path : undefined,
    makeNewDir: (path) => {
      if (dirs.includes(path)) return Promise.reject(new Error('exists'));
      dirs.push(path);
      return Promise.resolve();
    },
    writeNew: (path, text) => {
      if (path === over.failWrite) return Promise.reject(new Error('disk full'));
      written.set(path, text);
      return Promise.resolve();
    },
    write: (text) => {
      printed.push(text);
    },
  };
  return { deps, written, dirs, printed };
}
const recordOf = (w: ReturnType<typeof world>): unknown =>
  JSON.parse(w.written.get('/lap/usable/usable-record.json') ?? '{}');

describe('runScoreUsableCli', () => {
  it('prints help and touches nothing', async () => {
    const w = world();
    expect(await runScoreUsableCli(['--help'], w.deps)).toBe(0);
    expect(w.printed.join('')).toBe(SCORE_USABLE_HELP);
    expect(w.dirs).toEqual([]);
  });

  it('writes the ids whose reference fix passed, and a record', async () => {
    const w = world();
    expect(await runScoreUsableCli(ARGS, w.deps)).toBe(0);
    expect(w.written.get('/lap/usable/usable.txt')).toBe(`${A}\n${B}\n`);
    expect(recordOf(w)).toEqual({
      runId: 'gold-1',
      timeoutSeconds: 1800,
      rowsRecordSha256: sha(rowsRecord()),
      rowsSha256: 'd'.repeat(64),
      usable: [A, B],
      unusable: [],
      faults: [],
      otherIdsInSummary: 0,
    });
    expect(w.printed.join('')).toBe('usable: 2 of 2 picked instances\n');
  });

  it('takes nothing but a resolved reference fix as usable, and says why', async () => {
    const files = good();
    files['/s/run/gold.gold-1.json'] = summary({ resolved_ids: [A], unresolved_ids: [B] });
    files[`${TASKS}/${B}/report.json`] = report(B, false);
    const w = world(files);
    expect(await runScoreUsableCli(ARGS, w.deps)).toBe(3);
    expect(w.written.get('/lap/usable/usable.txt')).toBe(`${A}\n`);
    expect(recordOf(w)).toMatchObject({ unusable: [{ instanceId: B, because: 'unresolved' }], faults: [] });
    expect(w.printed.join('')).toBe(`usable: 1 of 2 picked instances\nunusable ${B}: unresolved\n`);
  });

  it('tells a timeout and an error apart', async () => {
    const files = good();
    files['/s/run/gold.gold-1.json'] = summary({ completed_ids: [], resolved_ids: [], error_ids: [A, B] });
    delete files[`${TASKS}/${A}/report.json`];
    delete files[`${TASKS}/${B}/report.json`];
    files[`${TASKS}/${A}/run_instance.log`] =
      `${TS} - INFO - >>>>> Applied Patch:\n${TS} - ERROR - Error in evaluating model for ${A}: ${A}: Test timed out after 1800 seconds.\n`;
    files[`${TASKS}/${B}/run_instance.log`] = 'nothing of the tool';
    const w = world(files);
    expect(await runScoreUsableCli(ARGS, w.deps)).toBe(3);
    expect(w.written.get('/lap/usable/usable.txt')).toBe('');
    expect(w.printed.join('')).toBe(
      `usable: 0 of 2 picked instances\nunusable ${A}: timeout\nunusable ${B}: error\n`,
    );
  });

  it('does not take a task as usable when its files do not add up, and says that is no answer', async () => {
    const files = good();
    delete files[`${TASKS}/${B}/report.json`];
    const w = world(files);
    expect(await runScoreUsableCli(ARGS, w.deps)).toBe(3);
    expect(w.written.get('/lap/usable/usable.txt')).toBe(`${A}\n`);
    expect(recordOf(w)).toMatchObject({
      unusable: [{ instanceId: B, because: 'error' }],
      faults: [{ instanceId: B, reason: 'the tool left no files for the task' }],
    });
    expect(w.printed.join('')).toMatch(/1 task\(s\) did not add up.*say nothing about the reference fix/);
  });

  it('lists a picked task that has no row as unusable, with the reason its row was left out', async () => {
    const files = good();
    files['/lap/rows-record.json'] = rowsRecord({
      picked: [C, A, B],
      refused: [{ id: C, reason: 'capability' }],
    });
    const w = world(files);
    expect(await runScoreUsableCli(ARGS, w.deps)).toBe(3);
    expect(recordOf(w)).toMatchObject({
      usable: [A, B],
      unusable: [{ instanceId: C, because: 'row_capability' }],
    });
    expect(w.printed.join('')).toMatch(/usable: 2 of 3 picked instances\nunusable c__c-3: row_capability\n/);
  });

  it('says when the run scored more than the rows, and still goes on', async () => {
    const files = good();
    files['/s/run/gold.gold-1.json'] = summary({ incomplete_ids: [C] });
    const w = world(files);
    expect(await runScoreUsableCli(ARGS, w.deps)).toBe(0);
    expect(w.printed.join('')).toMatch(/the summary lists 1 id\(s\) that are not in the rows/);
  });

  it.each([
    ['not JSON', '{oops'],
    ['a list', '[]'],
    ['no accepted ids', rowsRecord({ accepted: undefined })],
    [
      'no row that was taken',
      rowsRecord({
        accepted: [],
        refused: [
          { id: A, reason: 'no_image' },
          { id: B, reason: 'no_image' },
        ],
      }),
    ],
    ['an id that is not one', rowsRecord({ picked: ['../x', B], accepted: ['../x', B] })],
    ['a picked id twice', rowsRecord({ picked: [A, A, B] })],
    ['a picked id in neither list', rowsRecord({ picked: [A, B, C] })],
    ['an accepted id that was not picked', rowsRecord({ accepted: [A, B, C] })],
    ['an id both taken and left out', rowsRecord({ refused: [{ id: A, reason: 'no_image' }] })],
    [
      'a reason that is not on the list',
      rowsRecord({ picked: [A, B, C], refused: [{ id: C, reason: 'because' }] }),
    ],
    ['a fingerprint that is not one', rowsRecord({ rowsSha256: 'x' })],
  ])('refuses a rows record with %s, and writes nothing', async (_name, text) => {
    const w = world({ ...good(), '/lap/rows-record.json': text });
    await expect(runScoreUsableCli(ARGS, w.deps)).rejects.toThrow(/rows record/);
    expect(w.dirs).toEqual([]);
  });

  it('refuses a run or a rows record that is not there, and arguments it cannot use', async () => {
    const w = world();
    await expect(runScoreUsableCli(swap('--run-id', 'gold-2'), w.deps)).rejects.toThrow(
      /summary of the run is not there/,
    );
    await expect(runScoreUsableCli(swap('--rows-record', '/lap/x'), w.deps)).rejects.toThrow(
      /rows record is not there/,
    );
    await expect(runScoreUsableCli(swap('--run-id', '../r'), w.deps)).rejects.toThrow(/--run-id/);
    await expect(runScoreUsableCli(swap('--timeout', '0'), w.deps)).rejects.toThrow(/--timeout/);
    await expect(runScoreUsableCli(swap('--out', '/s/run/x'), w.deps)).rejects.toThrow(/apart/);
    await expect(runScoreUsableCli(ARGS.slice(2), w.deps)).rejects.toThrow(/--run-dir is required/);
    await expect(runScoreUsableCli([...ARGS, '--run-id', 'x'], w.deps)).rejects.toThrow(/given twice/);
    await expect(runScoreUsableCli([...ARGS, '--arm', 'full'], w.deps)).rejects.toThrow(/unknown argument/);
    await expect(runScoreUsableCli(['--out', '--run-id'], w.deps)).rejects.toThrow(/needs a value/);
    expect(w.dirs).toEqual([]);
    await expect(runScoreUsableCli(ARGS, world(good(), { existing: ['/lap/usable'] }).deps)).rejects.toThrow(
      /exists/,
    );
  });

  it('says the output is incomplete when a write fails', async () => {
    const w = world(good(), { failWrite: '/lap/usable/usable-record.json' });
    await expect(runScoreUsableCli(ARGS, w.deps)).rejects.toThrow(/incomplete/);
  });
});

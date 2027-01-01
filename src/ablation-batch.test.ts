import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PILOT_LIMIT, type RunOne, runBatch } from './ablation-batch.js';
import { buildErroredOutcome } from './ablation-record.js';
import type { ArmId } from './arms.js';
import type { SweBenchInstance } from './types.js';

function instance(id: string): SweBenchInstance {
  return {
    instanceId: id,
    repo: 'a/b',
    baseCommit: 'a'.repeat(40),
    problemStatement: 'p',
    patch: '',
    testPatch: '',
  };
}

/** A stand-in run: an outcome with a patch that names the run. */
const fakeRun = (): ReturnType<typeof vi.fn<RunOne>> =>
  vi.fn<RunOne>(({ instance: i, arm }) => {
    const base = buildErroredOutcome({
      instanceId: i.instanceId,
      arm: { id: arm, stubbed: [] },
      durationMs: 1,
    });
    return Promise.resolve({
      prediction: { ...base.prediction, model_patch: `patch ${arm} ${i.instanceId}\n` },
      record: { ...base.record, pipelineThrew: false, errorStage: 'none', patchStatus: 'changes' },
    });
  });

const lines = (file: string): unknown[] =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as unknown);

describe('runBatch', () => {
  let outDir: string;
  const A = instance('a__a-1');
  const B = instance('b__b-2');
  const ARMS: ArmId[] = ['full', 'minus-qa'];

  beforeEach(() => {
    outDir = join(mkdtempSync(join(tmpdir(), 'ablation-batch-')), 'out');
  });

  afterEach(() => {
    rmSync(join(outDir, '..'), { recursive: true, force: true });
  });

  it('runs every instance on every arm, arm by arm, and writes the files', async () => {
    const runOne = fakeRun();
    const summary = await runBatch({ instances: [A, B], arms: ARMS, runOne, outDir });
    expect(summary).toEqual({ ran: 4, skipped: 0, cancelled: false });
    expect(runOne.mock.calls.map(([call]) => `${call.arm}:${call.instance.instanceId}`)).toEqual([
      'full:a__a-1',
      'full:b__b-2',
      'minus-qa:a__a-1',
      'minus-qa:b__b-2',
    ]);
    expect(lines(join(outDir, 'predictions-full.jsonl'))).toEqual([
      { instance_id: 'a__a-1', model_name_or_path: 'nexus-agents+full', model_patch: 'patch full a__a-1\n' },
      { instance_id: 'b__b-2', model_name_or_path: 'nexus-agents+full', model_patch: 'patch full b__b-2\n' },
    ]);
    expect(lines(join(outDir, 'predictions-minus-qa.jsonl'))).toHaveLength(2);
    expect(lines(join(outDir, 'records.jsonl'))).toHaveLength(4);
    expect(JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'))).toEqual({
      instances: ['a__a-1', 'b__b-2'],
      arms: ARMS,
      approvedBy: null,
    });
  });

  it('skips the runs a directory already holds when it is started again', async () => {
    const first = fakeRun();
    first.mockImplementationOnce(first.getMockImplementation() as RunOne);
    first.mockImplementationOnce(() => Promise.reject(new Error('harness fault')));
    await expect(runBatch({ instances: [A, B], arms: ARMS, runOne: first, outDir })).rejects.toThrow(
      'harness fault',
    );
    expect(lines(join(outDir, 'records.jsonl'))).toHaveLength(1);

    const second = fakeRun();
    const summary = await runBatch({ instances: [A, B], arms: ARMS, runOne: second, outDir });
    expect(summary).toEqual({ ran: 3, skipped: 1, cancelled: false });
    expect(second.mock.calls.map(([call]) => `${call.arm}:${call.instance.instanceId}`)).not.toContain(
      'full:a__a-1',
    );
    expect(lines(join(outDir, 'records.jsonl'))).toHaveLength(4);
    expect(lines(join(outDir, 'predictions-full.jsonl'))).toHaveLength(2);
  });

  it('refuses to reuse a directory for a different batch', async () => {
    await runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir });
    await expect(runBatch({ instances: [B], arms: ['full'], runOne: fakeRun(), outDir })).rejects.toThrow(
      /different batch/,
    );
  });

  it('refuses a records file it cannot read as records', async () => {
    await runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir });
    writeFileSync(join(outDir, 'records.jsonl'), '{"hello":1}\n');
    await expect(runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir })).rejects.toThrow(
      /not a record/,
    );
  });

  it('refuses an outcome for another instance or arm and writes nothing for it', async () => {
    const runOne = vi.fn<RunOne>(({ arm }) =>
      Promise.resolve(
        buildErroredOutcome({ instanceId: 'other', arm: { id: arm, stubbed: [] }, durationMs: 1 }),
      ),
    );
    await expect(runBatch({ instances: [A], arms: ['full'], runOne, outDir })).rejects.toThrow(
      /another instance/,
    );
    expect(existsSync(join(outDir, 'records.jsonl'))).toBe(false);
    expect(existsSync(join(outDir, 'predictions-full.jsonl'))).toBe(false);
  });

  it('stops between runs when cancelled and says so', async () => {
    const controller = new AbortController();
    const runOne = fakeRun();
    runOne.mockImplementationOnce((input) => {
      controller.abort();
      return (fakeRun().getMockImplementation() as RunOne)(input);
    });
    const summary = await runBatch({
      instances: [A, B],
      arms: ['full'],
      runOne,
      outDir,
      signal: controller.signal,
    });
    expect(summary).toEqual({ ran: 1, skipped: 0, cancelled: true });
    expect(runOne.mock.calls[0]?.[0].signal).toBe(controller.signal);
  });

  describe('size limit', () => {
    const many = Array.from({ length: PILOT_LIMIT.instances + 1 }, (_, n) => instance(`x__x-${String(n)}`));

    it('runs a pilot-sized batch with no approval', async () => {
      const summary = await runBatch({
        instances: many.slice(0, PILOT_LIMIT.instances),
        arms: ARMS,
        runOne: fakeRun(),
        outDir,
      });
      expect(summary.ran).toBe(6);
    });

    it.each([
      ['more instances', { instances: many, arms: ARMS }],
      ['more arms', { instances: [A], arms: ['full', 'minus-qa', 'minus-vote'] as ArmId[] }],
    ])('refuses %s than the pilot without a named approval, before running anything', async (_name, over) => {
      const runOne = fakeRun();
      await expect(runBatch({ ...over, runOne, outDir })).rejects.toThrow(/needs approvedBy/);
      await expect(runBatch({ ...over, runOne, outDir, approvedBy: '  ' })).rejects.toThrow(
        /needs approvedBy/,
      );
      expect(runOne).not.toHaveBeenCalled();
      expect(existsSync(outDir)).toBe(false);
    });

    it('runs a larger batch with a named approval and records the name', async () => {
      await runBatch({ instances: many, arms: ['full'], runOne: fakeRun(), outDir, approvedBy: ' William ' });
      const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8')) as {
        approvedBy: string;
      };
      expect(manifest.approvedBy).toBe('William');
    });
  });

  it.each([
    ['no instances', { instances: [], arms: ARMS }, /needs instances and arms/],
    ['no arms', { instances: [A], arms: [] }, /needs instances and arms/],
    ['an arm twice', { instances: [A], arms: ['full', 'full'] as ArmId[] }, /named once/],
    ['an unknown arm', { instances: [A], arms: ['minus-security'] as unknown as ArmId[] }, /must be known/],
    ['an instance twice', { instances: [A, A], arms: ARMS }, /listed twice/],
  ])('refuses a batch with %s', async (_name, over, message) => {
    await expect(runBatch({ ...over, runOne: fakeRun(), outDir })).rejects.toThrow(message);
  });
});

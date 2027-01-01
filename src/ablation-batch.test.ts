import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PILOT_LIMIT, type RunOne, runBatch } from './ablation-batch.js';
import { buildErroredOutcome } from './ablation-record.js';
import { ONE_TASK_ARM_IDS } from './arms.js';
import type { AnyArmId as ArmId } from './arms.js';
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

  it.each(ONE_TASK_ARM_IDS)('runs the one-task arm %s beside the others, under its own name', async (arm) => {
    const runOne = fakeRun();
    const summary = await runBatch({ instances: [A], arms: ['full', arm], runOne, outDir });
    expect(summary).toMatchObject({ ran: 2, skipped: 0 });
    expect(runOne.mock.calls.map(([call]) => call.arm)).toEqual(['full', arm]);
    expect(lines(join(outDir, `predictions-${arm}.jsonl`))).toMatchObject([
      { instance_id: 'a__a-1', model_name_or_path: `nexus-agents+${arm}` },
    ]);
  });

  it('runs every instance on every arm, arm by arm, and writes the files', async () => {
    const runOne = fakeRun();
    const summary = await runBatch({ instances: [A, B], arms: ARMS, runOne, outDir });
    expect(summary).toMatchObject({ ran: 4, skipped: 0, cancelled: false });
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
    expect(lines(join(outDir, 'outcomes.jsonl'))).toHaveLength(4);
    expect(existsSync(join(outDir, 'lock'))).toBe(false);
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
    expect(summary).toMatchObject({ ran: 3, skipped: 1, cancelled: false });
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

  it('takes the same instances and arms in another order as the same batch', async () => {
    await runBatch({ instances: [A, B], arms: ARMS, runOne: fakeRun(), outDir });
    const again = fakeRun();
    const summary = await runBatch({ instances: [B, A], arms: ['minus-qa', 'full'], runOne: again, outDir });
    expect(summary).toMatchObject({ ran: 0, skipped: 4, cancelled: false });
    expect(again).not.toHaveBeenCalled();
  });

  it('drops a last line cut short by a crash and runs that run again, once', async () => {
    await runBatch({ instances: [A, B], arms: ['full'], runOne: fakeRun(), outDir });
    const file = join(outDir, 'outcomes.jsonl');
    const whole = readFileSync(file, 'utf8');
    const first = whole.slice(0, whole.indexOf('\n') + 1);
    writeFileSync(file, `${first}{"prediction":{"instance_id":"b__b-2","model_pa`);
    const again = fakeRun();
    const summary = await runBatch({ instances: [A, B], arms: ['full'], runOne: again, outDir });
    expect(summary).toMatchObject({ ran: 1, skipped: 1, cancelled: false });
    expect(again.mock.calls.map(([call]) => call.instance.instanceId)).toEqual(['b__b-2']);
    expect(lines(file)).toHaveLength(2);
    expect(
      lines(join(outDir, 'predictions-full.jsonl')).map((p) => (p as { instance_id: string }).instance_id),
    ).toEqual(['a__a-1', 'b__b-2']);
  });

  it.each([
    ['is not JSON', 'not json\n', /line 1 is not JSON/],
    ['is not an outcome', '{"hello":1}\n', /line 1 is not an outcome/],
    [
      'is not a run of this batch',
      '{"prediction":{"instance_id":"zzz","model_patch":""},"record":{"instanceId":"zzz","arm":"full"}}\n',
      /line 1 is not a run of this batch/,
    ],
    [
      'names one instance in the prediction and another in the record',
      '{"prediction":{"instance_id":"b__b-2","model_patch":""},"record":{"instanceId":"a__a-1","arm":"full"}}\n',
      /line 1 is not an outcome/,
    ],
  ])('refuses an outcomes file with a line that %s', async (_name, text, message) => {
    await runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir });
    writeFileSync(join(outDir, 'outcomes.jsonl'), text);
    const again = fakeRun();
    await expect(runBatch({ instances: [A], arms: ['full'], runOne: again, outDir })).rejects.toThrow(
      message,
    );
    expect(again).not.toHaveBeenCalled();
    expect(existsSync(join(outDir, 'lock'))).toBe(false);
  });

  it('refuses an outcomes file that holds one run twice', async () => {
    await runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir });
    const file = join(outDir, 'outcomes.jsonl');
    writeFileSync(file, readFileSync(file, 'utf8').repeat(2));
    await expect(runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir })).rejects.toThrow(
      /line 2 repeats a run/,
    );
  });

  describe('with something that is not a plain file under one of its names', () => {
    let outside: string;

    beforeEach(() => {
      mkdirSync(outDir, { recursive: true });
      outside = join(outDir, '..', 'outside.txt');
      writeFileSync(outside, 'untouched\n');
    });

    it('refuses a link at the outcomes file and writes nothing through it', async () => {
      symlinkSync(outside, join(outDir, 'outcomes.jsonl'));
      const runOne = fakeRun();
      await expect(runBatch({ instances: [A], arms: ['full'], runOne, outDir })).rejects.toThrow(
        /outcomes\.jsonl in the output directory is not a plain file/,
      );
      expect(runOne).not.toHaveBeenCalled();
      expect(readFileSync(outside, 'utf8')).toBe('untouched\n');
    });

    it('refuses a link that appears at the outcomes file during a run', async () => {
      const runOne = vi.fn<RunOne>(async (input) => {
        symlinkSync(outside, join(outDir, 'outcomes.jsonl'));
        return fakeRun()(input);
      });
      await expect(runBatch({ instances: [A], arms: ['full'], runOne, outDir })).rejects.toThrow(
        /not a plain file/,
      );
      expect(readFileSync(outside, 'utf8')).toBe('untouched\n');
    });

    it('refuses a directory at the outcomes file', async () => {
      mkdirSync(join(outDir, 'outcomes.jsonl'));
      await expect(runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir })).rejects.toThrow(
        /outcomes\.jsonl in the output directory is not a plain file/,
      );
    });

    it.each(['manifest.json', 'outcomes.jsonl'])(
      'refuses a pipe at %s without waiting on it, and releases its lock',
      async (name) => {
        execFileSync('mkfifo', [join(outDir, name)]);
        await expect(runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir })).rejects.toThrow(
          /in the output directory (is not a plain file|cannot be read)/,
        );
        expect(existsSync(join(outDir, 'lock'))).toBe(false);
      },
      5000,
    );

    it('refuses a pipe that appears at the outcomes file during a run, without waiting on it', async () => {
      const runOne = vi.fn<RunOne>(async (input) => {
        execFileSync('mkfifo', [join(outDir, 'outcomes.jsonl')]);
        return fakeRun()(input);
      });
      await expect(runBatch({ instances: [A], arms: ['full'], runOne, outDir })).rejects.toThrow(
        /not a plain file/,
      );
    }, 5000);

    it('replaces a directory left at a temporary name', async () => {
      mkdirSync(join(outDir, 'records.jsonl.tmp', 'inner'), { recursive: true });
      await runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir });
      expect(existsSync(join(outDir, 'records.jsonl.tmp'))).toBe(false);
      expect(lines(join(outDir, 'records.jsonl'))).toHaveLength(1);
    });

    it('refuses an output directory that is a link', async () => {
      const real = join(outDir, '..', 'real');
      const link = join(outDir, '..', 'link');
      mkdirSync(real);
      symlinkSync(real, link);
      await expect(
        runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir: link }),
      ).rejects.toThrow(/output directory is a link/);
      expect(readdirSync(real)).toEqual([]);
    });

    it('creates the outcomes file for its owner only', async () => {
      await runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir });
      expect(lstatSync(join(outDir, 'outcomes.jsonl')).mode & 0o777).toBe(0o600);
      expect(lstatSync(join(outDir, 'records.jsonl')).mode & 0o777).toBe(0o600);
    });

    it('refuses a link at the manifest', async () => {
      writeFileSync(outside, JSON.stringify({ instances: ['a__a-1'], arms: ['full'], approvedBy: null }));
      symlinkSync(outside, join(outDir, 'manifest.json'));
      await expect(runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir })).rejects.toThrow(
        /manifest\.json in the output directory cannot be read/,
      );
    });

    it.each(['records.jsonl.tmp', 'predictions-full.jsonl.tmp'])(
      'replaces a link left at %s and leaves its target alone',
      async (name) => {
        symlinkSync(outside, join(outDir, name));
        await runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir });
        expect(readFileSync(outside, 'utf8')).toBe('untouched\n');
        expect(existsSync(join(outDir, name))).toBe(false);
        expect(lstatSync(join(outDir, name.replace('.tmp', ''))).isFile()).toBe(true);
      },
    );

    it.each(['records.jsonl', 'predictions-full.jsonl'])(
      'replaces a link at %s with a file and leaves its target alone',
      async (name) => {
        symlinkSync(outside, join(outDir, name));
        await runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir });
        expect(readFileSync(outside, 'utf8')).toBe('untouched\n');
        expect(lstatSync(join(outDir, name)).isFile()).toBe(true);
      },
    );
  });

  describe('the fingerprint of the outcomes file', () => {
    const sha = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');

    it('is returned for the file as the call left it', async () => {
      const summary = await runBatch({ instances: [A, B], arms: ['full'], runOne: fakeRun(), outDir });
      expect(summary.outcomesSha256).toBe(sha(readFileSync(join(outDir, 'outcomes.jsonl'))));
      expect(summary.outcomesTampered).toBe(false);
    });

    it('is that of nothing when the batch was cancelled before any run', async () => {
      const stop = new AbortController();
      stop.abort();
      const summary = await runBatch({
        instances: [A],
        arms: ['full'],
        runOne: fakeRun(),
        outDir,
        signal: stop.signal,
      });
      expect(summary.outcomesSha256).toBe(sha(''));
    });

    it('lets a batch go on when the file still has the expected one', async () => {
      const first = await runBatch({ instances: [A], arms: ARMS, runOne: fakeRun(), outDir });
      const again = await runBatch({
        instances: [A],
        arms: ARMS,
        runOne: fakeRun(),
        outDir,
        expectOutcomesSha256: first.outcomesSha256,
      });
      expect(again).toMatchObject({ ran: 0, skipped: 2, outcomesSha256: first.outcomesSha256 });
    });

    it('refuses to go on when the file was changed, and runs nothing', async () => {
      const first = await runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir });
      const file = join(outDir, 'outcomes.jsonl');
      // A well-formed line, as a run that can write to the directory could forge it.
      writeFileSync(file, readFileSync(file, 'utf8').replace('patch full', 'forged  xx'));
      const runOne = fakeRun();
      await expect(
        runBatch({
          instances: [A],
          arms: ['full'],
          runOne,
          outDir,
          expectOutcomesSha256: first.outcomesSha256,
        }),
      ).rejects.toThrow(/has fingerprint [0-9a-f]{64}, not the expected one/);
      expect(runOne).not.toHaveBeenCalled();
      expect(existsSync(join(outDir, 'lock'))).toBe(false);
    });

    it('checks the expected one against the file as found, before a cut-short line is dropped', async () => {
      const first = await runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir });
      const file = join(outDir, 'outcomes.jsonl');
      writeFileSync(file, `${readFileSync(file, 'utf8')}{"cut":`);
      await expect(
        runBatch({
          instances: [A],
          arms: ['full'],
          runOne: fakeRun(),
          outDir,
          expectOutcomesSha256: first.outcomesSha256,
        }),
      ).rejects.toThrow(/not the expected one/);
      // Nothing was cut from the file by the refused call.
      expect(readFileSync(file, 'utf8').endsWith('{"cut":')).toBe(true);
    });

    it('says so when a run changed an earlier line while the batch was going', async () => {
      const file = join(outDir, 'outcomes.jsonl');
      const runOne = vi.fn<RunOne>(async (input) => {
        if (input.instance.instanceId === B.instanceId) {
          writeFileSync(file, readFileSync(file, 'utf8').replace('patch full a__a-1', 'forged     a__a-1'));
        }
        return fakeRun()(input);
      });
      const summary = await runBatch({ instances: [A, B], arms: ['full'], runOne, outDir });
      expect(summary.outcomesTampered).toBe(true);
      expect(summary.outcomesSha256).not.toBe(sha(readFileSync(file)));
    });

    it('covers the lines an earlier call wrote as well as its own', async () => {
      const stop = new AbortController();
      const first = vi.fn<RunOne>((input) => {
        if (input.instance.instanceId === B.instanceId) {
          stop.abort();
          return Promise.reject(new Error('cancelled'));
        }
        return fakeRun()(input);
      });
      const cut = await runBatch({
        instances: [A, B],
        arms: ['full'],
        runOne: first,
        outDir,
        signal: stop.signal,
      });
      expect(cut).toMatchObject({ ran: 1, cancelled: true, outcomesTampered: false });
      const summary = await runBatch({ instances: [A, B], arms: ['full'], runOne: fakeRun(), outDir });
      expect(summary).toMatchObject({ ran: 1, skipped: 1, outcomesTampered: false });
      expect(summary.outcomesSha256).toBe(sha(readFileSync(join(outDir, 'outcomes.jsonl'))));
    });

    it('gives the fingerprint with the fault when a call fails', async () => {
      const runOne = vi.fn<RunOne>(async (input) => {
        if (input.instance.instanceId === B.instanceId) throw new Error('the harness broke');
        return fakeRun()(input);
      });
      const failed = await runBatch({ instances: [A, B], arms: ['full'], runOne, outDir }).catch(
        (error: unknown) => error as Error,
      );
      expect(failed).toBeInstanceOf(Error);
      const file = readFileSync(join(outDir, 'outcomes.jsonl'));
      expect((failed as Error).message).toBe(`the harness broke; outcomes sha256: ${sha(file)}`);
    });

    it('refuses to go on when the file is gone', async () => {
      const first = await runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir });
      rmSync(join(outDir, 'outcomes.jsonl'));
      await expect(
        runBatch({
          instances: [A],
          arms: ['full'],
          runOne: fakeRun(),
          outDir,
          expectOutcomesSha256: first.outcomesSha256,
        }),
      ).rejects.toThrow(/not the expected one/);
    });
  });

  it('refuses a directory another batch is using', async () => {
    let release: () => void = () => undefined;
    const slow = vi.fn<RunOne>(
      (input) =>
        new Promise((resolve) => {
          release = (): void => resolve((fakeRun().getMockImplementation() as RunOne)(input));
        }),
    );
    const first = runBatch({ instances: [A], arms: ['full'], runOne: slow, outDir });
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    await expect(runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir })).rejects.toThrow(
      /another batch is using/,
    );
    release();
    await expect(first).resolves.toMatchObject({ ran: 1, skipped: 0, cancelled: false });
    expect(lines(join(outDir, 'outcomes.jsonl'))).toHaveLength(1);
  });

  it('writes the derived files even when a run faults, and keeps what finished', async () => {
    const runOne = fakeRun();
    runOne.mockImplementationOnce(runOne.getMockImplementation() as RunOne);
    runOne.mockImplementationOnce(() => Promise.reject(new Error('harness fault')));
    await expect(runBatch({ instances: [A, B], arms: ['full'], runOne, outDir })).rejects.toThrow(
      'harness fault',
    );
    expect(lines(join(outDir, 'predictions-full.jsonl'))).toHaveLength(1);
    expect(lines(join(outDir, 'records.jsonl'))).toHaveLength(1);
    expect(existsSync(join(outDir, 'lock'))).toBe(false);
  });

  it('treats a run stopped by the cancel signal as a cancelled batch, not a fault', async () => {
    const controller = new AbortController();
    const runOne = vi.fn<RunOne>(() => {
      controller.abort();
      return Promise.reject(new Error('the run was cancelled'));
    });
    const summary = await runBatch({
      instances: [A, B],
      arms: ['full'],
      runOne,
      outDir,
      signal: controller.signal,
    });
    expect(summary).toMatchObject({ ran: 0, skipped: 0, cancelled: true });
    expect(runOne).toHaveBeenCalledTimes(1);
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
    expect(existsSync(join(outDir, 'outcomes.jsonl'))).toBe(false);
    expect(lines(join(outDir, 'predictions-full.jsonl'))).toEqual([]);
  });

  it('refuses an outcome whose prediction names another instance, before it reaches the file', async () => {
    const good = fakeRun().getMockImplementation() as RunOne;
    const runOne = vi.fn<RunOne>(async (input) => {
      const outcome = await good(input);
      return { ...outcome, prediction: { ...outcome.prediction, instance_id: 'someone-else' } };
    });
    await expect(runBatch({ instances: [A], arms: ['full'], runOne, outDir })).rejects.toThrow(
      /another instance/,
    );
    expect(existsSync(join(outDir, 'outcomes.jsonl'))).toBe(false);
    await expect(
      runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir }),
    ).resolves.toMatchObject({
      ran: 1,
    });
  });

  it('refuses an outcome for another arm', async () => {
    const runOne = vi.fn<RunOne>(({ instance: i }) =>
      Promise.resolve(
        buildErroredOutcome({
          instanceId: i.instanceId,
          arm: { id: 'minus-vote', stubbed: [] },
          durationMs: 1,
        }),
      ),
    );
    await expect(runBatch({ instances: [A], arms: ['full'], runOne, outDir })).rejects.toThrow(
      /another instance or arm/,
    );
  });

  it('refuses the same instances on different arms as a different batch', async () => {
    await runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir });
    await expect(runBatch({ instances: [A], arms: ['minus-qa'], runOne: fakeRun(), outDir })).rejects.toThrow(
      /different batch/,
    );
  });

  it('names the manifest when it cannot be read', async () => {
    await runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir });
    writeFileSync(join(outDir, 'manifest.json'), '');
    await expect(runBatch({ instances: [A], arms: ['full'], runOne: fakeRun(), outDir })).rejects.toThrow(
      /manifest\.json in the output directory cannot be read/,
    );
  });

  it('checks instance ids itself, before making anything', async () => {
    const runOne = vi.fn<RunOne>();
    await expect(runBatch({ instances: [instance('../x')], arms: ['full'], runOne, outDir })).rejects.toThrow(
      /instance id/,
    );
    expect(runOne).not.toHaveBeenCalled();
    expect(existsSync(outDir)).toBe(false);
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
    expect(summary).toMatchObject({ ran: 1, skipped: 0, cancelled: true });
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
    ['a malformed instance id', { instances: [instance('../x')], arms: ARMS }, /instance id/],
    [
      'an approval that is not one short line',
      { instances: [A], arms: ARMS, approvedBy: 'a\nb' },
      /one short line/,
    ],
    [
      'an approval that is too long',
      { instances: [A], arms: ARMS, approvedBy: 'a'.repeat(201) },
      /one short line/,
    ],
  ])('refuses a batch with %s', async (_name, over, message) => {
    await expect(runBatch({ ...over, runOne: fakeRun(), outDir })).rejects.toThrow(message);
  });
});

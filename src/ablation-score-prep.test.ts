import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { armModelName } from './ablation-record.js';
import { SCORE_PREP_HELP, runScorePrepCli } from './ablation-score-prep.js';
import { MAX_OUTCOMES_BYTES } from './ablation-scoring.js';
import type { ScorePrepDeps } from './ablation-score-prep.js';
import { ONE_TASK_ARM_IDS } from './arms.js';
import type { AnyArmId as ArmId } from './arms.js';

const sha = (data: string): string => createHash('sha256').update(data).digest('hex');

const task = (id: string): string =>
  `${JSON.stringify({ instance_id: id, repo: 'o/r', base_commit: 'a'.repeat(40), problem_statement: 'p' })}\n`;
const outcome = (id: string, arm: ArmId, patch: string): string =>
  `${JSON.stringify({
    prediction: { instance_id: id, model_name_or_path: armModelName(arm), model_patch: patch },
    record: { instanceId: id, arm, patchStatus: patch === '' ? 'no_changes' : 'changes' },
  })}\n`;

const INSTANCES = task('a__a-1') + task('b__b-2');
const OUTCOMES =
  outcome('a__a-1', 'full', 'diff') + outcome('b__b-2', 'full', '') + outcome('a__a-1', 'minus-qa', 'd2');

interface World {
  deps: ScorePrepDeps;
  files: Map<string, string>;
  dirs: string[];
  printed: string[];
  reads: string[];
  caps: number[];
}

function world(
  over: {
    outcomes?: string | Error;
    instances?: string | Uint8Array;
    existing?: string[];
    real?: Record<string, string>;
    failWrite?: string;
  } = {},
): World {
  const files = new Map<string, string>();
  const dirs: string[] = [...(over.existing ?? [])];
  const printed: string[] = [];
  const reads: string[] = [];
  const caps: number[] = [];
  const deps: ScorePrepDeps = {
    readPlain: (path, maxBytes) => {
      reads.push(path);
      caps.push(maxBytes);
      if (path === '/lap/instances.jsonl') {
        const found = over.instances ?? INSTANCES;
        return Promise.resolve(typeof found === 'string' ? Buffer.from(found) : found);
      }
      if (path === '/lap/results/outcomes.jsonl') {
        const found = over.outcomes ?? OUTCOMES;
        return found instanceof Error ? Promise.reject(found) : Promise.resolve(Buffer.from(found));
      }
      return Promise.reject(new Error(`unexpected read of ${path}`));
    },
    makeNewDir: (path) => {
      if (dirs.includes(path)) return Promise.reject(new Error('exists'));
      dirs.push(path);
      return Promise.resolve();
    },
    writeNew: (path, text) => {
      if (files.has(path)) return Promise.reject(new Error('exists'));
      if (over.failWrite !== undefined && path.endsWith(over.failWrite)) {
        return Promise.reject(new Error('EFBIG SECRET-PATH'));
      }
      files.set(path, text);
      return Promise.resolve();
    },
    realPath: (path) => over.real?.[path] ?? path,
    write: (text) => {
      printed.push(text);
    },
  };
  return { deps, files, dirs, printed, reads, caps };
}

const ARGS = [
  '--instances',
  '/lap/instances.jsonl',
  '--arms',
  'full,minus-qa',
  '--results',
  '/lap/results',
  '--out',
  '/lap/scoring',
];
const withSha = (text: string = OUTCOMES): string[] => [...ARGS, '--expect-outcomes-sha256', sha(text)];

describe('runScorePrepCli', () => {
  it('prints help and touches nothing', async () => {
    const w = world();
    expect(await runScorePrepCli(['--help'], w.deps)).toBe(0);
    expect(w.printed.join('')).toBe(SCORE_PREP_HELP);
    expect(w.reads).toEqual([]);
    expect(w.dirs).toEqual([]);
  });

  it('writes one predictions file per arm, the records, the runs and a summary into a new directory', async () => {
    const w = world();
    expect(await runScorePrepCli(withSha(), w.deps)).toBe(0);
    expect(w.dirs).toEqual(['/lap/scoring']);
    expect([...w.files.keys()].sort()).toEqual([
      '/lap/scoring/predictions-full.jsonl',
      '/lap/scoring/predictions-minus-qa.jsonl',
      '/lap/scoring/records.jsonl',
      '/lap/scoring/runs.jsonl',
      '/lap/scoring/summary.json',
    ]);
    const full = w.files.get('/lap/scoring/predictions-full.jsonl') ?? '';
    expect(full.split('\n').filter((row) => row !== '')).toHaveLength(1);
    expect((JSON.parse(full) as { instance_id: string }).instance_id).toBe('a__a-1');
    const runs = (w.files.get('/lap/scoring/runs.jsonl') ?? '')
      .split('\n')
      .filter((row) => row !== '')
      .map(
        (row) =>
          JSON.parse(row) as { instanceId: string; arm: string; state: string; outcomesSha256: string },
      );
    expect(runs.every((run) => run.outcomesSha256 === sha(OUTCOMES))).toBe(true);
    expect(runs.map((run) => `${run.arm}/${run.instanceId}/${run.state}`)).toEqual([
      'full/a__a-1/to_score',
      'full/b__b-2/empty_patch',
      'minus-qa/a__a-1/to_score',
      'minus-qa/b__b-2/not_run',
    ]);
    const summary = JSON.parse(w.files.get('/lap/scoring/summary.json') ?? '{}') as Record<string, unknown>;
    expect(summary).toEqual({
      outcomesSha256: sha(OUTCOMES),
      fingerprintChecked: true,
      states: { to_score: 2, empty_patch: 1, refused: 0, not_started: 0, unscored: 0, not_run: 1 },
      statesByArm: {
        full: { to_score: 1, empty_patch: 1, refused: 0, not_started: 0, unscored: 0, not_run: 0 },
        'minus-qa': { to_score: 1, empty_patch: 0, refused: 0, not_started: 0, unscored: 0, not_run: 1 },
      },
      refusedInstances: [],
      faultCount: 0,
      faults: [],
    });
    expect(w.printed.join('')).toMatch(
      /to_score 2, empty_patch 1, refused 0, not_started 0, unscored 0, not_run 1/,
    );
    expect(w.printed.join('')).not.toMatch(/refusedInstances/);
  });

  it('counts refusals by arm and names the instances arms cannot be compared on', async () => {
    const refusedLine = `${JSON.stringify({
      prediction: { instance_id: 'b__b-2', model_name_or_path: armModelName('single-shot'), model_patch: '' },
      record: {
        instanceId: 'b__b-2',
        arm: 'single-shot',
        patchStatus: 'error',
        patchBytes: 0,
        planStatus: 'unmeasured',
        errorStage: 'refused',
        refusedFor: 'no_write_path',
      },
    })}\n`;
    const outcomes =
      outcome('a__a-1', 'full', 'd') +
      outcome('b__b-2', 'full', 'd') +
      outcome('a__a-1', 'single-shot', 'd') +
      refusedLine;
    const args = withSha(outcomes).map((arg) => (arg === 'full,minus-qa' ? 'full,single-shot' : arg));
    expect(args).toContain('full,single-shot');
    const w = world({ outcomes });
    expect(await runScorePrepCli(args, w.deps)).toBe(0);
    expect([...w.files.keys()]).toContain('/lap/scoring/predictions-single-shot.jsonl');
    const summary = JSON.parse(w.files.get('/lap/scoring/summary.json') ?? '{}') as Record<string, unknown>;
    expect(summary['statesByArm']).toEqual({
      full: { to_score: 2, empty_patch: 0, refused: 0, not_started: 0, unscored: 0, not_run: 0 },
      'single-shot': { to_score: 1, empty_patch: 0, refused: 1, not_started: 0, unscored: 0, not_run: 0 },
    });
    expect(summary['refusedInstances']).toEqual(['b__b-2']);
    expect(w.printed.join('')).toMatch(/refused: full 0, single-shot 1\. 1 instance\(s\)/);
  });

  it('lists an instance refused in several arms once', async () => {
    const refusedIn = (arm: ArmId): string =>
      `${JSON.stringify({
        prediction: { instance_id: 'b__b-2', model_name_or_path: armModelName(arm), model_patch: '' },
        record: {
          instanceId: 'b__b-2',
          arm,
          patchStatus: 'error',
          patchBytes: 0,
          planStatus: 'unmeasured',
          errorStage: 'refused',
          refusedFor: 'agent_settings',
        },
      })}\n`;
    const outcomes =
      outcome('a__a-1', 'full', 'd') +
      outcome('a__a-1', 'minus-qa', 'd') +
      refusedIn('full') +
      refusedIn('minus-qa');
    const w = world({ outcomes });
    expect(await runScorePrepCli(withSha(outcomes), w.deps)).toBe(0);
    const summary = JSON.parse(w.files.get('/lap/scoring/summary.json') ?? '{}') as Record<string, unknown>;
    expect(summary['states']).toMatchObject({ refused: 2 });
    expect(summary['refusedInstances']).toEqual(['b__b-2']);
    expect(w.printed.join('')).toMatch(/refused: full 1, minus-qa 1\. 1 instance\(s\)/);
  });

  it.each(ONE_TASK_ARM_IDS)('takes the one-task arm %s', async (arm) => {
    const outcomes = outcome('a__a-1', arm, 'd') + outcome('b__b-2', arm, 'd');
    const args = withSha(outcomes).map((arg) => (arg === 'full,minus-qa' ? arm : arg));
    const w = world({ outcomes });
    expect(await runScorePrepCli(args, w.deps)).toBe(0);
    expect([...w.files.keys()]).toContain(`/lap/scoring/predictions-${arm}.jsonl`);
  });

  it('returns 3 and still writes everything when a line is a fault or a run is unscored', async () => {
    const bad = OUTCOMES + '{oops\n';
    const fault = world({ outcomes: bad });
    expect(await runScorePrepCli(withSha(bad), fault.deps)).toBe(3);
    expect(fault.files.size).toBe(5);
    expect(fault.printed.join('')).toMatch(/1 line/);

    const twice = OUTCOMES + outcome('a__a-1', 'full', 'again');
    const unscored = world({ outcomes: twice });
    expect(await runScorePrepCli(withSha(twice), unscored.deps)).toBe(3);
    expect(unscored.files.get('/lap/scoring/predictions-full.jsonl')).toBe('');
  });

  it('needs a fingerprint, or an explicit choice to go without one', async () => {
    const none = world();
    await expect(runScorePrepCli(ARGS, none.deps)).rejects.toThrow(
      /--expect-outcomes-sha256 or --no-fingerprint/,
    );
    expect(none.dirs).toEqual([]);

    const both = world();
    await expect(runScorePrepCli([...withSha(), '--no-fingerprint'], both.deps)).rejects.toThrow(/not both/);

    const without = world();
    expect(await runScorePrepCli([...ARGS, '--no-fingerprint'], without.deps)).toBe(0);
    const summary = JSON.parse(without.files.get('/lap/scoring/summary.json') ?? '{}') as Record<
      string,
      unknown
    >;
    expect(summary['fingerprintChecked']).toBe(false);
    expect(without.printed.join('')).toMatch(/not compared/);
  });

  it('writes nothing when the fingerprint is not the expected one', async () => {
    const w = world();
    await expect(runScorePrepCli(withSha('other'), w.deps)).rejects.toThrow(/fingerprint/);
    expect(w.dirs).toEqual([]);
    expect(w.files.size).toBe(0);
  });

  it('refuses an output directory that exists and writes no file', async () => {
    const w = world({ existing: ['/lap/scoring'] });
    await expect(runScorePrepCli(withSha(), w.deps)).rejects.toThrow(/exists/);
    expect(w.files.size).toBe(0);
  });

  it('refuses an output directory inside the results, and results inside the output', async () => {
    const inside = world();
    const args = withSha().map((arg) => (arg === '/lap/scoring' ? '/lap/results/scoring' : arg));
    await expect(runScorePrepCli(args, inside.deps)).rejects.toThrow(/apart/);
    const same = world();
    const sameArgs = withSha().map((arg) => (arg === '/lap/scoring' ? '/lap/results' : arg));
    await expect(runScorePrepCli(sameArgs, same.deps)).rejects.toThrow(/apart/);
    const around = world();
    const aroundArgs = withSha().map((arg) => (arg === '/lap/scoring' ? '/lap' : arg));
    await expect(runScorePrepCli(aroundArgs, around.deps)).rejects.toThrow(/apart/);
    expect(inside.dirs.concat(same.dirs, around.dirs)).toEqual([]);
  });

  it('takes the batch from the laptop, never from the results directory', async () => {
    const w = world();
    await runScorePrepCli(withSha(), w.deps);
    expect(w.reads).toEqual(['/lap/instances.jsonl', '/lap/results/outcomes.jsonl']);
  });

  it('refuses arms it does not know, a missing flag, an unknown flag and a flag with no value', async () => {
    const w = world();
    const swap = (flag: string, value: string): string[] => {
      const args = withSha();
      args[args.indexOf(flag) + 1] = value;
      return args;
    };
    await expect(runScorePrepCli(swap('--arms', 'full,nope'), w.deps)).rejects.toThrow(/arm/);
    await expect(runScorePrepCli(swap('--arms', 'full,full'), w.deps)).rejects.toThrow(/twice/);
    await expect(runScorePrepCli(withSha().slice(2), w.deps)).rejects.toThrow(/--instances/);
    await expect(runScorePrepCli([...withSha(), '--what'], w.deps)).rejects.toThrow(/unknown/);
    await expect(runScorePrepCli([...ARGS, '--expect-outcomes-sha256'], w.deps)).rejects.toThrow(
      /needs a value/,
    );
    await expect(runScorePrepCli(['--out', '--arms'], w.deps)).rejects.toThrow(/needs a value/);
    expect(w.dirs).toEqual([]);
  });

  it('refuses a task file with no task', async () => {
    const w = world({ instances: '\n' });
    await expect(runScorePrepCli(withSha(), w.deps)).rejects.toThrow(/instance/);
  });

  it('passes on a failure to read the outcomes and writes nothing', async () => {
    const w = world({ outcomes: new Error('outcomes.jsonl is not a plain file') });
    await expect(runScorePrepCli(withSha(), w.deps)).rejects.toThrow(/not a plain file/);
    expect(w.dirs).toEqual([]);
  });

  it('prints nothing that came from the outcomes file', async () => {
    const marked = outcome('a__a-1', 'full', 'SECRET-MARK').replace(
      '"patchStatus":"changes"',
      '"patchStatus":"SECRET-MARK"',
    );
    const w = world({ outcomes: marked });
    await runScorePrepCli(withSha(marked), w.deps);
    expect(w.printed.join('')).not.toContain('SECRET-MARK');
    expect(w.files.get('/lap/scoring/summary.json')).not.toContain('SECRET-MARK');
    expect(w.files.get('/lap/scoring/runs.jsonl')).not.toContain('SECRET-MARK');
  });

  it('asks for each file with a size limit, the larger one for the outcomes', async () => {
    const w = world();
    await runScorePrepCli(withSha(), w.deps);
    expect(w.caps).toEqual([64 * 1024 * 1024, MAX_OUTCOMES_BYTES]);
  });

  it('judges apart by where the directories really are', async () => {
    const linked = world({ real: { '/own/link/..': '/lap/results' } });
    const args = withSha().map((arg) => (arg === '/lap/scoring' ? '/own/link/../planted' : arg));
    await expect(runScorePrepCli(args, linked.deps)).rejects.toThrow(/apart/);
    const results = world({ real: { '/lap/results': '/lap' } });
    await expect(runScorePrepCli(withSha(), results.deps)).rejects.toThrow(/apart/);
    expect(linked.dirs.concat(results.dirs)).toEqual([]);
  });

  it('refuses an output path that names no new directory', async () => {
    for (const out of ['/lap/x/..', '/lap/x/.', '/']) {
      const w = world();
      const args = withSha().map((arg) => (arg === '/lap/scoring' ? out : arg));
      await expect(runScorePrepCli(args, w.deps), out).rejects.toThrow(/new directory|apart/);
      expect(w.dirs, out).toEqual([]);
    }
  });

  it('refuses a flag given twice', async () => {
    const w = world();
    await expect(runScorePrepCli([...withSha(), '--out', '/lap/other'], w.deps)).rejects.toThrow(
      /given twice/,
    );
    expect(w.dirs).toEqual([]);
  });

  it('says the output is incomplete when a write fails, without passing on the cause as its message', async () => {
    const w = world({ failWrite: 'records.jsonl' });
    let message = '';
    try {
      await runScorePrepCli(withSha(), w.deps);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/incomplete/);
    expect(message).not.toContain('SECRET-PATH');
    expect(w.files.has('/lap/scoring/summary.json')).toBe(false);
  });

  it('returns 3 when no run of the batch has a line', async () => {
    const w = world({ outcomes: '' });
    expect(await runScorePrepCli([...ARGS, '--no-fingerprint'], w.deps)).toBe(3);
    expect(w.printed.join('')).toMatch(/no run of the batch has a line/);
  });

  it('refuses a task file that is not UTF-8, by a message of its own', async () => {
    const w = world({ instances: new Uint8Array([0xff, 0xfe, 0x0a]) });
    await expect(runScorePrepCli(withSha(), w.deps)).rejects.toThrow(/task file is not UTF-8/);
    expect(w.dirs).toEqual([]);
  });
});

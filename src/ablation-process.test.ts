import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ClonedInstance } from './ablation-checkout.js';
import { MAX_PATCH_BYTES, UNMEASURED, buildErroredOutcome } from './ablation-record.js';
import { childEnv, createProcessRunner, readOutcome } from './ablation-process.js';
import type { SweBenchInstance } from './types.js';

const BASE = 'a'.repeat(40);
const INSTANCE: SweBenchInstance = {
  instanceId: 'django__django-1',
  repo: 'django/django',
  baseCommit: BASE,
  problemStatement: 'It crashes.',
  patch: 'REFERENCE-SECRET',
  testPatch: 'TEST-SECRET',
  hintsText: 'HINT-SECRET',
};

/** A well-formed outcome as the child would print it, with chosen record and patch overrides. */
function printed(record: Record<string, unknown> = {}, patch = ''): string {
  const base = buildErroredOutcome({
    instanceId: 'django__django-1',
    arm: { id: 'full', stubbed: [] },
    durationMs: 5,
  });
  return JSON.stringify({
    prediction: { ...base.prediction, model_patch: patch },
    record: { ...base.record, pipelineThrew: false, errorStage: 'none', patchStatus: 'none', ...record },
  });
}

describe('readOutcome', () => {
  it('accepts a well-formed outcome for this instance and arm', () => {
    const out = readOutcome(printed({ patchStatus: 'changes' }, 'diff\n'), 'django__django-1', 'full');
    expect(out?.prediction).toEqual({
      instance_id: 'django__django-1',
      model_name_or_path: 'nexus-agents+full',
      model_patch: 'diff\n',
    });
    expect(out?.record.patchStatus).toBe('changes');
  });

  it('sets the verdict, the counts and the stub list itself, whatever the child printed', () => {
    const text = printed({ resolved: true, modelCalls: 0, tokens: 0, stubbed: [] });
    const out = readOutcome(text.replace('"arm":"full"', '"arm":"minus-qa"'), 'django__django-1', 'minus-qa');
    expect(out?.record.resolved).toBe(UNMEASURED);
    expect(out?.record.modelCalls).toBe(UNMEASURED);
    expect(out?.record.tokens).toBe(UNMEASURED);
    expect(out?.record.stubbed).toEqual(['qaReview']);
    expect(out?.prediction.model_name_or_path).toBe('nexus-agents+minus-qa');
  });

  it.each([
    ['not json', 'not json'],
    ['an outcome for another instance', printed({ instanceId: 'other' })],
    ['an outcome for another arm', printed({ arm: 'minus-vote' })],
    ['a patch with a status that says there is none', printed({ patchStatus: 'tampered' }, 'diff')],
    ['an oversize patch', printed({ patchStatus: 'changes' }, 'a'.repeat(MAX_PATCH_BYTES + 1))],
    ['a patch that is not text', printed().replace('"model_patch":""', '"model_patch":5')],
    ['no record', JSON.stringify({ prediction: { model_patch: '' } })],
    ['two objects', `${printed()}\n${printed()}`],
  ])('refuses %s', (_name, text) => {
    expect(readOutcome(text, 'django__django-1', 'full')).toBeUndefined();
  });
});

describe('childEnv', () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
  });

  it('passes only the listed names and keeps pipeline data out of the checkout', () => {
    process.env['GH_TOKEN'] = 'token';
    process.env['MY_LOGIN'] = 'login';
    const env = childEnv('/work/x', ['MY_LOGIN', 'MISSING']);
    expect(env).toEqual({
      MY_LOGIN: 'login',
      NEXUS_DATA_DIR: '/work/x-data',
      NEXUS_TMPDIR: '/work/x-tmp',
      NEXUS_GITIGNORE_AUTO: '0',
      NEXUS_REPO_PREFERRED: '0',
    });
  });

  it('does not let a listed name override the pipeline settings', () => {
    process.env['NEXUS_DATA_DIR'] = '/harness/data';
    process.env['NEXUS_ALLOW_SIMULATE'] = '1';
    const env = childEnv('/work/x', ['NEXUS_DATA_DIR', 'NEXUS_ALLOW_SIMULATE']);
    expect(env['NEXUS_DATA_DIR']).toBe('/work/x-data');
    expect('NEXUS_ALLOW_SIMULATE' in env).toBe(false);
  });
});

describe('createProcessRunner', () => {
  let root: string;
  let directory: string;
  let dispose: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ablation-process-'));
    directory = join(root, 'django__django-1-abc');
    mkdirSync(directory);
    dispose = vi.fn(() => {
      rmSync(directory, { recursive: true, force: true });
      return Promise.resolve();
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const clone = (): Promise<ClonedInstance> => Promise.resolve({ directory, dispose });

  /** Writes a stand-in child script. `body` sees `job` (parsed from stdin) and `print(value)`. */
  function child(body: string): string {
    const path = join(root, 'child.mjs');
    writeFileSync(
      path,
      [
        'let text = "";',
        'for await (const chunk of process.stdin) text += chunk;',
        'const job = JSON.parse(text);',
        'const print = (value) => process.stdout.write(JSON.stringify(value));',
        body,
      ].join('\n'),
    );
    return path;
  }

  const ECHO = `print({
    prediction: { instance_id: job.instanceId, model_name_or_path: 'x', model_patch: 'diff\\n' },
    record: {
      instanceId: job.instanceId, arm: job.arm, patchStatus: 'changes', durationMs: 7,
      seen: { cwd: process.cwd(), env: process.env, job },
    },
  });`;

  it('runs the child in the checkout with its own data directories and no answer in the job', async () => {
    process.env['ABLATION_TEST_SECRET'] = 'must-not-pass';
    const run = createProcessRunner({ clone, childEntry: child(ECHO), passEnv: ['PATH'] });
    const out = await run({ instance: INSTANCE, arm: 'minus-vote', options: { maxQaIterations: 2 } });
    delete process.env['ABLATION_TEST_SECRET'];

    const seen = (out.record as unknown as { seen: { cwd: string; env: NodeJS.ProcessEnv; job: unknown } })
      .seen;
    expect(seen.cwd.endsWith('django__django-1-abc')).toBe(true);
    expect(seen.env['NEXUS_DATA_DIR']).toBe(`${directory}-data`);
    expect(seen.env['NEXUS_TMPDIR']).toBe(`${directory}-tmp`);
    expect(seen.env['NEXUS_GITIGNORE_AUTO']).toBe('0');
    expect('ABLATION_TEST_SECRET' in seen.env).toBe(false);
    expect(seen.job).toEqual({
      instanceId: 'django__django-1',
      repo: 'django/django',
      baseCommit: BASE,
      problemStatement: 'It crashes.',
      arm: 'minus-vote',
      options: { maxQaIterations: 2 },
    });
    expect(JSON.stringify(seen.job)).not.toContain('SECRET');
    expect(out.prediction.model_patch).toBe('diff\n');
    expect(out.prediction.model_name_or_path).toBe('nexus-agents+minus-vote');
    expect(out.record.stubbed).toEqual(['vote']);
  });

  it('removes the checkout and both data directories, and says so', async () => {
    const run = createProcessRunner({ clone, childEntry: child(ECHO), passEnv: ['PATH'] });
    const out = await run({ instance: INSTANCE, arm: 'full' });
    expect(out.record.checkoutRemoved).toBe(true);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(existsSync(directory)).toBe(false);
    expect(existsSync(`${directory}-data`)).toBe(false);
    expect(existsSync(`${directory}-tmp`)).toBe(false);
  });

  it('says the checkout stayed when it cannot be removed', async () => {
    dispose.mockImplementation(() => Promise.reject(new Error('busy')));
    const run = createProcessRunner({ clone, childEntry: child(ECHO), passEnv: ['PATH'] });
    const out = await run({ instance: INSTANCE, arm: 'full' });
    expect(out.record.checkoutRemoved).toBe(false);
    expect(out.prediction.model_patch).toBe('diff\n');
  });

  it.each([
    ['exits with an error', 'process.exit(3);'],
    ['prints something that is not an outcome', 'print({ hello: 1 });'],
    [
      'prints an outcome for another instance',
      ECHO.replace('instanceId: job.instanceId, arm', "instanceId: 'x', arm"),
    ],
  ])('records an errored run when the child %s', async (_name, body) => {
    const run = createProcessRunner({ clone, childEntry: child(body), passEnv: ['PATH'] });
    const out = await run({ instance: INSTANCE, arm: 'minus-qa' });
    expect(out.record.pipelineThrew).toBe(true);
    expect(out.record.errorStage).toBe('pipeline');
    expect(out.record.stubbed).toEqual(['qaReview']);
    expect(out.prediction.model_patch).toBe('');
    expect(out.record.checkoutRemoved).toBe(true);
  });

  it('stops a child that runs past the limit and records an errored run', async () => {
    const run = createProcessRunner({
      clone,
      childEntry: child('await new Promise((resolve) => setTimeout(resolve, 30000));'),
      passEnv: ['PATH'],
      timeoutMs: 300,
    });
    const started = Date.now();
    const out = await run({ instance: INSTANCE, arm: 'full' });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(out.record.errorStage).toBe('pipeline');
    expect(existsSync(directory)).toBe(false);
  });

  it('records a failed clone as a failed prepare and starts no child', async () => {
    const run = createProcessRunner({
      clone: () => Promise.reject(new Error('clone failed')),
      childEntry: join(root, 'missing.mjs'),
    });
    const out = await run({ instance: INSTANCE, arm: 'minus-research' });
    expect(out.record.errorStage).toBe('prepare');
    expect(out.record.stubbed).toEqual(['research']);
    expect(out.record.checkoutRemoved).toBe(UNMEASURED);
  });

  it('refuses a bad instance id before cloning', async () => {
    const cloneSpy = vi.fn(clone);
    const run = createProcessRunner({ clone: cloneSpy, childEntry: child(ECHO) });
    await expect(run({ instance: { ...INSTANCE, instanceId: '../x' }, arm: 'full' })).rejects.toThrow(
      /instance id/,
    );
    expect(cloneSpy).not.toHaveBeenCalled();
  });
});

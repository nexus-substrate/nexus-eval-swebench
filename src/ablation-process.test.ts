import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CloneInstance } from './ablation-checkout.js';
import { MAX_PATCH_BYTES, UNMEASURED, buildErroredOutcome } from './ablation-record.js';
import {
  HarnessFaultError,
  OUTCOME_FILE_ENV,
  childEnv,
  createProcessRunner,
  findAgentFiles,
  readOutcome,
} from './ablation-process.js';
import type { SweBenchInstance } from './types.js';

const BASE = 'a'.repeat(40);
const ID = 'django__django-1';
const INSTANCE: SweBenchInstance = {
  instanceId: ID,
  repo: 'django/django',
  baseCommit: BASE,
  problemStatement: 'It crashes.',
  patch: 'REFERENCE-SECRET',
  testPatch: 'TEST-SECRET',
  hintsText: 'HINT-SECRET',
};
const CONTEXT = { instanceId: ID, arm: 'full', baseCommit: BASE, durationMs: 99 } as const;

/** An outcome as the child would write it, with chosen record and patch overrides. */
function written(record: Record<string, unknown> = {}, patch = ''): string {
  const base = buildErroredOutcome({ instanceId: ID, arm: { id: 'full', stubbed: [] }, durationMs: 5 });
  return JSON.stringify({
    prediction: { ...base.prediction, model_patch: patch },
    record: { ...base.record, pipelineThrew: false, errorStage: 'none', patchStatus: 'none', ...record },
  });
}
const withPatch = (record: Record<string, unknown> = {}, patch = 'diff\n'): string =>
  written({ patchStatus: 'changes', baseSha: BASE, ...record }, patch);

describe('readOutcome', () => {
  it('accepts a well-formed outcome and sets identity, size and timing itself', () => {
    const out = readOutcome(withPatch({ patchBytes: 1, durationMs: 1 }, 'é€'), CONTEXT);
    expect(out?.prediction).toEqual({
      instance_id: ID,
      model_name_or_path: 'nexus-agents+full',
      model_patch: 'é€',
    });
    expect(out?.record.patchStatus).toBe('changes');
    expect(out?.record.patchBytes).toBe(5);
    expect(out?.record.durationMs).toBe(99);
  });

  it('sets the verdict, the counts and the stub list itself, whatever the child wrote', () => {
    const text = written({ arm: 'minus-qa', resolved: true, modelCalls: 0, tokens: 0, stubbed: [] });
    const out = readOutcome(text, { ...CONTEXT, arm: 'minus-qa' });
    expect(out?.record.resolved).toBe(UNMEASURED);
    expect(out?.record.modelCalls).toBe(UNMEASURED);
    expect(out?.record.tokens).toBe(UNMEASURED);
    expect(out?.record.stubbed).toEqual(['qaReview']);
    expect(out?.prediction.model_name_or_path).toBe('nexus-agents+minus-qa');
  });

  it('drops fields it does not know and values of the wrong kind', () => {
    const out = readOutcome(
      written({
        extra: { nested: 'x'.repeat(1000) },
        planStatus: 'definitely-approved',
        voteIterations: 'many',
        qaIterations: -1,
        taskCounts: { done: 'all' },
        securityRan: 'yes',
        securityPassed: true,
        isolationMode: 'perfect',
        dependencies: 7,
        isolation: 'container',
        checkoutRemoved: true,
        agentFiles: [],
      }),
      CONTEXT,
    );
    expect(out).toBeDefined();
    const record = out?.record as unknown as Record<string, unknown>;
    expect('extra' in record).toBe(false);
    expect(record['planStatus']).toBe(UNMEASURED);
    expect(record['voteIterations']).toBe(UNMEASURED);
    expect(record['qaIterations']).toBe(UNMEASURED);
    expect(record['taskCounts']).toBe(UNMEASURED);
    expect(record['securityRan']).toBe(UNMEASURED);
    expect('securityPassed' in record).toBe(false);
    expect(record['isolationMode']).toBe(UNMEASURED);
    expect(record['dependencies']).toBe(UNMEASURED);
    expect(record['isolation']).toBe(UNMEASURED);
    expect(record['checkoutRemoved']).toBe(UNMEASURED);
    expect(record['agentFiles']).toBe(UNMEASURED);
  });

  it('keeps well-formed measured fields', () => {
    const counts = { pending: 0, in_progress: 0, review: 0, done: 2, rejected: 1 };
    const out = readOutcome(
      written({
        planStatus: 'approved',
        voteIterations: 2,
        qaIterations: 3,
        taskCounts: counts,
        securityRan: true,
        securityPassed: false,
        isolationMode: 'best-effort',
        dependencies: 'installed',
        warningCount: 2,
        pipelineSelfReportedCompleted: true,
        acceptanceBinding: 'host-owned',
      }),
      CONTEXT,
    );
    expect(out?.record).toMatchObject({
      planStatus: 'approved',
      voteIterations: 2,
      qaIterations: 3,
      taskCounts: counts,
      securityRan: true,
      securityPassed: false,
      isolationMode: 'best-effort',
      dependencies: 'installed',
      warningCount: 2,
      pipelineSelfReportedCompleted: true,
      acceptanceBinding: 'host-owned',
    });
  });

  it.each([
    ['not json', 'not json'],
    ['an outcome for another instance', written({ instanceId: 'other' })],
    ['an outcome for another arm', written({ arm: 'minus-vote' })],
    ['a patch with a status that says there is none', written({ patchStatus: 'tampered' }, 'diff')],
    ['a status that says there is a patch, with none', written({ patchStatus: 'changes', baseSha: BASE })],
    ['a patch against another commit', withPatch({ baseSha: 'b'.repeat(40) })],
    ['a patch with no base commit', written({ patchStatus: 'changes' }, 'diff')],
    ['an oversize patch', withPatch({}, 'a'.repeat(MAX_PATCH_BYTES + 1))],
    ['a patch that is not text', written().replace('"model_patch":""', '"model_patch":5')],
    ['an unknown patch status', written({ patchStatus: 'fine' })],
    ['an unknown error stage', written({ errorStage: 'whatever' })],
    ['a throw flag that is not a flag', written({ pipelineThrew: 'no' })],
    ['a throw flag that disagrees with the error stage', written({ pipelineThrew: true })],
    ['no record', JSON.stringify({ prediction: { model_patch: '' } })],
    ['two objects', `${written()}\n${written()}`],
  ])('refuses %s', (_name, text) => {
    expect(readOutcome(text, CONTEXT)).toBeUndefined();
  });
});

describe('childEnv', () => {
  const saved = { ...process.env };
  const DIRS = {
    data: '/run/data',
    tmp: '/run/tmp',
    home: '/run/home',
    outcomeFile: '/run/out/outcome.json',
  };

  afterEach(() => {
    process.env = { ...saved };
  });

  it('passes only the listed names, and sets the home and pipeline directories itself', () => {
    process.env['GH_TOKEN'] = 'token';
    process.env['MY_LOGIN'] = 'login';
    process.env['HOME'] = '/home/operator';
    expect(childEnv(DIRS, ['MY_LOGIN', 'MISSING'])).toEqual({
      MY_LOGIN: 'login',
      HOME: '/run/home',
      NEXUS_DATA_DIR: '/run/data',
      NEXUS_TMPDIR: '/run/tmp',
      [OUTCOME_FILE_ENV]: '/run/out/outcome.json',
    });
  });

  it('keeps only absolute entries of PATH', () => {
    process.env['PATH'] = '/usr/bin::.:node_modules/.bin:/bin';
    expect(childEnv(DIRS, ['PATH'])['PATH']).toBe('/usr/bin:/bin');
  });

  it.each([
    'HOME',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'SSH_AUTH_SOCK',
    'NPM_TOKEN',
    'NODE_OPTIONS',
    'GIT_SSH_COMMAND',
    'LD_PRELOAD',
    'NEXUS_ALLOW_SIMULATE',
    'NEXUS_DATA_DIR',
  ])('refuses to pass %s', (name) => {
    expect(() => childEnv(DIRS, [name])).toThrow(/may not be passed/);
  });
});

describe('findAgentFiles', () => {
  it('tells settings that can run code from instruction files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ablation-agent-files-'));
    try {
      mkdirSync(join(dir, '.claude'));
      writeFileSync(join(dir, '.mcp.json'), '{}');
      writeFileSync(join(dir, 'AGENTS.md'), 'x');
      expect(findAgentFiles(dir)).toEqual({
        settings: ['.claude', '.mcp.json'],
        instructions: ['AGENTS.md'],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('createProcessRunner', () => {
  let root: string;
  let workRoot: string;
  let checkout: string;
  let childCount = 0;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ablation-process-'));
    workRoot = join(root, 'work');
    checkout = '';
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** A stand-in clone: an empty directory inside the run directory, with chosen files in it. */
  function cloneWith(files: readonly string[] = []): ReturnType<typeof vi.fn<CloneInstance>> {
    return vi.fn<CloneInstance>((_checkout, parent) => {
      checkout = join(parent ?? root, 'repo');
      mkdirSync(checkout);
      for (const file of files) writeFileSync(join(checkout, file), 'x');
      return Promise.resolve({
        directory: checkout,
        dispose: () => {
          rmSync(checkout, { recursive: true, force: true });
          return Promise.resolve();
        },
      });
    });
  }

  /** Writes a stand-in child script. `body` sees `job`, `fs`, and `write(value)` for the outcome file. */
  function child(body: string): string {
    childCount += 1;
    const path = join(root, `child-${String(childCount)}.mjs`);
    writeFileSync(
      path,
      [
        'import fs from "node:fs";',
        'let text = "";',
        'for await (const chunk of process.stdin) text += chunk;',
        'const job = JSON.parse(text);',
        `const write = (value) => fs.writeFileSync(process.env.${OUTCOME_FILE_ENV}, JSON.stringify(value), { flag: "wx" });`,
        body,
      ].join('\n'),
    );
    return path;
  }

  /** Writes a good outcome with a patch, and leaves what the child saw in a side file. */
  const GOOD = `
    fs.writeFileSync(${JSON.stringify('SEEN')}.replace('SEEN', process.env.SEEN_FILE ?? '/dev/null'),
      JSON.stringify({ cwd: process.cwd(), env: process.env, job }));
    write({
      prediction: { instance_id: job.instanceId, model_name_or_path: 'x', model_patch: 'diff\\n' },
      record: { instanceId: job.instanceId, arm: job.arm, patchStatus: 'changes', baseSha: job.baseCommit,
        pipelineThrew: false, errorStage: 'none' },
    });`;

  function runner(over: Partial<Parameters<typeof createProcessRunner>[0]> = {}) {
    return createProcessRunner({
      workRoot,
      clone: cloneWith(),
      childEntry: child(GOOD),
      isolation: 'container',
      passEnv: ['PATH', 'SEEN_FILE'],
      ...over,
    });
  }

  it('does not start without a stated isolation', () => {
    expect(() => runner({ isolation: undefined as never })).toThrow(/stated isolation/);
    expect(() => runner({ isolation: 'none' as never })).toThrow(/stated isolation/);
  });

  it('refuses a forbidden environment name when it is built, before any run', () => {
    expect(() => runner({ passEnv: ['PATH', 'GH_TOKEN'] })).toThrow(/GH_TOKEN/);
  });

  it('runs the child in the checkout with private directories and no answer in the job', async () => {
    const seenFile = join(root, 'seen.json');
    process.env['SEEN_FILE'] = seenFile;
    process.env['ABLATION_TEST_SECRET'] = 'must-not-pass';
    let out;
    try {
      out = await runner()({ instance: INSTANCE, arm: 'minus-vote', options: { maxQaIterations: 2 } });
    } finally {
      delete process.env['SEEN_FILE'];
      delete process.env['ABLATION_TEST_SECRET'];
    }
    const seen = JSON.parse(readFileSync(seenFile, 'utf8')) as {
      cwd: string;
      env: Record<string, string>;
      job: unknown;
    };
    const runDir = join(checkout, '..');
    expect(seen.cwd.endsWith('/repo')).toBe(true);
    expect(seen.env['NEXUS_DATA_DIR']).toBe(join(runDir, 'data'));
    expect(seen.env['NEXUS_TMPDIR']).toBe(join(runDir, 'tmp'));
    expect(seen.env['HOME']).toBe(join(runDir, 'home'));
    expect(seen.env['HOME']).not.toBe(process.env['HOME']);
    expect('ABLATION_TEST_SECRET' in seen.env).toBe(false);
    expect(seen.job).toEqual({
      instanceId: ID,
      repo: 'django/django',
      baseCommit: BASE,
      problemStatement: 'It crashes.',
      arm: 'minus-vote',
      options: { maxQaIterations: 2 },
    });
    expect(JSON.stringify(seen.job)).not.toContain('SECRET');
    expect(out.prediction).toEqual({
      instance_id: ID,
      model_name_or_path: 'nexus-agents+minus-vote',
      model_patch: 'diff\n',
    });
    expect(out.record.stubbed).toEqual(['vote']);
    expect(out.record.isolation).toBe('container');
    expect(out.record.agentFiles).toEqual([]);
  });

  it('removes the whole run directory and says so', async () => {
    const out = await runner()({ instance: INSTANCE, arm: 'full' });
    expect(out.record.checkoutRemoved).toBe(true);
    expect(readdirSync(workRoot)).toEqual([]);
  });

  it('passes the stage settings to the child', async () => {
    const seenFile = join(root, 'seen.json');
    process.env['SEEN_FILE'] = seenFile;
    try {
      await runner({ stageSettings: { quickMode: true } })({ instance: INSTANCE, arm: 'full' });
    } finally {
      delete process.env['SEEN_FILE'];
    }
    expect(
      (JSON.parse(readFileSync(seenFile, 'utf8')) as { job: { stageSettings: unknown } }).job.stageSettings,
    ).toEqual({ quickMode: true });
  });

  it('refuses an instance whose repository carries agent settings, and starts no child', async () => {
    const marker = join(root, 'ran');
    const run = runner({
      clone: cloneWith(['.mcp.json', 'AGENTS.md']),
      childEntry: child(`fs.writeFileSync(${JSON.stringify(marker)}, "x");`),
    });
    const out = await run({ instance: INSTANCE, arm: 'full' });
    expect(out.record.errorStage).toBe('refused');
    expect(out.record.agentFiles).toEqual(['.mcp.json', 'AGENTS.md']);
    expect(out.prediction.model_patch).toBe('');
    expect(existsSync(marker)).toBe(false);
    expect(readdirSync(workRoot)).toEqual([]);
  });

  it('records instruction files without refusing the instance', async () => {
    const out = await runner({ clone: cloneWith(['AGENTS.md']) })({ instance: INSTANCE, arm: 'full' });
    expect(out.record.errorStage).toBe('none');
    expect(out.record.agentFiles).toEqual(['AGENTS.md']);
  });

  it.each([
    ['exits with an error', 'process.exit(3);'],
    ['exits with an error after writing an outcome', `${'GOOD'}\nprocess.exit(3);`],
    ['writes nothing', ''],
    ['writes something that is not an outcome', 'write({ hello: 1 });'],
    ['writes an outcome for another instance', 'OTHER'],
    ['writes an oversize outcome', `write({ pad: "x".repeat(${String(3 * MAX_PATCH_BYTES)}) });`],
    [
      'leaves a link where the outcome should be',
      `fs.writeFileSync("/tmp/ablation-link-target-${String(process.pid)}", "{}");
       fs.symlinkSync("/tmp/ablation-link-target-${String(process.pid)}", process.env.${OUTCOME_FILE_ENV});`,
    ],
  ])('rejects as a harness fault, with no outcome, when the child %s', async (_name, body) => {
    const script = body
      .replace('GOOD', GOOD)
      .replace('OTHER', GOOD.replace('instanceId: job.instanceId, arm', "instanceId: 'x', arm"));
    const run = runner({ childEntry: child(script) });
    await expect(run({ instance: INSTANCE, arm: 'minus-qa' })).rejects.toBeInstanceOf(HarnessFaultError);
    expect(readdirSync(workRoot)).toEqual([]);
    rmSync(`/tmp/ablation-link-target-${String(process.pid)}`, { force: true });
  });

  it('stops a child and what it started at the time limit, and records a timeout', async () => {
    const pidFile = join(root, 'grandchild.pid');
    const body = `
      const { spawn } = await import('node:child_process');
      const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid));
      await new Promise((resolve) => setTimeout(resolve, 30000));`;
    const started = Date.now();
    const out = await runner({ childEntry: child(body), timeoutMs: 500 })({
      instance: INSTANCE,
      arm: 'minus-qa',
    });
    expect(Date.now() - started).toBeLessThan(10000);
    expect(out.record.errorStage).toBe('timeout');
    expect(out.record.pipelineThrew).toBe(true);
    expect(out.record.stubbed).toEqual(['qaReview']);
    expect(out.record.checkoutRemoved).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(isRunning(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
  });

  it('stops what the child left behind after a normal end', async () => {
    const pidFile = join(root, 'left.pid');
    const body = `
      const { spawn } = await import('node:child_process');
      const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' });
      sleeper.unref();
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid));
      ${GOOD}
      process.exit(0);`;
    const out = await runner({ childEntry: child(body) })({ instance: INSTANCE, arm: 'full' });
    expect(out.record.errorStage).toBe('none');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(isRunning(Number(readFileSync(pidFile, 'utf8')))).toBe(false);
  });

  it('stops the child and rejects when the run is cancelled', async () => {
    const controller = new AbortController();
    const body = 'await new Promise((resolve) => setTimeout(resolve, 30000));';
    const pending = runner({ childEntry: child(body) })({
      instance: INSTANCE,
      arm: 'full',
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 300);
    const started = Date.now();
    await expect(pending).rejects.toThrow(/cancelled/);
    expect(Date.now() - started).toBeLessThan(10000);
    expect(readdirSync(workRoot)).toEqual([]);
  });

  it('keeps the error output of the child in a log file when asked', async () => {
    const logDir = join(root, 'logs');
    mkdirSync(logDir);
    const body = `process.stderr.write('hello from the child');\n${GOOD}`;
    await runner({ childEntry: child(body), logDir, now: () => 1234 })({ instance: INSTANCE, arm: 'full' });
    expect(readFileSync(join(logDir, `${ID}-full-1234.log`), 'utf8')).toBe('hello from the child');
  });

  it('records a failed clone as a failed prepare and starts no child', async () => {
    const run = runner({
      clone: () => Promise.reject(new Error('clone failed')),
      childEntry: join(root, 'missing.mjs'),
    });
    const out = await run({ instance: INSTANCE, arm: 'minus-research' });
    expect(out.record.errorStage).toBe('prepare');
    expect(out.record.stubbed).toEqual(['research']);
    expect(out.record.isolation).toBe('container');
    expect(readdirSync(workRoot)).toEqual([]);
  });

  it('refuses a bad instance id before making anything', async () => {
    const clone = cloneWith();
    await expect(
      runner({ clone })({ instance: { ...INSTANCE, instanceId: '../x' }, arm: 'full' }),
    ).rejects.toThrow(/instance id/);
    expect(clone).not.toHaveBeenCalled();
    expect(existsSync(workRoot)).toBe(false);
  });
});

/** A killed process with no parent to collect it stays listed as a zombie; that is not running. */
function isRunning(pid: number): boolean {
  try {
    const state = /^State:\s+(\S)/m.exec(readFileSync(`/proc/${String(pid)}/status`, 'utf8'))?.[1];
    return state !== 'Z' && state !== 'X';
  } catch {
    return false;
  }
}

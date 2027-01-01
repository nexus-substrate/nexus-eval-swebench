import {
  existsSync,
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

import { type CloneInstance, WorkRootError } from './ablation-checkout.js';
import { MAX_PATCH_BYTES, UNMEASURED, buildErroredOutcome } from './ablation-record.js';
import {
  CLI_SLOTS,
  HarnessFaultError,
  checkedDisabledClis,
  childEnv,
  createProcessRunner,
  findAgentFiles,
  readOutcome,
  MAX_TOP_LEVEL_NAMES,
  topLevelWritePaths,
} from './ablation-process.js';
import { MAX_WRITE_PATHS } from './arms.js';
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
  it("ignores a child's claim about what the parent alone knows", () => {
    const out = readOutcome(
      withPatch(
        { logKept: true, isolation: 'container', homeSupplied: true, disabledClis: ['opencode'] },
        'x',
      ),
      CONTEXT,
    );
    expect(out?.record.logKept).toBe(UNMEASURED);
    expect(out?.record.isolation).toBe(UNMEASURED);
    expect(out?.record.homeSupplied).toBe(UNMEASURED);
    expect(out?.record.disabledClis).toBe(UNMEASURED);
  });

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

  it('takes the write scope from the parent and never from the child', () => {
    const claimed = written({ writeScope: { paths: 999, leftOut: 0 } });
    expect(readOutcome(claimed, CONTEXT)?.record.writeScope).toBe(UNMEASURED);
    const given = readOutcome(claimed, { ...CONTEXT, writeScope: { paths: 3, leftOut: 1 } });
    expect(given?.record.writeScope).toEqual({ paths: 3, leftOut: 1 });
  });

  it('does not let a child report on a stage its arm stubbed', () => {
    const claims = { planStatus: 'approved', voteIterations: 2, qaIterations: 3 };
    const noVote = readOutcome(written({ arm: 'minus-vote', ...claims }), { ...CONTEXT, arm: 'minus-vote' });
    expect(noVote?.record.planStatus).toBe('stubbed');
    expect(noVote?.record.voteIterations).toBe(UNMEASURED);
    expect(noVote?.record.qaIterations).toBe(3);
    const noQa = readOutcome(written({ arm: 'minus-qa', ...claims }), { ...CONTEXT, arm: 'minus-qa' });
    expect(noQa?.record.planStatus).toBe('approved');
    expect(noQa?.record.voteIterations).toBe(2);
    expect(noQa?.record.qaIterations).toBe(UNMEASURED);
    // With the vote stubbed and nothing said of the plan, nothing is claimed for it.
    const silent = readOutcome(written({ arm: 'minus-vote', planStatus: 'nonsense' }), {
      ...CONTEXT,
      arm: 'minus-vote',
    });
    expect(silent?.record.planStatus).toBe(UNMEASURED);
  });

  it('does not let a child say the vote was stubbed in an arm that holds one', () => {
    const out = readOutcome(written({ planStatus: 'stubbed', voteIterations: 1 }), CONTEXT);
    expect(out?.record.planStatus).toBe(UNMEASURED);
    expect(out?.record.voteIterations).toBe(1);
  });

  it('holds what a child says of the plan to what its arm could have done', () => {
    const ctx = { ...CONTEXT, arm: 'minus-vote' } as const;
    const said = (planStatus: string) =>
      readOutcome(written({ arm: 'minus-vote', planStatus }), ctx)?.record.planStatus;
    // An empty plan is the planner's own report, and the planner is real in this arm.
    expect(said('empty')).toBe('empty');
    // A stub that always approves cannot have rejected a plan or missed a quorum.
    expect(said('unapproved')).toBe(UNMEASURED);
    expect(said('no_quorum')).toBe(UNMEASURED);
    expect(said('stubbed')).toBe('stubbed');
    expect(said('approved')).toBe('stubbed');
  });

  it('refuses a write scope that is not two counts, and keeps nothing else of one', () => {
    const text = written();
    for (const bad of [
      { paths: -1, leftOut: 0 },
      { paths: 1, leftOut: Number.NaN },
      { paths: 1e308, leftOut: 0 },
      { paths: 1 },
    ]) {
      expect(() => readOutcome(text, { ...CONTEXT, writeScope: bad as never })).toThrow(/two counts/);
    }
    const extra = readOutcome(text, { ...CONTEXT, writeScope: { paths: 1, leftOut: 0, more: 'x' } as never });
    expect(extra?.record.writeScope).toEqual({ paths: 1, leftOut: 0 });
  });

  it('refuses to read an outcome for an arm it does not know', () => {
    for (const arm of ['constructor', '__proto__', 'toString', 'nope', '']) {
      const text = written({ arm, planStatus: 'approved', voteIterations: 7 });
      expect(() => readOutcome(text, { ...CONTEXT, arm: arm as 'full' }), arm).toThrow(/does not know/);
    }
  });

  it('will not read an outcome of a one-task arm unless the parent says what it was given', () => {
    const text = written({ arm: 'single-shot' });
    expect(() => readOutcome(text, { ...CONTEXT, arm: 'single-shot' })).toThrow(/without its write scope/);
    const out = readOutcome(text, { ...CONTEXT, arm: 'single-shot', writeScope: { paths: 1, leftOut: 0 } });
    expect(out?.record.stubbed).toEqual(['research', 'plan', 'vote', 'decompose', 'qaReview']);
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

  it("accepts the child's own prepare and pipeline failures", () => {
    for (const stage of ['prepare', 'pipeline'] as const) {
      const out = readOutcome(
        written({ errorStage: stage, pipelineThrew: true, patchStatus: 'error' }),
        CONTEXT,
      );
      expect(out?.record.errorStage).toBe(stage);
    }
  });

  it('keeps the reported size of a patch dropped as oversize, and the base commit when well formed', () => {
    const out = readOutcome(
      written({ patchStatus: 'oversize', patchBytes: 5_000_000, baseSha: BASE }),
      CONTEXT,
    );
    expect(out?.record.patchBytes).toBe(5_000_000);
    expect(out?.record.baseSha).toBe(BASE);
    expect(readOutcome(written({ baseSha: 'main' }), CONTEXT)?.record.baseSha).toBe(UNMEASURED);
    expect(readOutcome(written({ warningCount: 'lots' }), CONTEXT)?.record.warningCount).toBe(0);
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
    ['a timeout only the parent can declare', written({ errorStage: 'timeout', pipelineThrew: true })],
    ['a refusal only the parent can declare', written({ errorStage: 'refused', pipelineThrew: true })],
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
  };

  afterEach(() => {
    // Assigning a new object does not reach the real environment, so each name is put back.
    for (const name of Object.keys(process.env)) {
      if (!(name in saved)) delete process.env[name];
    }
    Object.assign(process.env, saved);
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
      NEXUS_DISABLED_CLIS: '',
    });
  });

  it.each(['http://user:secret@proxy.example:8080', 'http://user@proxy.example', 'user:secret@proxy'])(
    'refuses a proxy address that carries a login: %s',
    (address) => {
      const saved = process.env['HTTPS_PROXY'];
      process.env['HTTPS_PROXY'] = address;
      try {
        expect(() => childEnv(DIRS, ['HTTPS_PROXY'])).toThrow(/user name or password/);
      } finally {
        if (saved === undefined) delete process.env['HTTPS_PROXY'];
        else process.env['HTTPS_PROXY'] = saved;
      }
    },
  );

  it.each(['ALL_PROXY', 'http_proxy', 'ftp_proxy'])('checks %s for a login too', (name) => {
    process.env[name] = 'http://user@proxy.example';
    try {
      expect(() => childEnv(DIRS, [name])).toThrow(/user name or password/);
    } finally {
      delete process.env[name];
    }
  });

  it('passes a proxy address without a login', () => {
    const saved = process.env['HTTPS_PROXY'];
    process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
    try {
      expect(childEnv(DIRS, ['HTTPS_PROXY'])['HTTPS_PROXY']).toBe('http://proxy.example:8080');
    } finally {
      if (saved === undefined) delete process.env['HTTPS_PROXY'];
      else process.env['HTTPS_PROXY'] = saved;
    }
  });

  it('keeps only absolute entries of PATH', () => {
    process.env['PATH'] = '/usr/bin::.:node_modules/.bin:/bin';
    expect(childEnv(DIRS, ['PATH'])['PATH']).toBe('/usr/bin:/bin');
  });

  it.each([
    'HOME',
    'GH_TOKEN',
    'GH_HOST',
    'GITHUB_TOKEN',
    'GITLAB_TOKEN',
    'SSH_AUTH_SOCK',
    'NPM_TOKEN',
    'NODE_AUTH_TOKEN',
    'npm_config_userconfig',
    'NODE_OPTIONS',
    'GIT_SSH_COMMAND',
    'LD_PRELOAD',
    'DYLD_INSERT_LIBRARIES',
    'BASH_ENV',
    'XDG_CONFIG_HOME',
    'PYTHONSTARTUP',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'NEXUS_ALLOW_SIMULATE',
    'NEXUS_DATA_DIR',
    'OPENROUTER_API_KEY',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GOOGLE_AI_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'HF_TOKEN',
    'OPENAI_BASE_URL',
    'ANTHROPIC_BASE_URL',
    'OPENAI_API_BASE',
    'OPENROUTER_SITE',
    'AWS_ACCESS_KEY_ID',
    'CLAUDE_CODE_USE_BEDROCK',
    'GOOGLE_APPLICATION_CREDENTIALS',
  ])('refuses to pass %s', (name) => {
    expect(() => childEnv(DIRS, [name])).toThrow(/may not be passed/);
  });
});

describe('switching CLI slots off', () => {
  const DIRS = { data: '/run/data', tmp: '/run/tmp', home: '/run/home' };

  it('sets the list for the child in slot order, without repeats', () => {
    expect(childEnv(DIRS, [], ['opencode', 'gemini', 'opencode'])['NEXUS_DISABLED_CLIS']).toBe(
      'gemini,opencode',
    );
  });

  it('sets an empty list when nothing is switched off, so an inherited value cannot apply', () => {
    expect(childEnv(DIRS, [])['NEXUS_DISABLED_CLIS']).toBe('');
  });

  it.each(['Gemini', 'agy', 'antigravity', 'open code', ''])('refuses the unknown slot %j', (name) => {
    expect(() => checkedDisabledClis([name])).toThrow(/unknown CLI slot/);
  });

  it('refuses a name with a space around it', () => {
    expect(() => checkedDisabledClis([' gemini'])).toThrow(/unknown CLI slot/);
  });

  it('allows all slots but one to be switched off', () => {
    expect(checkedDisabledClis(['gemini', 'codex', 'opencode'])).toEqual(['gemini', 'codex', 'opencode']);
  });

  it('refuses to switch every slot off', () => {
    expect(() => checkedDisabledClis([...CLI_SLOTS])).toThrow(/every CLI slot/);
  });

  it('takes nothing as nothing', () => {
    expect(checkedDisabledClis(undefined)).toEqual([]);
  });
});

describe('topLevelWritePaths', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ablation-top-level-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('takes plain files and directories, and counts every other name as left out', () => {
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, '.git'));
    writeFileSync(join(dir, 'README.md'), 'x');
    symlinkSync('/etc', join(dir, 'to-dir'));
    symlinkSync(join(dir, 'README.md'), join(dir, 'to-file'));
    symlinkSync(join(dir, 'gone'), join(dir, 'dangling'));
    expect(topLevelWritePaths(dir)).toEqual({
      paths: ['README.md', 'src'],
      scope: { paths: 2, leftOut: 4 },
      more: false,
    });
  });

  it('leaves out a name that is not text, so that every name read is accounted for', () => {
    writeFileSync(join(dir, 'ok'), 'x');
    writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xff])]), 'x');
    writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xfe])]), 'x');
    writeFileSync(Buffer.concat([Buffer.from(`${dir}/a`), Buffer.from([0xc0, 0x80])]), 'x');
    writeFileSync(join(dir, '\ufffd'), 'x');
    const listed = topLevelWritePaths(dir);
    // A real replacement character is a name like any other; the three that only decode to one are not taken.
    expect(listed.paths).toEqual(['ok', '\ufffd']);
    expect(listed.scope).toEqual({ paths: 2, leftOut: 3 });
  });

  it('gives no path for an empty checkout', () => {
    expect(topLevelWritePaths(dir)).toEqual({ paths: [], scope: { paths: 0, leftOut: 0 }, more: false });
  });

  it('does not list a checkout with more names than the limit', () => {
    for (let n = 0; n <= MAX_TOP_LEVEL_NAMES; n += 1) writeFileSync(join(dir, `f${String(n)}`), '');
    expect(topLevelWritePaths(dir)).toEqual({
      paths: [],
      scope: { paths: 0, leftOut: MAX_TOP_LEVEL_NAMES },
      more: true,
    });
    rmSync(join(dir, 'f0'));
    const atLimit = topLevelWritePaths(dir);
    expect(atLimit.more).toBe(false);
    expect(atLimit.paths).toHaveLength(MAX_TOP_LEVEL_NAMES);
  });
});

describe('findAgentFiles', () => {
  it('tells settings that can run code from instruction files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ablation-agent-files-'));
    try {
      mkdirSync(join(dir, '.claude'));
      writeFileSync(join(dir, '.mcp.json'), '{}');
      writeFileSync(join(dir, 'AGENTS.md'), 'x');
      writeFileSync(join(dir, 'opencode.json'), '{}');
      writeFileSync(join(dir, '.env'), 'x');
      expect(findAgentFiles(dir)).toEqual({
        settings: ['.claude', '.mcp.json', 'opencode.json', '.env'],
        instructions: ['AGENTS.md'],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['nexus-agents.yaml', 'nexus-agents.yml', '.nexus-agents'])('counts %s as settings', (name) => {
    const dir = mkdtempSync(join(tmpdir(), 'ablation-agent-files-'));
    try {
      writeFileSync(join(dir, name), 'x');
      expect(findAgentFiles(dir).settings).toEqual([name]);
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

  /** Writes a stand-in child script. `body` sees `job`, `fs`, and `write(value)` for the outcome pipe. */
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
        'const write = (value, token = job.token) =>',
        '  fs.writeSync(3, JSON.stringify({ token, outcome: JSON.stringify(value) }));',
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

  it('refuses an arm it does not know before anything is cloned or started', async () => {
    let cloned = 0;
    const run = runner({
      clone: (...args) => {
        cloned += 1;
        return cloneWith()(...args);
      },
    });
    for (const arm of ['nope', 'constructor', '__proto__', '../x', '']) {
      await expect(run({ instance: INSTANCE, arm: arm as 'full' }), arm).rejects.toThrow(
        /arm this runner does not know/,
      );
    }
    expect(cloned).toBe(0);
  });

  describe('one-task arms', () => {
    /** A child that reports what it was sent and claims what a one-task arm could not have done. */
    const CLAIMS = `
      fs.writeFileSync(${JSON.stringify('SEEN')}.replace('SEEN', process.env.SEEN_FILE ?? '/dev/null'), JSON.stringify({ job }));
      write({
        prediction: { instance_id: job.instanceId, model_name_or_path: 'x', model_patch: 'diff\\n' },
        record: { instanceId: job.instanceId, arm: job.arm, patchStatus: 'changes', baseSha: job.baseCommit,
          pipelineThrew: false, errorStage: 'none', planStatus: 'approved', voteIterations: 2, qaIterations: 3,
          taskCounts: { pending: 0, in_progress: 0, review: 0, done: 5, rejected: 0 },
          writeScope: { paths: 999, leftOut: 0 }, stubbed: [] },
      });`;

    function seen<T>(run: () => Promise<T>): Promise<{ out: T; job: Record<string, unknown> | undefined }> {
      const seenFile = join(root, `seen-${String(childCount)}-${String(Date.now())}.json`);
      process.env['SEEN_FILE'] = seenFile;
      return run()
        .then((out) => ({
          out,
          job: existsSync(seenFile)
            ? (JSON.parse(readFileSync(seenFile, 'utf8')) as { job: Record<string, unknown> }).job
            : undefined,
        }))
        .finally(() => {
          delete process.env['SEEN_FILE'];
        });
    }

    it('gives the one task the top-level names of the checkout, and records how many', async () => {
      const clone = vi.fn<CloneInstance>((_checkout, parent) => {
        checkout = join(parent ?? root, 'repo');
        mkdirSync(checkout);
        mkdirSync(join(checkout, 'src'));
        mkdirSync(join(checkout, '.git'));
        mkdirSync(join(checkout, '.github'));
        writeFileSync(join(checkout, 'README.md'), 'x');
        symlinkSync('/etc', join(checkout, 'linked'));
        return Promise.resolve({
          directory: checkout,
          dispose: () => {
            rmSync(checkout, { recursive: true, force: true });
            return Promise.resolve();
          },
        });
      });
      const run = runner({ clone, childEntry: child(CLAIMS) });
      const { out, job } = await seen(() => run({ instance: INSTANCE, arm: 'single-shot' }));
      expect(job?.['writePaths']).toEqual(['README.md', 'src']);
      expect(job?.['arm']).toBe('single-shot');
      // Two paths given; .git, .github and the link left out.
      expect(out.record.writeScope).toEqual({ paths: 2, leftOut: 3 });
      expect(out.record.arm).toBe('single-shot');
      expect(out.record.stubbed).toEqual(['research', 'plan', 'vote', 'decompose', 'qaReview']);
      // What the child claimed for stages this arm stubbed is not taken.
      expect(out.record.planStatus).toBe('stubbed');
      expect(out.record.voteIterations).toBe(UNMEASURED);
      expect(out.record.qaIterations).toBe(UNMEASURED);
      expect(out.record.taskCounts).toBe(UNMEASURED);
      expect(out.prediction.model_name_or_path).toBe('nexus-agents+single-shot');
    });

    it('takes the task count of an arm with decompose stubbed only when it is one task', async () => {
      const ONE = CLAIMS.replace('done: 5', 'done: 1');
      const run = runner({ clone: cloneWith(['a.py']), childEntry: child(ONE) });
      const out = await run({ instance: INSTANCE, arm: 'worker-verifier' });
      expect(out.record.taskCounts).toEqual({ pending: 0, in_progress: 0, review: 0, done: 1, rejected: 0 });
      // The review is real in this arm, so its rounds are the child's to report.
      expect(out.record.qaIterations).toBe(3);
      expect(out.record.voteIterations).toBe(UNMEASURED);
    });

    it('refuses, without starting a child, a checkout with nothing the task may write', async () => {
      const clone = vi.fn<CloneInstance>((_checkout, parent) => {
        checkout = join(parent ?? root, 'repo');
        mkdirSync(checkout);
        mkdirSync(join(checkout, '.git'));
        return Promise.resolve({
          directory: checkout,
          dispose: () => Promise.resolve(rmSync(checkout, { recursive: true, force: true })),
        });
      });
      const run = runner({ clone, childEntry: child(CLAIMS) });
      const { out, job } = await seen(() => run({ instance: INSTANCE, arm: 'single-shot' }));
      expect(job).toBeUndefined();
      expect(out.record.errorStage).toBe('refused');
      expect(out.record.refusedFor).toBe('no_write_path');
      expect(out.record.pipelineThrew).toBe(true);
      expect(out.record.writeScope).toEqual({ paths: 0, leftOut: 1 });
      expect(out.prediction.model_patch).toBe('');
      expect(readdirSync(workRoot)).toEqual([]);
    });

    it('refuses a checkout with more names than a task may be given, instead of cutting the list', async () => {
      const many = Array.from({ length: MAX_WRITE_PATHS + 1 }, (_, n) => `f${String(n)}.py`);
      const run = runner({ clone: cloneWith(many), childEntry: child(CLAIMS) });
      const { out, job } = await seen(() => run({ instance: INSTANCE, arm: 'minus-decompose' }));
      expect(job).toBeUndefined();
      expect(out.record.errorStage).toBe('refused');
      expect(out.record.refusedFor).toBe('too_many_write_paths');
      expect(out.record.writeScope).toEqual({ paths: MAX_WRITE_PATHS + 1, leftOut: 0 });
    });

    it('runs a checkout with exactly as many names as a task may be given', async () => {
      const most = Array.from({ length: MAX_WRITE_PATHS }, (_, n) => `f${String(n)}.py`);
      const run = runner({ clone: cloneWith(most), childEntry: child(CLAIMS) });
      const { out, job } = await seen(() => run({ instance: INSTANCE, arm: 'single-shot' }));
      expect((job?.['writePaths'] as unknown[]).length).toBe(MAX_WRITE_PATHS);
      expect(out.record.errorStage).toBe('none');
      expect(out.record.refusedFor).toBe(UNMEASURED);
      expect(out.record.writeScope).toEqual({ paths: MAX_WRITE_PATHS, leftOut: 0 });
    });

    it('keeps the write scope when the run is refused for agent settings', async () => {
      const run = runner({ clone: cloneWith(['a.py', '.mcp.json']), childEntry: child(CLAIMS) });
      const { out, job } = await seen(() => run({ instance: INSTANCE, arm: 'single-shot' }));
      expect(job).toBeUndefined();
      expect(out.record.refusedFor).toBe('agent_settings');
      expect(out.record.writeScope).toEqual({ paths: 2, leftOut: 0 });
    });

    it('keeps the write scope when the child times out', async () => {
      const run = runner({
        clone: cloneWith(['a.py']),
        childEntry: child('await new Promise(() => setInterval(() => {}, 1000));'),
        timeoutMs: 300,
      });
      const out = await run({ instance: INSTANCE, arm: 'worker-verifier' });
      expect(out.record.errorStage).toBe('timeout');
      expect(out.record.refusedFor).toBe(UNMEASURED);
      expect(out.record.writeScope).toEqual({ paths: 1, leftOut: 0 });
    });

    it('takes no count of tasks that is not one task, none included', async () => {
      const NONE = CLAIMS.replace('done: 5', 'done: 0');
      const run = runner({ clone: cloneWith(['a.py']), childEntry: child(NONE) });
      expect((await run({ instance: INSTANCE, arm: 'minus-decompose' })).record.taskCounts).toBe(UNMEASURED);
    });

    it('sends no write paths, and records no write scope, for an arm that is not a one-task arm', async () => {
      const run = runner({ clone: cloneWith(['a.py']), childEntry: child(CLAIMS) });
      const { out, job } = await seen(() => run({ instance: INSTANCE, arm: 'full' }));
      expect(job !== undefined && 'writePaths' in job).toBe(false);
      expect(out.record.writeScope).toBe(UNMEASURED);
      expect(out.record.taskCounts).toEqual({ pending: 0, in_progress: 0, review: 0, done: 5, rejected: 0 });
    });
  });

  it('refuses an unknown CLI slot when it is built, before any run', () => {
    expect(() => runner({ disabledClis: ['agy'] })).toThrow(/unknown CLI slot/);
  });

  it('switches the listed slots off for the child and records them', async () => {
    const seenFile = join(root, 'seen.json');
    process.env['SEEN_FILE'] = seenFile;
    let out;
    try {
      out = await runner({ disabledClis: ['opencode', 'gemini'] })({ instance: INSTANCE, arm: 'full' });
    } finally {
      delete process.env['SEEN_FILE'];
    }
    const seen = JSON.parse(readFileSync(seenFile, 'utf8')) as { env: Record<string, string> };
    expect(seen.env['NEXUS_DISABLED_CLIS']).toBe('gemini,opencode');
    expect(out.record.disabledClis).toEqual(['gemini', 'opencode']);
  });

  it('records that no slot was switched off', async () => {
    const out = await runner()({ instance: INSTANCE, arm: 'full' });
    expect(out.record.disabledClis).toEqual([]);
  });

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
    const { token, ...job } = seen.job as { token: string };
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    expect(out.record.passedEnv).toEqual(['PATH', 'SEEN_FILE']);
    expect(out.record.homeSupplied).toBe(false);
    expect(job).toEqual({
      instanceId: ID,
      repo: 'django/django',
      baseCommit: BASE,
      problemStatement: 'It crashes.',
      arm: 'minus-vote',
      options: { maxQaIterations: 2 },
    });
    expect(JSON.stringify(job)).not.toContain('SECRET');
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
    ['writes more than the limit', `fs.writeSync(3, "x".repeat(${String(7 * MAX_PATCH_BYTES)}));`],
    ['writes an outcome with the wrong token', 'BADTOKEN'],
    [
      'writes an outcome without the wrapper',
      'fs.writeSync(3, JSON.stringify({ prediction: {}, record: {} }));',
    ],
  ])('rejects as a harness fault, with no outcome, when the child %s', async (_name, body) => {
    const script = body
      .replace('GOOD', GOOD)
      .replace('BADTOKEN', GOOD.replace(/\}\);\s*$/, '}, "0".repeat(48));'))
      .replace('OTHER', GOOD.replace('instanceId: job.instanceId, arm', "instanceId: 'x', arm"));
    const run = runner({ childEntry: child(script) });
    await expect(run({ instance: INSTANCE, arm: 'minus-qa' })).rejects.toBeInstanceOf(HarnessFaultError);
    expect(readdirSync(workRoot)).toEqual([]);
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
    expect(out.record.agentFiles).toEqual([]);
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
    const logDir = join(root, 'logs', 'nested');
    const body = `process.stderr.write('hello from the child');\n${GOOD}`;
    await runner({ childEntry: child(body), logDir, now: () => 1234 })({ instance: INSTANCE, arm: 'full' });
    const logs = readdirSync(logDir);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^django__django-1-full-1234-\d+\.log$/);
    expect(readFileSync(join(logDir, logs[0] ?? ''), 'utf8')).toBe('hello from the child');
  });

  it('does not wait for something the child left holding its error output', async () => {
    const body = `
      const { spawn } = await import('node:child_process');
      spawn('sleep', ['30'], { stdio: ['ignore', 'ignore', 'inherit'], detached: true }).unref();
      ${GOOD}
      process.exit(0);`;
    const started = Date.now();
    const out = await runner({ childEntry: child(body), logDir: join(root, 'logs'), timeoutMs: 20000 })({
      instance: INSTANCE,
      arm: 'full',
    });
    expect(Date.now() - started).toBeLessThan(8000);
    expect(out.record.errorStage).toBe('none');
    expect(out.prediction.model_patch).toBe('diff\n');
  });

  it('accepts a full-size patch of characters that JSON writes long', async () => {
    const body = GOOD.replace(
      "model_patch: 'diff\\n'",
      `model_patch: "\\u0001".repeat(${String(400 * 1024)})`,
    );
    const out = await runner({ childEntry: child(body) })({ instance: INSTANCE, arm: 'full' });
    expect(out.record.patchBytes).toBe(400 * 1024);
  });

  it('ignores an outcome file planted beside the checkout', async () => {
    const body = `
      fs.mkdirSync('../out', { recursive: true });
      fs.writeFileSync('../out/outcome.json', JSON.stringify({ forged: true }));
      ${GOOD}`;
    const out = await runner({ childEntry: child(body) })({ instance: INSTANCE, arm: 'full' });
    expect(out.prediction.model_patch).toBe('diff\n');
  });

  it('does not give the outcome pipe to programs the child starts', async () => {
    const probe = 'try { require("fs").writeSync(3, "forged"); process.exit(0); } catch { process.exit(7); }';
    const body = `
      const { spawnSync } = await import('node:child_process');
      const probe = spawnSync(process.execPath, ['-e', ${JSON.stringify(probe)}]);
      if (probe.status !== 7) process.exit(9);
      ${GOOD}`;
    const out = await runner({ childEntry: child(body) })({ instance: INSTANCE, arm: 'full' });
    expect(out.record.errorStage).toBe('none');
  });

  describe('a home directory named by the caller', () => {
    it('is used, recorded, and left in place', async () => {
      const home = join(root, 'run-home');
      mkdirSync(home);
      writeFileSync(join(home, 'login'), 'x');
      const seenFile = join(root, 'seen.json');
      process.env['SEEN_FILE'] = seenFile;
      let out;
      try {
        out = await runner({ home, isolation: 'dedicated-user' })({ instance: INSTANCE, arm: 'full' });
      } finally {
        delete process.env['SEEN_FILE'];
      }
      const seen = JSON.parse(readFileSync(seenFile, 'utf8')) as { env: Record<string, string> };
      expect(seen.env['HOME']).toBe(home);
      expect(out.record.homeSupplied).toBe(true);
      expect(out.record.isolation).toBe('dedicated-user');
      expect(existsSync(join(home, 'login'))).toBe(true);
    });

    it.each([
      '.docker/config.json',
      '.kube',
      '.config/gcloud',
      '.gnupg',
      '.password-store',
      '.aws',
      '.npmrc',
    ])('is refused when it holds %s', async (name) => {
      const home = join(root, 'run-home');
      mkdirSync(join(home, name), { recursive: true });
      for (const isolation of ['container', 'vm', 'dedicated-user'] as const) {
        await expect(runner({ home, isolation })({ instance: INSTANCE, arm: 'full' })).rejects.toThrow(
          /push access/,
        );
      }
    });

    it('is refused when it holds push access, unless that exposure is accepted by name', async () => {
      const home = join(root, 'run-home');
      mkdirSync(join(home, '.ssh'), { recursive: true });
      await expect(runner({ home })({ instance: INSTANCE, arm: 'full' })).rejects.toThrow(
        /push access: \.ssh/,
      );
      const out = await runner({ home, isolation: 'login-exposure-accepted' })({
        instance: INSTANCE,
        arm: 'full',
      });
      expect(out.record.isolation).toBe('login-exposure-accepted');
    });

    it("is refused when it is the operator's own", async () => {
      const home = join(root, 'operator');
      mkdirSync(home);
      const saved = process.env['HOME'];
      process.env['HOME'] = home;
      try {
        await expect(
          runner({ home, isolation: 'dedicated-user' })({ instance: INSTANCE, arm: 'full' }),
        ).rejects.toThrow(/operator's own/);
        // In a container the home is the one made for the run.
        const out = await runner({ home, isolation: 'container' })({ instance: INSTANCE, arm: 'full' });
        expect(out.record.homeSupplied).toBe(true);
        const inVm = await runner({ home, isolation: 'vm' })({ instance: INSTANCE, arm: 'full' });
        expect(inVm.record.isolation).toBe('vm');
        mkdirSync(join(home, '.ssh'));
        await expect(runner({ home, isolation: 'vm' })({ instance: INSTANCE, arm: 'full' })).rejects.toThrow(
          /push access: \.ssh/,
        );
        await expect(
          runner({ home, isolation: 'container' })({ instance: INSTANCE, arm: 'full' }),
        ).rejects.toThrow(/push access: \.ssh/);
      } finally {
        process.env['HOME'] = saved;
      }
    });

    it('is refused when it does not exist, whatever the isolation', async () => {
      const home = join(root, 'no-such-home');
      for (const isolation of ['container', 'vm', 'login-exposure-accepted'] as const) {
        await expect(runner({ home, isolation })({ instance: INSTANCE, arm: 'full' })).rejects.toThrow(
          /ENOENT/,
        );
      }
    });
  });

  it('reports an unusable work root as a fault of the harness, not as a result', async () => {
    const run = runner({
      clone: () => Promise.reject(new WorkRootError('work root must not be inside a git repository')),
    });
    await expect(run({ instance: INSTANCE, arm: 'full' })).rejects.toBeInstanceOf(HarnessFaultError);
    expect(readdirSync(workRoot)).toEqual([]);
  });

  it('hands the cancel signal to the clone, and a cancelled clone is not a result', async () => {
    const stop = new AbortController();
    const clone = vi.fn<CloneInstance>(() => {
      stop.abort();
      return Promise.reject(new Error('git clone was cancelled'));
    });
    await expect(runner({ clone })({ instance: INSTANCE, arm: 'full', signal: stop.signal })).rejects.toThrow(
      /the run was cancelled/,
    );
    expect(clone.mock.calls[0]?.[2]).toBe(stop.signal);
    expect(readdirSync(workRoot)).toEqual([]);
  });

  describe('the log of a run', () => {
    it('is recorded as kept when it was written', async () => {
      const logDir = join(root, 'logs');
      const out = await runner({ logDir, childEntry: child(`process.stderr.write("noted\\n"); ${GOOD}`) })({
        instance: INSTANCE,
        arm: 'full',
      });
      expect(out.record.logKept).toBe(true);
      const [name = ''] = readdirSync(logDir);
      expect(readFileSync(join(logDir, name), 'utf8')).toBe('noted\n');
    });

    it('is recorded as not kept when it could not be written, and the run still counts', async () => {
      const logDir = join(root, 'logs');
      mkdirSync(logDir);
      const out = await runner({
        // The directory goes away before the child starts, so the file cannot be made.
        logDir,
        clone: vi.fn<CloneInstance>((_checkout, parent) => {
          rmSync(logDir, { recursive: true });
          writeFileSync(logDir, 'not a directory');
          const directory = join(parent ?? root, 'repo');
          mkdirSync(directory);
          return Promise.resolve({ directory, dispose: () => Promise.resolve() });
        }),
      })({ instance: INSTANCE, arm: 'full' });
      expect(out.record.errorStage).toBe('none');
      expect(out.record.logKept).toBe(false);
    });

    it('is recorded for a run that reached its time limit', async () => {
      const logDir = join(root, 'logs');
      const out = await runner({
        logDir,
        timeoutMs: 300,
        childEntry: child('process.stderr.write("still going\\n"); setTimeout(() => {}, 60000);'),
      })({ instance: INSTANCE, arm: 'full' });
      expect(out.record.errorStage).toBe('timeout');
      expect(out.record.logKept).toBe(true);
    });

    it('is unmeasured when no log directory was named', async () => {
      const out = await runner()({ instance: INSTANCE, arm: 'full' });
      expect(out.record.logKept).toBe(UNMEASURED);
    });
  });

  it('records a failed clone as a failed prepare and starts no child', async () => {
    const run = runner({
      clone: () => Promise.reject(new Error('clone failed')),
      childEntry: join(root, 'missing.mjs'),
      disabledClis: ['opencode'],
    });
    const out = await run({ instance: INSTANCE, arm: 'minus-research' });
    expect(out.record.errorStage).toBe('prepare');
    expect(out.record.stubbed).toEqual(['research']);
    expect(out.record.isolation).toBe('container');
    expect(out.record.disabledClis).toEqual(['opencode']);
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

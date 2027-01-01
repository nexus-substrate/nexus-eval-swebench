import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { BatchInput } from './ablation-batch.js';
import {
  ABLATION_HELP,
  type AblationCliDeps,
  inContainer,
  inVm,
  parseAblationArgs,
  parseInstances,
  realPathOf,
  runAblationCli,
} from './ablation-cli.js';

const SHA = 'a'.repeat(40);
const row = (id: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    instance_id: id,
    repo: 'owner/name',
    base_commit: SHA,
    problem_statement: `fix ${id}`,
    ...extra,
  });
const FILE = [row('one-1'), row('two-2')].join('\n') + '\n';
const BASE = ['--instances', 'in.jsonl', '--arms', 'full,minus-qa', '--out', '/o', '--work-root', '/w'];
const ARGS = [...BASE, '--isolation', 'container'];

interface Seen {
  readonly mirrors: (string | undefined)[];
  readonly runnerConfigs: unknown[];
  readonly batches: BatchInput[];
  output: string;
}

function deps(over: Partial<AblationCliDeps> = {}): { deps: AblationCliDeps; seen: Seen } {
  const seen: Seen = { mirrors: [], runnerConfigs: [], batches: [], output: '' };
  const runOne: BatchInput['runOne'] = () => Promise.reject(new Error('a stand-in runner was called'));
  return {
    seen,
    deps: {
      readFile: () => FILE,
      inContainer: () => true,
      inVm: () => true,
      sshAgent: () => false,
      realPath: (path) => path,
      assertHome: () => Promise.resolve(),
      assertWorkRoot: () => Promise.resolve(),
      exists: () => true,
      createRunner: (config, mirror) => {
        seen.mirrors.push(mirror);
        seen.runnerConfigs.push(config);
        return runOne;
      },
      runBatch: (input) => {
        seen.batches.push(input);
        return Promise.resolve({
          ran: 4,
          skipped: 0,
          cancelled: false,
          outcomesSha256: 'f'.repeat(64),
          outcomesTampered: false,
        });
      },
      write: (text) => {
        seen.output += text;
      },
      ...over,
    },
  };
}

describe('parseInstances', () => {
  it.each(['patch', 'test_patch', 'hints_text', 'FAIL_TO_PASS', 'fail_to_pass', 'fix_patch', 'meta'])(
    'refuses a row that carries %s, even when empty',
    (name) => {
      expect(() => parseInstances(row('one-1', { [name]: '' }))).toThrow(
        new RegExp(`line 1: carries ${name}; a row may hold only instance_id`),
      );
    },
  );

  it('allows the version, the creation date and the setup commit', () => {
    const extra = { version: '1.2', created_at: '2026-01-01', environment_setup_commit: SHA };
    expect(parseInstances(row('one-1', extra))).toHaveLength(1);
  });

  it('reads a file that starts with a byte order mark and other line ends', () => {
    expect(parseInstances(`\uFEFF${row('one-1', {})}\r\n`)).toHaveLength(1);
  });

  it('reads the four fields and sets no fix and no test patch', () => {
    const [one] = parseInstances(row('one-1'));
    expect(one).toEqual({
      instanceId: 'one-1',
      repo: 'owner/name',
      baseCommit: SHA,
      problemStatement: 'fix one-1',
      testPatch: '',
      patch: '',
    });
  });

  it('skips blank lines', () => {
    expect(parseInstances(`\n${row('one-1')}\n\n`)).toHaveLength(1);
  });

  it.each([
    ['text that is not JSON', 'not json', /line 1: not JSON/],
    ['a list', '[]', /line 1: not an object/],
    [
      'a missing field',
      JSON.stringify({ instance_id: 'x', repo: 'a/b', base_commit: SHA }),
      /problem_statement/,
    ],
    ['a field that is not text', row('x', { repo: 5 }), /repo is missing or not text/],
    ['an empty problem statement', row('x', { problem_statement: '' }), /problem_statement is missing/],
    ['a repository that is not owner/name', row('x', { repo: 'not a repo' }), /line 1: repo must look like/],
    ['a base commit that is not a full hash', row('x', { base_commit: 'HEAD' }), /line 1: base commit/],
    ['an instance id that is too long', row('x'.repeat(129)), /at most 128/],
    ['a repeated instance', `${row('x')}\n${row('x')}`, /line 2: x is listed twice/],
    ['an instance id that is a path', row('../x'), /instance id/i],
    ['no instance', '\n\n', /holds no instance/],
  ])('refuses %s', (_name, content, message) => {
    expect(() => parseInstances(content)).toThrow(message);
  });
});

describe('parseAblationArgs', () => {
  const parse = (args: string[]) => parseAblationArgs(args, () => FILE);

  it('builds the plan', () => {
    expect(
      parse([...ARGS, '--disable-cli', 'opencode, gemini', '--timeout-ms', '5000', '--quick']),
    ).toMatchObject({
      instancesFile: resolve('in.jsonl'),
      arms: ['full', 'minus-qa'],
      outDir: '/o',
      workRoot: '/w',
      isolation: 'container',
      disabledClis: ['opencode', 'gemini'],
      timeoutMs: 5000,
      quick: true,
      confirmed: false,
    });
  });

  it('makes relative paths full', () => {
    const plan = parse([
      ...['--instances', 'in.jsonl', '--arms', 'full', '--out', 'o', '--work-root', 'w'],
      ...['--isolation', 'container', '--home', 'h', '--log-dir', 'l'],
    ]);
    expect(plan).toMatchObject({
      outDir: resolve('o'),
      workRoot: resolve('w'),
      home: resolve('h'),
      logDir: resolve('l'),
    });
  });

  it('reads the instances file it was given', () => {
    const asked: string[] = [];
    parseAblationArgs(ARGS, (path) => {
      asked.push(path);
      return FILE;
    });
    expect(asked).toEqual([resolve('in.jsonl')]);
  });

  it('takes the one-task arms by name', () => {
    const plan = parse([
      ...ARGS.slice(0, 3),
      'full,single-shot,worker-verifier,minus-decompose',
      ...ARGS.slice(4),
    ]);
    expect(plan).toMatchObject({ arms: ['full', 'single-shot', 'worker-verifier', 'minus-decompose'] });
  });

  it('returns help when asked', () => {
    expect(parse(['--help'])).toBe('help');
  });

  it.each([
    ['no isolation', BASE, /--isolation is required/],
    ['an unknown isolation', [...BASE, '--isolation', 'none'], /unknown isolation/],
    ['an unknown arm', [...ARGS.slice(0, 3), 'full,minus-all', ...ARGS.slice(4)], /unknown arm "minus-all"/],
    ['a repeated arm', [...ARGS.slice(0, 3), 'full,full', ...ARGS.slice(4)], /listed twice/],
    ['no arms', [...ARGS.slice(0, 2), ...ARGS.slice(4)], /--arms is required/],
    ['no instances file', ARGS.slice(2), /--instances is required/],
    ['no work root', [...ARGS.slice(0, 6), ...ARGS.slice(8)], /--work-root is required/],
    ['no output directory', [...ARGS.slice(0, 4), ...ARGS.slice(6)], /--out is required/],
    ['a timeout of zero', [...ARGS, '--timeout-ms', '0'], /whole number above zero/],
    ['a timeout that is not a number', [...ARGS, '--timeout-ms', '1e3'], /whole number above zero/],
    ['a timeout longer than a timer takes', [...ARGS, '--timeout-ms', '2147483648'], /at most 2147483647/],
    ['an unknown flag', [...ARGS, '--pass-env', 'X'], /pass-env/],
    ['a stray word', [...ARGS, 'run'], /positional/i],
  ])('refuses %s', (_name, args, message) => {
    expect(() => parse(args)).toThrow(message);
  });
});

describe('runAblationCli', () => {
  it('prints the plan and starts nothing without the confirmation flag', async () => {
    const { deps: d, seen } = deps();
    expect(await runAblationCli(ARGS, d)).toBe(0);
    expect(seen.batches).toEqual([]);
    expect(seen.output).toContain('runs: 4, each one calls models');
    expect(seen.output).toContain('voters, in the arms that hold a vote: seven');
    expect(seen.output).toContain('approved by: nobody (pilot size)');
    expect(seen.output).toContain('Nothing was run');
  });

  it('runs the batch with the confirmation flag', async () => {
    const { deps: d, seen } = deps();
    expect(await runAblationCli([...ARGS, '--confirm-model-calls'], d)).toBe(0);
    expect(seen.batches).toHaveLength(1);
    expect(seen.batches[0]?.instances.map((one) => one.instanceId)).toEqual(['one-1', 'two-2']);
    expect(seen.batches[0]?.arms).toEqual(['full', 'minus-qa']);
    expect(seen.batches[0]?.outDir).toBe('/o');
    expect(seen.batches[0]?.approvedBy).toBeUndefined();
    expect(seen.output).toContain('ran 4, skipped 0');
  });

  it('hands the runner the isolation, home, slots and limits', async () => {
    const { deps: d, seen } = deps();
    await runAblationCli(
      [
        ...ARGS,
        '--home',
        '/h',
        '--disable-cli',
        'opencode',
        '--timeout-ms',
        '9',
        '--log-dir',
        '/l',
        '--quick',
      ],
      d,
    );
    expect(seen.runnerConfigs).toEqual([
      {
        workRoot: '/w',
        isolation: 'container',
        disabledClis: ['opencode'],
        stageSettings: { quickMode: true },
        home: '/h',
        timeoutMs: 9,
        logDir: '/l',
      },
    ]);
  });

  it('names no environment variables itself, so the runner keeps its default list', async () => {
    const { deps: d, seen } = deps();
    await runAblationCli(ARGS, d);
    expect(seen.runnerConfigs[0]).not.toHaveProperty('passEnv');
  });

  it('takes repositories from GitHub unless a mirror is named', async () => {
    const { deps: d, seen } = deps();
    await runAblationCli(ARGS, d);
    expect(seen.mirrors).toEqual([undefined]);
    expect(seen.output).toContain('repositories from: GitHub');
  });

  it('hands a named mirror to the runner, as a full path', async () => {
    const { deps: d, seen } = deps();
    await runAblationCli([...ARGS, '--mirror', '/m'], d);
    expect(seen.mirrors).toEqual(['/m']);
    expect(seen.output).toContain('repositories from: /m');
  });

  it('refuses a mirror that lacks a task, in a dry run too', async () => {
    const asked: string[] = [];
    const { deps: d, seen } = deps({
      exists: (path) => {
        asked.push(path);
        return !path.includes('owner/name/' + SHA) || asked.length > 1;
      },
    });
    await expect(runAblationCli([...ARGS, '--mirror', '/m'], d)).rejects.toThrow(/--mirror lacks one-1$/);
    expect(asked[0]).toBe(`/m/owner/name/${SHA}.git`);
    expect(seen.output).toBe('');
  });

  it.each([
    [['--mirror', '/w/m'], /--mirror must not be inside --work-root/],
    [['--mirror', '/h/m', '--home', '/h'], /--mirror must not be inside --home/],
    [['--mirror', '/m', '--work-root', '/m/w'], /--work-root must not be inside --mirror/],
  ])('refuses a mirror that overlaps where the agents work: %j', async (extra, message) => {
    const { deps: d } = deps();
    await expect(runAblationCli([...ARGS, ...extra], d)).rejects.toThrow(message);
  });

  it('prints the fingerprint of the outcomes file after a run', async () => {
    const { deps: d, seen } = deps();
    await runAblationCli([...ARGS, '--confirm-model-calls'], d);
    expect(seen.output).toContain(`outcomes sha256: ${'f'.repeat(64)}\n`);
  });

  it('ends with its own exit code and a plain warning when the outcomes file was changed during the run', async () => {
    const { deps: d, seen } = deps({
      runBatch: () =>
        Promise.resolve({
          ran: 4,
          skipped: 0,
          cancelled: false,
          outcomesSha256: 'f'.repeat(64),
          outcomesTampered: true,
        }),
    });
    expect(await runAblationCli([...ARGS, '--confirm-model-calls'], d)).toBe(4);
    expect(seen.output).toContain('WAS CHANGED DURING THE RUN');
  });

  it('hands an expected fingerprint to the batch', async () => {
    const { deps: d, seen } = deps();
    await runAblationCli([...ARGS, '--expect-outcomes-sha256', 'a'.repeat(64), '--confirm-model-calls'], d);
    expect(seen.batches[0]?.expectOutcomesSha256).toBe('a'.repeat(64));
  });

  it('expects no fingerprint unless one is given', async () => {
    const { deps: d, seen } = deps();
    await runAblationCli([...ARGS, '--confirm-model-calls'], d);
    expect(seen.batches[0]).not.toHaveProperty('expectOutcomesSha256');
  });

  it.each(['abc', 'A'.repeat(64), 'g'.repeat(64), 'a'.repeat(65)])(
    'refuses the fingerprint %j',
    async (value) => {
      const { deps: d } = deps();
      await expect(runAblationCli([...ARGS, '--expect-outcomes-sha256', value], d)).rejects.toThrow(
        /64 lowercase hex digits/,
      );
    },
  );

  it('passes the approval on', async () => {
    const { deps: d, seen } = deps();
    await runAblationCli([...ARGS, '--approved-by', 'William, 1 Jan', '--confirm-model-calls'], d);
    expect(seen.batches[0]?.approvedBy).toBe('William, 1 Jan');
  });

  it.each([[[]], [['--confirm-model-calls']]])(
    'refuses a stated container when no sign of one is found, before building a runner (%j)',
    async (extra) => {
      const { deps: d, seen } = deps({ inContainer: () => false });
      await expect(runAblationCli([...ARGS, ...extra], d)).rejects.toThrow(/no sign of a container/);
      expect(seen.runnerConfigs).toEqual([]);
      expect(seen.batches).toEqual([]);
      expect(seen.output).toBe('');
    },
  );

  it('refuses a batch above the pilot size without approval, in a dry run too', async () => {
    const four = ['a', 'b', 'c', 'd'].map((id) => row(id)).join('\n');
    const { deps: d, seen } = deps({ readFile: () => four });
    await expect(runAblationCli(ARGS, d)).rejects.toThrow(/needs approvedBy/);
    expect(seen.output).toBe('');
    expect(await runAblationCli([...ARGS, '--approved-by', 'William'], d)).toBe(0);
    expect(seen.output).toContain('approved by: William');
  });

  it('says three voters for a quick run', async () => {
    const { deps: d, seen } = deps();
    await runAblationCli([...ARGS, '--quick'], d);
    expect(seen.output).toContain('voters, in the arms that hold a vote: three');
  });

  it.each([
    ['the output inside the work root', ['--out', '/w/out'], /--out must not be inside --work-root/],
    ['the output being the work root', ['--out', '/w'], /--out must not be inside --work-root/],
    [
      'the logs inside the home',
      ['--home', '/h', '--log-dir', '/h/logs'],
      /--log-dir must not be inside --home/,
    ],
    [
      'the instances file inside the work root',
      ['--instances', '/w/in.jsonl'],
      /--instances must not be inside/,
    ],
    ['the home inside the work root', ['--home', '/w/home'], /must not be inside one another/],
    ['the work root inside the home', ['--home', '/w', '--work-root', '/w/x'], /one another/],
    [
      'the work root inside the output',
      ['--out', '/o', '--work-root', '/o/w'],
      /--work-root must not be inside --out/,
    ],
    [
      'the home inside the logs',
      ['--log-dir', '/l', '--home', '/l/h'],
      /--home must not be inside --log-dir/,
    ],
  ])('refuses %s, in a dry run too', async (_name, extra, message) => {
    const { deps: d, seen } = deps();
    await expect(runAblationCli([...ARGS, ...extra], d)).rejects.toThrow(message);
    expect(seen.output).toBe('');
  });

  it('allows a directory whose name only starts like the work root', async () => {
    const { deps: d } = deps();
    expect(await runAblationCli([...ARGS, '--out', '/w-out'], d)).toBe(0);
  });

  it('compares paths with links followed', async () => {
    const { deps: d } = deps({ realPath: (path) => (path === '/o' ? '/w/linked' : path) });
    await expect(runAblationCli(ARGS, d)).rejects.toThrow(/--out must not be inside --work-root/);
  });

  it('accepts the longest timeout a timer takes', async () => {
    const { deps: d, seen } = deps();
    await runAblationCli([...ARGS, '--timeout-ms', '2147483647'], d);
    expect(seen.runnerConfigs[0]).toMatchObject({ timeoutMs: 2147483647 });
  });

  it('checks the work root before printing, in a dry run too', async () => {
    const asked: string[] = [];
    const { deps: d, seen } = deps({
      assertWorkRoot: (workRoot) => {
        asked.push(workRoot);
        return Promise.reject(new Error('work root must not be inside a git repository'));
      },
    });
    await expect(runAblationCli(ARGS, d)).rejects.toThrow(/inside a git repository/);
    expect(asked).toEqual(['/w']);
    expect(seen.output).toBe('');
  });

  it('checks a named home before printing, in a dry run too', async () => {
    const asked: string[][] = [];
    const { deps: d, seen } = deps({
      assertHome: (home, isolation) => {
        asked.push([home, isolation]);
        return Promise.reject(new Error('the home directory for a run holds push access: .ssh'));
      },
    });
    await expect(runAblationCli([...ARGS, '--home', '/h'], d)).rejects.toThrow(/push access/);
    expect(asked).toEqual([['/h', 'container']]);
    expect(seen.output).toBe('');
  });

  it.each([[[]], [['--confirm-model-calls']]])(
    'refuses a stated virtual machine when no sign of one is found (%j)',
    async (extra) => {
      const { deps: d, seen } = deps({ inVm: () => false });
      await expect(runAblationCli([...BASE, '--isolation', 'vm', ...extra], d)).rejects.toThrow(
        /not a virtual machine set up for runs/,
      );
      expect(seen.runnerConfigs).toEqual([]);
      expect(seen.output).toBe('');
    },
  );

  it('runs in a virtual machine without asking about a container, and says so', async () => {
    const { deps: d, seen } = deps({ inContainer: () => false });
    expect(await runAblationCli([...BASE, '--isolation', 'vm', '--home', '/h'], d)).toBe(0);
    expect(seen.runnerConfigs[0]).toMatchObject({ isolation: 'vm', home: '/h' });
    expect(seen.output).toContain('isolation: vm');
  });

  it.each(['container', 'vm', 'dedicated-user', 'login-exposure-accepted'])(
    'refuses to start under %s while an SSH agent is reachable, in a dry run too',
    async (isolation) => {
      const { deps: d, seen } = deps({ sshAgent: () => true });
      await expect(runAblationCli([...BASE, '--isolation', isolation], d)).rejects.toThrow(
        /an SSH agent is reachable/,
      );
      expect(seen.runnerConfigs).toEqual([]);
      expect(seen.output).toBe('');
    },
  );

  it('does not ask about a virtual machine for a container', async () => {
    const { deps: d } = deps({ inVm: () => false });
    expect(await runAblationCli(ARGS, d)).toBe(0);
  });

  it('does not ask about a container for another isolation', async () => {
    const { deps: d } = deps({ inContainer: () => false });
    expect(await runAblationCli([...BASE, '--isolation', 'dedicated-user'], d)).toBe(0);
  });

  it('lets a setting the runner refuses stop a dry run too', async () => {
    const { deps: d, seen } = deps({
      createRunner: () => {
        throw new Error('unknown CLI slot "agy"');
      },
    });
    await expect(runAblationCli([...ARGS, '--disable-cli', 'agy'], d)).rejects.toThrow(/unknown CLI slot/);
    expect(seen.output).toBe('');
  });

  it('reports a cancelled batch with its own exit code', async () => {
    const { deps: d } = deps({
      runBatch: () =>
        Promise.resolve({
          ran: 1,
          skipped: 0,
          cancelled: true,
          outcomesSha256: 'f'.repeat(64),
          outcomesTampered: false,
        }),
    });
    expect(await runAblationCli([...ARGS, '--confirm-model-calls'], d)).toBe(130);
  });

  it('passes the stop signal to the batch', async () => {
    const signal = new AbortController().signal;
    const { deps: d, seen } = deps({ signal });
    await runAblationCli([...ARGS, '--confirm-model-calls'], d);
    expect(seen.batches[0]?.signal).toBe(signal);
  });

  it('prints help and starts nothing', async () => {
    const { deps: d, seen } = deps();
    expect(await runAblationCli(['--help'], d)).toBe(0);
    expect(seen.output).toBe(ABLATION_HELP);
    expect(seen.runnerConfigs).toEqual([]);
  });
});

describe('inContainer', () => {
  it.each(['/.dockerenv', '/run/.containerenv'])('takes %s as a sign', (marker) => {
    expect(inContainer((path) => path === marker, {})).toBe(true);
  });

  it('takes the Kubernetes variable as a sign', () => {
    expect(inContainer(() => false, { KUBERNETES_SERVICE_HOST: '10.0.0.1' })).toBe(true);
  });

  it('finds no sign otherwise', () => {
    expect(inContainer(() => false, { KUBERNETES_SERVICE_HOST: '' })).toBe(false);
  });
});

describe('realPathOf', () => {
  it('follows a link in the part that exists and keeps the rest', () => {
    const root = mkdtempSync(join(tmpdir(), 'ablation-cli-'));
    try {
      mkdirSync(join(root, 'real'));
      symlinkSync(join(root, 'real'), join(root, 'link'));
      expect(realPathOf(join(root, 'link', 'new', 'out'))).toBe(join(realPathOf(root), 'real', 'new', 'out'));
      expect(realPathOf('/')).toBe('/');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('inVm', () => {
  const cpu = (flags: string): string => `processor\t: 0\nflags\t\t: ${flags}\nbogomips\t: 1\n`;
  const marker = (path: string): boolean => path === '/etc/nexus-eval-vm';
  const none = (): boolean => false;

  it('takes the hypervisor flag as a sign, with the marker file', () => {
    expect(inVm(() => cpu('fpu vme hypervisor lahf_lm'), marker)).toBe(true);
  });

  it('takes the hypervisor entry as a sign, with the marker file', () => {
    expect(
      inVm(
        () => cpu('fpu vme'),
        (path) => marker(path) || path === '/sys/hypervisor/type',
      ),
    ).toBe(true);
  });

  it('refuses any virtual machine that has no marker file', () => {
    expect(inVm(() => cpu('fpu vme hypervisor lahf_lm'), none)).toBe(false);
    expect(
      inVm(
        () => cpu('fpu'),
        (path) => path === '/sys/hypervisor/type',
      ),
    ).toBe(false);
  });

  it('does not take a longer word for the flag', () => {
    expect(inVm(() => cpu('fpu nohypervisor hypervisors'), marker)).toBe(false);
  });

  it('finds no sign on a machine that only hosts virtual machines', () => {
    expect(inVm(() => cpu('fpu vme vmx svm'), marker)).toBe(false);
    expect(inVm(() => 'model name\t: hypervisor edition\n', marker)).toBe(false);
  });

  it('finds no sign when the processor list cannot be read', () => {
    const unreadable = (): string => {
      throw new Error('ENOENT');
    };
    expect(inVm(unreadable, marker)).toBe(false);
  });
});

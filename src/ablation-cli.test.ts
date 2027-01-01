import { describe, expect, it } from 'vitest';

import type { BatchInput } from './ablation-batch.js';
import {
  ABLATION_HELP,
  type AblationCliDeps,
  parseAblationArgs,
  parseInstances,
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
  readonly runnerConfigs: unknown[];
  readonly batches: BatchInput[];
  output: string;
}

function deps(over: Partial<AblationCliDeps> = {}): { deps: AblationCliDeps; seen: Seen } {
  const seen: Seen = { runnerConfigs: [], batches: [], output: '' };
  const runOne: BatchInput['runOne'] = () => Promise.reject(new Error('a stand-in runner was called'));
  return {
    seen,
    deps: {
      readFile: () => FILE,
      inContainer: () => true,
      createRunner: (config) => {
        seen.runnerConfigs.push(config);
        return runOne;
      },
      runBatch: (input) => {
        seen.batches.push(input);
        return Promise.resolve({ ran: 4, skipped: 0, cancelled: false });
      },
      write: (text) => {
        seen.output += text;
      },
      ...over,
    },
  };
}

describe('parseInstances', () => {
  it('reads the four fields and leaves the reference fix and test patch out', () => {
    const [one] = parseInstances(
      row('one-1', { patch: 'THE FIX', test_patch: 'THE TESTS', hints_text: 'hint' }),
    );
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

  it('returns help when asked', () => {
    expect(parse(['--help'])).toBe('help');
  });

  it.each([
    ['no isolation', BASE, /--isolation is required/],
    ['an unknown isolation', [...BASE, '--isolation', 'none'], /unknown isolation/],
    ['an unknown arm', [...ARGS.slice(0, 3), 'full,minus-all', ...ARGS.slice(4)], /unknown arm "minus-all"/],
    ['a repeated arm', [...ARGS.slice(0, 3), 'full,full', ...ARGS.slice(4)], /listed twice/],
    ['no arms', [...ARGS.slice(0, 2), ...ARGS.slice(4)], /--arms is required/],
    ['no output directory', [...ARGS.slice(0, 4), ...ARGS.slice(6)], /--out is required/],
    ['a timeout of zero', [...ARGS, '--timeout-ms', '0'], /whole number above zero/],
    ['a timeout that is not a number', [...ARGS, '--timeout-ms', '1e3'], /whole number above zero/],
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

  it('passes no environment names to the runner', async () => {
    const { deps: d, seen } = deps();
    await runAblationCli(ARGS, d);
    expect(seen.runnerConfigs[0]).not.toHaveProperty('passEnv');
  });

  it('passes the approval on', async () => {
    const { deps: d, seen } = deps();
    await runAblationCli([...ARGS, '--approved-by', 'William, 1 Jan', '--confirm-model-calls'], d);
    expect(seen.batches[0]?.approvedBy).toBe('William, 1 Jan');
  });

  it('refuses a stated container outside a container, before building a runner', async () => {
    const { deps: d, seen } = deps({ inContainer: () => false });
    await expect(runAblationCli([...ARGS, '--confirm-model-calls'], d)).rejects.toThrow(/not in a container/);
    expect(seen.runnerConfigs).toEqual([]);
    expect(seen.batches).toEqual([]);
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
    const { deps: d } = deps({ runBatch: () => Promise.resolve({ ran: 1, skipped: 0, cancelled: true }) });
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

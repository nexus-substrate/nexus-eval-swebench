import { execFileSync } from 'node:child_process';
import {
  chmodSync,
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

import type { AgentExecutorConfig, DevPipelineStages } from 'nexus-agents';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  WorkRootError,
  localSourceArgs,
  assertOutsideRepository,
  createCheckout,
  createClone,
  gitEnv,
} from './ablation-checkout.js';

const STAGES = { marker: 'stages' } as unknown as DevPipelineStages;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

/** A killed process with no parent to collect it stays listed as a zombie; that is not running. */
function isRunning(pid: number): boolean {
  try {
    const state = /^State:\s+(\S)/m.exec(readFileSync(`/proc/${String(pid)}/status`, 'utf8'))?.[1];
    return state !== 'Z' && state !== 'X';
  } catch {
    return false;
  }
}

describe('createCheckout', () => {
  let root: string;
  let origin: string;
  let workRoot: string;
  let first: string;
  let second: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ablation-checkout-'));
    origin = join(root, 'origin');
    workRoot = join(root, 'work');
    git(root, 'init', '--quiet', '--initial-branch=main', origin);
    const commit = (text: string): string => {
      writeFileSync(join(origin, 'file.txt'), text);
      git(origin, 'add', 'file.txt');
      git(origin, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-m', text);
      return git(origin, 'rev-parse', 'HEAD');
    };
    first = commit('first');
    second = commit('second');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function checkout(over: { buildStages?: (config: AgentExecutorConfig) => DevPipelineStages } = {}) {
    const buildStages = vi.fn(over.buildStages ?? ((): DevPipelineStages => STAGES));
    const prepare = createCheckout({
      workRoot,
      cloneSource: () => origin,
      allowLocalSource: true,
      buildStages,
    });
    return { prepare, buildStages };
  }

  it('checks out the base commit, not the newest one, and builds stages on that directory', async () => {
    const { prepare, buildStages } = checkout();
    const prepared = await prepare({ instanceId: 'a__b-1', repo: 'a/b', baseCommit: first });
    const directory = buildStages.mock.calls[0]?.[0].scanTarget ?? '';
    expect(prepared.stages).toBe(STAGES);
    expect(directory.startsWith(join(workRoot, 'a__b-1-'))).toBe(true);
    expect(git(directory, 'rev-parse', 'HEAD')).toBe(first);
    expect(readFileSync(join(directory, 'file.txt'), 'utf8')).toBe('first');
    expect(git(directory, 'status', '--porcelain')).toBe('');
    expect(git(origin, 'rev-parse', 'HEAD')).toBe(second);
  });

  it('brings only the base commit: no later commit, no branch, no tag, no remote', async () => {
    git(origin, 'tag', 'fixed', second);
    const third = (() => {
      writeFileSync(join(origin, 'file.txt'), 'third');
      git(origin, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-am', 'third');
      return git(origin, 'rev-parse', 'HEAD');
    })();
    const { prepare, buildStages } = checkout();
    await prepare({ instanceId: 'a__b-1', repo: 'a/b', baseCommit: second });
    const directory = buildStages.mock.calls[0]?.[0].scanTarget ?? '';
    expect(git(directory, 'rev-parse', 'HEAD')).toBe(second);
    expect(git(directory, 'rev-list', '--all', '--count')).toBe('1');
    expect(() => git(directory, 'cat-file', '-e', `${third}^{commit}`)).toThrow();
    // The commit before the base is not needed either; only the base tree is.
    expect(() => git(directory, 'cat-file', '-e', `${first}^{commit}`)).toThrow();
    expect(git(directory, 'tag', '--list')).toBe('');
    expect(git(directory, 'for-each-ref')).toBe('');
    expect(existsSync(join(directory, '.git', 'hooks'))).toBe(false);
    expect(existsSync(join(directory, '.git', 'FETCH_HEAD'))).toBe(false);
    expect(existsSync(join(directory, '.git', 'logs'))).toBe(false);
    expect(git(directory, 'status', '--porcelain')).toBe('');
    expect(git(directory, 'remote')).toBe('');
  });

  it('gives each call its own directory', async () => {
    const { prepare, buildStages } = checkout();
    await prepare({ instanceId: 'a__b-1', repo: 'a/b', baseCommit: first });
    await prepare({ instanceId: 'a__b-1', repo: 'a/b', baseCommit: first });
    const [one, two] = buildStages.mock.calls.map((call) => call[0].scanTarget);
    expect(one).not.toBe(two);
  });

  it('removes the directory on dispose', async () => {
    const { prepare, buildStages } = checkout();
    const prepared = await prepare({ instanceId: 'a__b-1', repo: 'a/b', baseCommit: first });
    const directory = buildStages.mock.calls[0]?.[0].scanTarget ?? '';
    expect(existsSync(directory)).toBe(true);
    await prepared.dispose();
    expect(existsSync(directory)).toBe(false);
  });

  it('passes the chosen stage settings, and the directory always wins', async () => {
    const buildStages = vi.fn((): DevPipelineStages => STAGES);
    const settings = { quickMode: true, scanTarget: '/elsewhere', simulateVotes: true };
    const prepare = createCheckout({
      workRoot,
      cloneSource: () => origin,
      allowLocalSource: true,
      buildStages,
      stageSettings: settings,
    });
    await prepare({ instanceId: 'a__b-1', repo: 'a/b', baseCommit: first });
    const config = (buildStages.mock.calls[0] as unknown as [AgentExecutorConfig])[0];
    expect(config.quickMode).toBe(true);
    expect(config.scanTarget).not.toBe('/elsewhere');
    expect('simulateVotes' in config).toBe(false);
  });

  it('leaves nothing behind when the commit does not exist', async () => {
    const { prepare, buildStages } = checkout();
    await expect(
      prepare({ instanceId: 'a__b-1', repo: 'a/b', baseCommit: 'f'.repeat(40) }),
    ).rejects.toThrow();
    expect(buildStages).not.toHaveBeenCalled();
    expect(readdirSync(workRoot)).toEqual([]);
  });

  it('leaves nothing behind when building the stages fails', async () => {
    const { prepare } = checkout({
      buildStages: () => {
        throw new Error('no adapters');
      },
    });
    await expect(prepare({ instanceId: 'a__b-1', repo: 'a/b', baseCommit: first })).rejects.toThrow(
      'no adapters',
    );
    expect(readdirSync(workRoot)).toEqual([]);
  });

  it.each([
    [{ instanceId: '../x' }, /instance id/],
    [{ repo: '--upload-pack=x' }, /repo/],
    [{ baseCommit: '--force' }, /base commit/],
    [{ baseCommit: 'main' }, /base commit/],
  ])('refuses %j before touching disk', async (over, message) => {
    const { prepare } = checkout();
    await expect(prepare({ instanceId: 'a__b-1', repo: 'a/b', baseCommit: first, ...over })).rejects.toThrow(
      message,
    );
    expect(existsSync(workRoot)).toBe(false);
  });

  it('judges a work root that does not exist by the directory above it', async () => {
    await expect(assertOutsideRepository(join(origin, 'not', 'made', 'yet'))).rejects.toBeInstanceOf(
      WorkRootError,
    );
    await expect(assertOutsideRepository(join(workRoot, 'not', 'made', 'yet'))).resolves.toBeUndefined();
  });

  it('stops and removes a clone that is cancelled', async () => {
    const clone = createClone({ workRoot, cloneSource: () => origin, allowLocalSource: true });
    const stop = new AbortController();
    stop.abort();
    await expect(
      clone({ instanceId: 'a__b-1', repo: 'a/b', baseCommit: first }, undefined, stop.signal),
    ).rejects.toThrow(/was cancelled/);
    expect(readdirSync(workRoot)).toEqual([]);
  });

  it('refuses a local source unless it is allowed by name', async () => {
    const buildStages = vi.fn((): DevPipelineStages => STAGES);
    const prepare = createCheckout({ workRoot, cloneSource: () => origin, buildStages });
    await expect(prepare({ instanceId: 'a__b-1', repo: 'a/b', baseCommit: first })).rejects.toThrow(
      /fetch failed/,
    );
    expect(buildStages).not.toHaveBeenCalled();
    expect(readdirSync(workRoot)).toEqual([]);
  });

  it('refuses a work root inside a repository', async () => {
    const inside = join(origin, 'work');
    const prepare = createCheckout({
      workRoot: inside,
      cloneSource: () => origin,
      allowLocalSource: true,
      buildStages: () => STAGES,
    });
    await expect(prepare({ instanceId: 'a__b-1', repo: 'a/b', baseCommit: first })).rejects.toThrow(
      /inside a git repository/,
    );
    // Refused before the directory is made.
    expect(existsSync(inside)).toBe(false);
  });

  it('stops git and its children when a command runs past the limit', async () => {
    const bin = join(root, 'bin');
    const pidFile = join(root, 'child.pid');
    mkdirSync(bin);
    // A stand-in git: the probe fails at once, everything else hangs with a child process.
    const script = [
      '#!/bin/sh',
      'if [ "$1" = rev-parse ]; then exit 1; fi',
      'sleep 30 &',
      `echo $! > "${pidFile}"`,
      'wait',
    ];
    writeFileSync(join(bin, 'git'), `${script.join('\n')}\n`);
    chmodSync(join(bin, 'git'), 0o755);
    const savedPath = process.env['PATH'];
    process.env['PATH'] = `${bin}:${savedPath ?? ''}`;
    try {
      const prepare = createCheckout({
        workRoot,
        cloneSource: () => origin,
        allowLocalSource: true,
        buildStages: () => STAGES,
        gitTimeoutMs: 300,
      });
      await expect(prepare({ instanceId: 'a__b-1', repo: 'a/b', baseCommit: first })).rejects.toThrow(
        /init timed out/,
      );
    } finally {
      process.env['PATH'] = savedPath;
    }
    const childPid = Number(readFileSync(pidFile, 'utf8').trim());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(childPid).toBeGreaterThan(0);
    expect(isRunning(childPid)).toBe(false);
    expect(readdirSync(workRoot)).toEqual([]);
  });
});

describe('localSourceArgs', () => {
  it('names a local source safe by its exact path, quoted', () => {
    expect(localSourceArgs("/m/o'x/n.git", true)).toEqual([
      "--upload-pack=git -c safe.directory='/m/o'\\''x/n.git' upload-pack",
    ]);
  });

  it('adds nothing for an address, or when local sources are not allowed', () => {
    expect(localSourceArgs('https://github.com/o/n.git', true)).toEqual([]);
    expect(localSourceArgs('/m/o/n.git', false)).toEqual([]);
  });
});

describe('gitEnv', () => {
  const saved = { ...process.env };

  afterEach(() => {
    for (const name of Object.keys(process.env)) {
      if (!(name in saved)) delete process.env[name];
    }
    Object.assign(process.env, saved);
  });

  it('passes on no token, no user configuration and no home directory', () => {
    process.env['GH_TOKEN'] = 'token';
    process.env['GIT_CONFIG_GLOBAL'] = '/hostile/config';
    process.env['GIT_SSH_COMMAND'] = 'evil';
    process.env['HOME'] = '/home/someone';
    const env = gitEnv();
    expect(env['GH_TOKEN']).toBeUndefined();
    expect(env['GIT_SSH_COMMAND']).toBeUndefined();
    expect(env['GIT_CONFIG_GLOBAL']).toBe('/dev/null');
    expect(env['GIT_CONFIG_NOSYSTEM']).toBe('1');
    expect(env['HOME']).toBe('/nonexistent');
    expect(env['GIT_TERMINAL_PROMPT']).toBe('0');
  });

  it('allows https only, and a local source only when asked', () => {
    expect(gitEnv()['GIT_ALLOW_PROTOCOL']).toBe('https');
    expect(gitEnv({ allowLocalSource: true })['GIT_ALLOW_PROTOCOL']).toBe('https:file');
  });

  it('keeps the proxy and certificate settings a clone needs', () => {
    process.env['HTTPS_PROXY'] = 'http://proxy.example:8080';
    process.env['SSL_CERT_FILE'] = '/etc/ca.pem';
    const env = gitEnv();
    expect(env['HTTPS_PROXY']).toBe('http://proxy.example:8080');
    expect(env['SSL_CERT_FILE']).toBe('/etc/ca.pem');
  });

  it('sets the ceiling it is given', () => {
    expect(gitEnv({ ceiling: '/work' })['GIT_CEILING_DIRECTORIES']).toBe('/work');
    expect('GIT_CEILING_DIRECTORIES' in gitEnv()).toBe(false);
  });
});

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AgentExecutorConfig, DevPipelineStages } from 'nexus-agents';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCheckout } from './ablation-checkout.js';

const STAGES = { marker: 'stages' } as unknown as DevPipelineStages;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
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
    const prepare = createCheckout({ workRoot, cloneSource: () => origin, buildStages });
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
    expect(second).not.toBe(first);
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
});

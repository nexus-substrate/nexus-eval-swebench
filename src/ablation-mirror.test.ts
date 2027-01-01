import { execFileSync } from 'node:child_process';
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

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createClone } from './ablation-checkout.js';
import {
  type MirrorCliDeps,
  buildMirrorEntry,
  mirrorPath,
  parseMirrorList,
  runMirrorCli,
} from './ablation-mirror.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

const SHA = 'a'.repeat(40);

describe('mirrorPath', () => {
  it('puts each base commit of a repository in a directory of its own, whatever the case of the name', () => {
    expect(mirrorPath('/m', 'Owner/Name', SHA)).toBe(`/m/owner/name/${SHA}.git`);
  });

  it.each([
    ['../..', SHA],
    ['a/..', SHA],
    ['-x/y', SHA],
    ['owner/name', 'HEAD'],
  ])('refuses %j at %j', (repo, commit) => {
    expect(() => mirrorPath('/m', repo, commit)).toThrow();
  });
});

describe('parseMirrorList', () => {
  it('reads the list and drops repeats', () => {
    expect(parseMirrorList(`o/n\t${SHA}\r\nO/N\t${SHA}\n\np/q\t${'b'.repeat(40)}\n`)).toEqual([
      { repo: 'o/n', baseCommit: SHA },
      { repo: 'p/q', baseCommit: 'b'.repeat(40) },
    ]);
  });

  it.each([
    ['a line with no tab', `o/n ${SHA}`, /line 1: expected a repository, a tab and a commit/],
    ['a line with three parts', `o/n\t${SHA}\tx`, /line 1: expected/],
    ['a bad repository', `../..\t${SHA}`, /line 1: repo must look like/],
    ['a bad commit', 'o/n\tmain', /line 1: base commit/],
    ['nothing', '\n', /holds no entry/],
  ])('refuses %s', (_name, content, message) => {
    expect(() => parseMirrorList(content)).toThrow(message);
  });
});

describe('buildMirrorEntry', () => {
  let root: string;
  let origin: string;
  let mirror: string;
  let first: string;
  let second: string;
  let third: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ablation-mirror-'));
    origin = join(root, 'origin');
    mirror = join(root, 'mirror');
    git(root, 'init', '--quiet', '--initial-branch=main', origin);
    const commit = (text: string): string => {
      writeFileSync(join(origin, 'file.txt'), text);
      git(origin, 'add', 'file.txt');
      git(origin, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-m', text);
      return git(origin, 'rev-parse', 'HEAD');
    };
    first = commit('first');
    second = commit('second');
    third = commit('the fix');
    git(origin, 'tag', 'fixed', third);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const config = () => ({ mirror, source: () => origin, allowLocalSource: true });

  it('builds a repository that holds only the base commit', async () => {
    expect(await buildMirrorEntry({ repo: 'o/n', baseCommit: second }, config())).toBe('built');
    const path = mirrorPath(mirror, 'o/n', second);
    expect(git(path, 'rev-list', '--all')).toBe(second);
    expect(() => git(path, 'cat-file', '-e', `${third}^{commit}`)).toThrow();
    expect(() => git(path, 'cat-file', '-e', `${first}^{commit}`)).toThrow();
    expect(git(path, 'tag', '--list')).toBe('');
    expect(git(path, 'remote')).toBe('');
    expect(existsSync(join(path, 'FETCH_HEAD'))).toBe(false);
    expect(existsSync(join(path, 'hooks'))).toBe(false);
  });

  it('serves a run: the checkout made from the mirror holds only the base commit', async () => {
    await buildMirrorEntry({ repo: 'o/n', baseCommit: second }, config());
    const workRoot = join(root, 'work');
    const clone = createClone({
      workRoot,
      cloneSource: (repo, baseCommit) => mirrorPath(mirror, repo, baseCommit),
      allowLocalSource: true,
    });
    const cloned = await clone({ instanceId: 'o__n-1', repo: 'o/n', baseCommit: second });
    expect(git(cloned.directory, 'rev-parse', 'HEAD')).toBe(second);
    expect(git(cloned.directory, 'rev-list', '--all', '--count')).toBe('1');
    expect(readFileSync(join(cloned.directory, 'file.txt'), 'utf8')).toBe('second');
    expect(() => git(cloned.directory, 'cat-file', '-e', `${third}^{commit}`)).toThrow();
  });

  it('fails a run whose task is not in the mirror, and leaves nothing behind', async () => {
    const workRoot = join(root, 'work');
    const clone = createClone({
      workRoot,
      cloneSource: (repo, baseCommit) => mirrorPath(mirror, repo, baseCommit),
      allowLocalSource: true,
    });
    await expect(clone({ instanceId: 'o__n-1', repo: 'o/n', baseCommit: second })).rejects.toThrow(
      /fetch failed/,
    );
    expect(readdirSync(workRoot)).toEqual([]);
  });

  it('builds again from nothing, and never reads what was there', async () => {
    const path = mirrorPath(mirror, 'o/n', second);
    mkdirSync(path, { recursive: true });
    git(root, 'clone', '--quiet', '--bare', origin, path);
    // A setting that would make git run a command if this repository were looked at.
    git(path, 'config', 'core.fsmonitor', `touch ${join(root, 'ran')}`);
    expect(await buildMirrorEntry({ repo: 'o/n', baseCommit: second }, config())).toBe('built');
    expect(git(path, 'rev-list', '--all')).toBe(second);
    expect(() => git(path, 'cat-file', '-e', `${third}^{commit}`)).toThrow();
    expect(existsSync(join(root, 'ran'))).toBe(false);
  });

  it('refuses a link planted where a repository belongs', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    mkdirSync(join(mirror, 'o'), { recursive: true });
    symlinkSync(elsewhere, join(mirror, 'o', 'n'));
    await expect(buildMirrorEntry({ repo: 'o/n', baseCommit: second }, config())).rejects.toThrow(
      /holds a link where a repository belongs/,
    );
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it('leaves nothing behind when the commit cannot be fetched', async () => {
    await expect(buildMirrorEntry({ repo: 'o/n', baseCommit: 'c'.repeat(40) }, config())).rejects.toThrow(
      /fetch failed/,
    );
    expect(existsSync(mirrorPath(mirror, 'o/n', 'c'.repeat(40)))).toBe(false);
  });

  it('refuses a local source unless it is allowed by name', async () => {
    await expect(
      buildMirrorEntry({ repo: 'o/n', baseCommit: second }, { mirror, source: () => origin }),
    ).rejects.toThrow(/fetch failed/);
  });
});

describe('runMirrorCli', () => {
  function deps(over: Partial<MirrorCliDeps> = {}): { deps: MirrorCliDeps; out: string[]; built: string[] } {
    const out: string[] = [];
    const built: string[] = [];
    return {
      out,
      built,
      deps: {
        readFile: () => `o/n\t${SHA}\np/q\t${'b'.repeat(40)}\n`,
        build: (entry, config) => {
          built.push(`${config.mirror}:${entry.repo}`);
          return Promise.resolve('built');
        },
        write: (text) => out.push(text),
        ...over,
      },
    };
  }
  const ARGS = ['--list', 'mirror.tsv', '--out', '/m'];

  it('builds every entry and says so', async () => {
    const { deps: d, out, built } = deps();
    expect(await runMirrorCli(ARGS, d)).toBe(0);
    expect(built).toEqual(['/m:o/n', '/m:p/q']);
    expect(out.join('')).toContain('2 of 2 ready in /m');
  });

  it('goes on after a failure and ends with exit code 1', async () => {
    const { deps: d, out } = deps({
      build: (entry) =>
        entry.repo === 'o/n' ? Promise.reject(new Error('git fetch failed')) : Promise.resolve('built'),
    });
    expect(await runMirrorCli(ARGS, d)).toBe(1);
    expect(out.join('')).toContain(`FAILED\to/n\t${SHA}\tgit fetch failed`);
    expect(out.join('')).toContain('1 of 2 ready');
  });

  it('reports a build that was cancelled under way as cancelled, and hands the signal on', async () => {
    const stop = new AbortController();
    const seen: (AbortSignal | undefined)[] = [];
    const { deps: d, out } = deps({
      signal: stop.signal,
      build: (_entry, config) => {
        seen.push(config.signal);
        stop.abort();
        return Promise.reject(new Error('git fetch was cancelled'));
      },
    });
    expect(await runMirrorCli(ARGS, d)).toBe(130);
    expect(seen).toEqual([stop.signal]);
    expect(out.join('')).not.toContain('FAILED');
  });

  it('stops when cancelled', async () => {
    const stop = new AbortController();
    stop.abort();
    const { deps: d, built } = deps({ signal: stop.signal });
    expect(await runMirrorCli(ARGS, d)).toBe(130);
    expect(built).toEqual([]);
  });

  it.each([
    ['no list', ['--out', '/m'], /--list is required/],
    ['no output directory', ['--list', 'x'], /--out is required/],
    ['an unknown flag', [...ARGS, '--all'], /all/],
  ])('refuses %s', async (_name, args, message) => {
    await expect(runMirrorCli(args, deps().deps)).rejects.toThrow(message);
  });
});

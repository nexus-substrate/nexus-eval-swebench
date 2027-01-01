/**
 * A local mirror for runs that cannot reach GitHub: one bare repository per
 * task, holding only that task's base commit.
 *
 * A run's agents can read the mirror, so it must not hold the commit that
 * fixed the issue. The builder therefore fetches the base commit alone, and
 * never a branch, a tag or later history.
 *
 * Building a mirror uses the network. Nothing here calls a model.
 */

import { mkdir, realpath, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { assertCheckout, gitEnv, githubSource, localSourceArgs, runGit } from './ablation-checkout.js';

const GIT_TIMEOUT_MS = 10 * 60 * 1000;

export interface MirrorEntry {
  readonly repo: string;
  readonly baseCommit: string;
}

/** Where the repository of one task sits in a mirror. The run and the builder both use this. */
export function mirrorPath(mirror: string, repo: string, baseCommit: string): string {
  // The instance id plays no part in the path; any valid one passes the shared check.
  assertCheckout({ instanceId: 'mirror', repo, baseCommit });
  const [owner = '', name = ''] = repo.split('/');
  return join(mirror, owner.toLowerCase(), name.toLowerCase(), `${baseCommit}.git`);
}

/** Reads the list the task picker writes: repository, a tab, base commit. */
export function parseMirrorList(content: string): MirrorEntry[] {
  const entries: MirrorEntry[] = [];
  const seen = new Set<string>();
  content.split('\n').forEach((raw, index) => {
    const line = raw.replace(/\r$/, '');
    if (line === '') return;
    const where = `mirror list line ${String(index + 1)}`;
    const parts = line.split('\t');
    if (parts.length !== 2) throw new Error(`${where}: expected a repository, a tab and a commit`);
    const [repo = '', baseCommit = ''] = parts;
    try {
      assertCheckout({ instanceId: 'mirror', repo, baseCommit });
    } catch (error) {
      throw new Error(`${where}: ${(error as Error).message}`, { cause: error });
    }
    const key = `${repo.toLowerCase()}\t${baseCommit}`;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ repo, baseCommit });
  });
  if (entries.length === 0) throw new Error('the mirror list holds no entry');
  return entries;
}

export interface MirrorConfig {
  /** The directory the mirror is built in. */
  readonly mirror: string;
  /** Where a repository is fetched from. Defaults to its GitHub address. */
  readonly source?: (repo: string) => string;
  /** Allows a local source. For tests with a fixture repository only. */
  readonly allowLocalSource?: boolean;
  readonly gitTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type MirrorResult = 'built';

/** True when the directory is a repository whose only commit is the base commit. */
async function holdsOnlyBase(path: string, baseCommit: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const all = await runGit(path, ['rev-list', '--all'], env, GIT_TIMEOUT_MS);
    return all === baseCommit;
  } catch {
    return false;
  }
}

/**
 * Builds the repository of one task from nothing. Whatever is already at its
 * place is removed unread: a repository someone else left there could hold the
 * fix out of sight, or make git run commands when looked at.
 */
export async function buildMirrorEntry(entry: MirrorEntry, config: MirrorConfig): Promise<MirrorResult> {
  const path = mirrorPath(config.mirror, entry.repo, entry.baseCommit);
  const timeout = config.gitTimeoutMs ?? GIT_TIMEOUT_MS;
  const env = gitEnv({ ceiling: config.mirror, allowLocalSource: config.allowLocalSource === true });
  const git = (cwd: string, args: readonly string[]): Promise<string> =>
    runGit(cwd, args, env, timeout, config.signal);
  const from = (config.source ?? githubSource)(entry.repo);

  await rm(path, { recursive: true, force: true });
  await mkdir(dirname(path), { recursive: true });
  // A link planted at the owner or the name would take the repository somewhere else.
  await mkdir(config.mirror, { recursive: true });
  const [owner = '', name = ''] = entry.repo.toLowerCase().split('/');
  if ((await realpath(dirname(path))) !== join(await realpath(config.mirror), owner, name)) {
    throw new Error('the mirror directory holds a link where a repository belongs');
  }
  try {
    await git(dirname(path), ['init', '--quiet', '--bare', '--template=', '--', path]);
    await git(path, [
      '-c',
      'core.hooksPath=/dev/null',
      'fetch',
      '--quiet',
      '--depth=1',
      '--no-tags',
      '--no-recurse-submodules',
      ...localSourceArgs(from, config.allowLocalSource === true),
      '--',
      from,
      entry.baseCommit,
    ]);
    // A name for the commit, so that it can be fetched from here by its hash.
    await git(path, ['update-ref', 'refs/heads/base', entry.baseCommit]);
    await rm(join(path, 'FETCH_HEAD'), { force: true });
    if (!(await holdsOnlyBase(path, entry.baseCommit, env))) {
      throw new Error('the mirror repository holds more or less than the base commit');
    }
    return 'built';
  } catch (error) {
    // A half-built repository would be taken for a mirror; it is removed.
    await rm(path, { recursive: true, force: true });
    throw error;
  }
}

export const MIRROR_HELP = `nexus-eval-ablation-mirror: build a local mirror that holds only each task's base commit

Usage:
  nexus-eval-ablation-mirror --list <mirror.tsv> --out <dir>

  --list <file>   The list the task picker wrote: repository, a tab, base commit, one per line.
  --out <dir>     The mirror directory. Each repository is built from nothing, replacing what is there.
  --help

This uses the network. Run it where GitHub can be reached, then carry the directory to where the runs happen.
`;

export interface MirrorCliDeps {
  readonly readFile: (path: string) => string;
  readonly build: (entry: MirrorEntry, config: MirrorConfig) => Promise<MirrorResult>;
  readonly write: (text: string) => void;
  readonly signal?: AbortSignal;
}

/** Runs the builder's command line. Returns the exit code: 1 when any repository failed. */
export async function runMirrorCli(args: readonly string[], deps: MirrorCliDeps): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: { list: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', default: false } },
    allowPositionals: false,
    strict: true,
  });
  if (values.help) {
    deps.write(MIRROR_HELP);
    return 0;
  }
  if (values.list === undefined || values.list === '') throw new Error('--list is required');
  if (values.out === undefined || values.out === '') throw new Error('--out is required');
  const mirror = resolve(values.out);
  const entries = parseMirrorList(deps.readFile(resolve(values.list)));
  // Read afresh each time: the signal can fire while a repository is being built.
  const cancelled = (): boolean => deps.signal?.aborted === true;
  let failed = 0;
  for (const entry of entries) {
    if (cancelled()) {
      deps.write('cancelled\n');
      return 130;
    }
    try {
      const result = await deps.build(entry, {
        mirror,
        ...(deps.signal !== undefined && { signal: deps.signal }),
      });
      deps.write(`${result}\t${entry.repo}\t${entry.baseCommit}\n`);
    } catch (error) {
      if (cancelled()) {
        deps.write('cancelled\n');
        return 130;
      }
      failed += 1;
      deps.write(`FAILED\t${entry.repo}\t${entry.baseCommit}\t${(error as Error).message}\n`);
    }
  }
  deps.write(`${String(entries.length - failed)} of ${String(entries.length)} ready in ${mirror}\n`);
  return failed === 0 ? 0 : 1;
}

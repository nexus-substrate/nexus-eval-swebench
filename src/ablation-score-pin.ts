/**
 * Pins the image of every scoring row to the digest it resolved to when it was
 * fetched, so that every later run asks for exactly that image.
 *
 * The digests come out of the scoring machine as text, before any patch is on
 * it. A digest is taken only for the repository the row names, and every image
 * must have one: a row left with a tag could run something else another day.
 *
 * A digest fixes which image runs, not who built it or whether it can be
 * trusted. Whether the evaluation finds an image by such a name has not been
 * tried.
 *
 * Nothing here calls a model or the network.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { assertInstanceId } from './ablation-record.js';
import { decodeText } from './ablation-run-files.js';
import { MAX_ROWS_BYTES, asciiLine, isImageName } from './ablation-score-rows.js';
import type { TaskRow } from './ablation-tasks.js';

export interface PinnedImage {
  readonly id: string;
  /** The name the row had. */
  readonly imageName: string;
  /** The same repository, as the row spells it, at the digest. */
  readonly pinnedName: string;
}

export interface PinnedRows {
  readonly rows: string;
  /** One per row, in the order of the rows. */
  readonly images: readonly PinnedImage[];
}

interface Reference {
  /** Registry and path, as written. */
  readonly repository: string;
  readonly tagged: boolean;
  readonly digest: string | undefined;
}

/** Takes apart a name that passed {@link isImageName}. */
function referenceOf(name: string): Reference {
  const [named = '', digest] = name.split('@');
  // A colon after the last slash begins a tag; one before it belongs to the registry's port.
  const colon = named.indexOf(':', named.lastIndexOf('/') + 1);
  return { repository: colon === -1 ? named : named.slice(0, colon), tagged: colon !== -1, digest };
}

/**
 * One spelling for the spellings of a repository that the container engine
 * takes as the same: the default registry may be left out, and so may its
 * `library/`. A registry is a host name, and is compared without case.
 */
function canonical(repository: string): string {
  const parts = repository.split('/');
  const [first = ''] = parts;
  const hasRegistry =
    parts.length > 1 && (/[.:]/.test(first) || first === 'localhost' || /[A-Z]/.test(first));
  const registry = hasRegistry ? first.toLowerCase() : 'docker.io';
  const path = hasRegistry ? parts.slice(1) : parts;
  if (registry !== 'docker.io' && registry !== 'index.docker.io') return [registry, ...path].join('/');
  return ['docker.io', ...(path.length === 1 ? ['library'] : []), ...path].join('/');
}

/** From the digests file: the pinned name of each image some row names. */
function readDigests(text: string, wanted: ReadonlySet<string>): Map<string, string> {
  const pinned = new Map<string, string>();
  text.split('\n').forEach((line, index) => {
    const [name, ...digests] = line.split(/[ \t\r]+/).filter((word) => word !== '');
    if (name === undefined) return;
    const fail = (reason: string): never => {
      throw new Error(`digests file, line ${String(index + 1)}: ${reason}`);
    };
    if (!wanted.has(name)) fail('it is for an image no row names');
    if (pinned.has(name)) fail('the image is listed twice');
    const own = referenceOf(name);
    const found = digests.map((word) => {
      const reference = isImageName(word) ? referenceOf(word) : undefined;
      if (reference?.digest === undefined || reference.tagged)
        return fail('a word is not a digest of a repository');
      return { repository: reference.repository, digest: reference.digest };
    });
    const same = found.filter(({ repository }) => canonical(repository) === canonical(own.repository));
    const [digest, ...more] = new Set(same.map((each) => each.digest));
    if (digest === undefined) return fail('there is no digest of that repository');
    if (more.length > 0) fail('there is more than one digest of that repository');
    if (own.digest !== undefined && own.digest !== digest) fail('the row names another digest');
    pinned.set(name, `${own.repository}@${digest}`);
  });
  return pinned;
}

interface ReadRow {
  readonly row: TaskRow;
  readonly id: string;
  readonly imageName: string;
}

/** The rows, each spelled exactly as score-rows writes one, so that writing it again changes only the image. */
function readRows(text: string): ReadRow[] {
  const lines = text.split('\n');
  if (lines.pop() !== '' || lines.length === 0) throw new Error('the rows file has no row, or is cut short');
  const seen = new Set<string>();
  return lines.map((line, index) => {
    const fail = (): never => {
      throw new Error(`row ${String(index + 1)}: not a row as score-rows writes one`);
    };
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return fail();
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return fail();
    const row = parsed as TaskRow;
    const { instance_id: id, image_name: imageName } = row;
    if (typeof id !== 'string' || !isImageName(imageName) || asciiLine(row) !== `${line}\n`) return fail();
    assertInstanceId(id);
    if (seen.has(id)) return fail();
    seen.add(id);
    return { row, id, imageName };
  });
}

export function pinImages(rowsText: string, digestsText: string): PinnedRows {
  const read = readRows(rowsText);
  const pinned = readDigests(digestsText, new Set(read.map(({ imageName }) => imageName)));
  const images = read.map(({ id, imageName }, index): PinnedImage => {
    const pinnedName = pinned.get(imageName);
    if (pinnedName === undefined) {
      throw new Error(`row ${String(index + 1)}: its image is not in the digests file`);
    }
    return { id, imageName, pinnedName };
  });
  const rows = read
    .map(({ row }, index) => asciiLine({ ...row, image_name: images[index]?.pinnedName }))
    .join('');
  return { rows, images };
}

export const SCORE_PIN_HELP = `nexus-eval-ablation-score-pin: pin each row's image to the digest it was fetched at

Usage:
  nexus-eval-ablation-score-pin --rows <file> --rows-record <file> --digests <file> --out <new dir>

  --rows <file>          rows.jsonl, as score-rows wrote it.
  --rows-record <file>   rows-record.json, written beside it.
  --digests <file>       One line per image: its name as in images.txt, then the repository digests
                         the container engine gives for it (name@sha256:...), with spaces between.
  --out <new dir>        Where to write. It must not exist yet.
  --help

Writes rows.jsonl, the same rows with each image name changed to the same repository at its digest,
and pin-record.json with both names.
Every image must have exactly one digest of its own repository; anything else is refused.
Exit 0: written. Exit 2: refused or failed. A failure while writing leaves --out incomplete, and
says so.
A digest fixes which image runs, not whether it can be trusted. That it is the one the tag stood for
cannot be told here: the digests file is trusted as much as the machine it came from.
The rows hold the fix and the tests. The output goes to the scoring machine only. It calls no model and no network,
and has been run on made-up files only.
`;

/** Each of these files has a short line or entry per image. */
const MAX_SMALL_BYTES = 16 * 1024 * 1024;

export interface ScorePinDeps {
  /** The bytes of a plain file; rejects when it holds more than `maxBytes` or is not a plain file. */
  readonly readPlain: (path: string, maxBytes: number) => Promise<Uint8Array>;
  /** Makes one directory that must not exist yet. */
  readonly makeNewDir: (path: string) => Promise<void>;
  /** Writes a file that must not exist yet. */
  readonly writeNew: (path: string, text: string) => Promise<void>;
  readonly write: (text: string) => void;
}

const FLAGS = ['--rows', '--rows-record', '--digests', '--out'] as const;
type Flag = (typeof FLAGS)[number];
const isFlag = (arg: string): arg is Flag => (FLAGS as readonly string[]).includes(arg);

function parseArgs(args: readonly string[]): (flag: Flag) => string {
  const values = new Map<Flag, string>();
  for (let at = 0; at < args.length; at += 2) {
    const arg = args[at] ?? '';
    if (!isFlag(arg)) throw new Error('unknown argument; see --help');
    const value = args[at + 1];
    if (value === undefined || value === '' || value.startsWith('--'))
      throw new Error(`${arg} needs a value`);
    if (values.has(arg)) throw new Error(`${arg} is given twice`);
    values.set(arg, value);
  }
  for (const flag of FLAGS) if (!values.has(flag)) throw new Error(`${flag} is required`);
  return (flag) => values.get(flag) ?? '';
}

function fingerprintIn(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const found =
    typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)['rowsSha256']
      : undefined;
  if (typeof found !== 'string' || !/^[0-9a-f]{64}$/.test(found)) {
    throw new Error('the rows record is not one score-rows wrote');
  }
  return found;
}

export async function runScorePinCli(args: readonly string[], deps: ScorePinDeps): Promise<number> {
  if (args.length === 1 && args[0] === '--help') {
    deps.write(SCORE_PIN_HELP);
    return 0;
  }
  const given = parseArgs(args);
  const out = given('--out');
  const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

  const recordBytes = await deps.readPlain(given('--rows-record'), MAX_SMALL_BYTES);
  const expected = fingerprintIn(decodeText(recordBytes, 'the rows record'));
  const rowsBytes = await deps.readPlain(given('--rows'), MAX_ROWS_BYTES);
  if (sha256(rowsBytes) !== expected)
    throw new Error('the rows file is not the file its record was made for');
  const digestsBytes = await deps.readPlain(given('--digests'), MAX_SMALL_BYTES);
  const { rows, images } = pinImages(
    decodeText(rowsBytes, 'the rows file'),
    decodeText(digestsBytes, 'the digests file'),
  );
  const record = {
    firstRowsSha256: expected,
    digestsSha256: sha256(digestsBytes),
    rowsSha256: sha256(rows),
    images,
  };

  await deps.makeNewDir(out);
  try {
    await deps.writeNew(join(out, 'rows.jsonl'), rows);
    await deps.writeNew(join(out, 'pin-record.json'), `${JSON.stringify(record, null, 2)}\n`);
  } catch (error) {
    throw new Error('writing failed: --out is incomplete; remove it before another try', { cause: error });
  }
  deps.write(`rows sha256: ${record.rowsSha256}\n`);
  deps.write(`images pinned in ${String(images.length)} row(s)\n`);
  return 0;
}

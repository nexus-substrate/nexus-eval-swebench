/**
 * Makes the file of dataset rows the evaluation tool is given, from the full
 * rows a pick was made from, and leaves out a row the tool must not be given.
 *
 * The tool takes a local file of rows in place of a dataset, and then loads
 * nothing else. What it does with a row was read in its source at one commit
 * (see `docs/ablation-scoring-design.md`) and never tried:
 *
 * - a row with no `install_config` gets its settings from the tool's own
 *   tables, some of which add a Linux capability, so such a row is left out;
 * - `install_config.docker_specs.run_args.cap_add` goes to the container;
 * - a row that names no image gets one the tool names itself, or builds;
 * - `install_config.packages` of `requirements.txt` or `environment.yml` has
 *   the tool fetch that file itself, on the host, before anything runs;
 * - a row with no test command, or no usable Python version, ends the whole
 *   call while the rows are loaded or prepared, for every task in the file.
 *
 * Passing these checks does not make a row safe: its commands run as root in
 * its container, so a row is trusted as much as its image.
 *
 * The rows hold the fix and the tests. The output of this command goes to the
 * scoring machine only, never to the machine the runs happen on.
 *
 * Nothing here calls a model or the network.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { assertInstanceId } from './ablation-record.js';
import { parseRows } from './ablation-tasks.js';
import type { TaskRow } from './ablation-tasks.js';

/** Why a row is left out. The first that applies is given. */
export const ROW_REFUSALS = [
  'no_install_config',
  'unreadable_config',
  'capability',
  'no_image',
  'host_fetch',
] as const;
export type RowRefusal = (typeof ROW_REFUSALS)[number];

/** The longest image name taken. */
export const MAX_IMAGE_NAME_CHARS = 512;
/** All rows are parsed at once, and take several times their size in memory. */
export const MAX_ROWS_BYTES = 256 * 1024 * 1024;
export const MAX_SELECTION_BYTES = 16 * 1024 * 1024;

/** The packages settings for which the tool fetches a file from the repository itself. */
const HOST_FETCH_PACKAGES = ['requirements.txt', 'environment.yml'];

export interface ScoringRows {
  /** The accepted rows, whole, one per line, in pick order. */
  readonly rows: string;
  readonly accepted: readonly string[];
  readonly refused: readonly { readonly id: string; readonly reason: RowRefusal }[];
  /** The image each accepted row names, as the row gives it: text from the dataset. */
  readonly images: readonly { readonly id: string; readonly imageName: string }[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A container image reference in plain ASCII: an optional registry, lower-case
 * path parts, an optional tag and an optional digest. A person may paste this
 * name into a shell, so nothing a shell reads as more than text gets through.
 * It says nothing about whether the registry or the image can be trusted.
 */
const PATH_PART = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const IMAGE_NAME = new RegExp(
  `^(?:[A-Za-z0-9][A-Za-z0-9.-]*(?::[0-9]{1,5})?/)?${PATH_PART}(?:/${PATH_PART})*` +
    '(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$',
);

export function isImageName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_IMAGE_NAME_CHARS && IMAGE_NAME.test(value);
}

/** The tool drops a setting of null at the top of `install_config`, and only there. */
const setting = (config: Record<string, unknown>, name: string): unknown => config[name] ?? undefined;

/** The two settings without which the tool stops for every row of the file, not only this one. */
function isReadable(config: Record<string, unknown>): boolean {
  const test = setting(config, 'test_cmd');
  const commands: unknown[] = Array.isArray(test) ? test : [test];
  if (commands.length === 0) return false;
  if (!commands.every((command) => typeof command === 'string' && command !== '')) return false;
  const python = setting(config, 'python');
  return (
    (typeof python === 'string' || typeof python === 'number') && /^[0-9]+(?:\.[0-9]+)*$/.test(String(python))
  );
}

/** Anything but "absent" or "an empty list" is read as asking: below the top the tool hands null on. */
function mayAskForCapability(config: Record<string, unknown>): boolean {
  const specs = setting(config, 'docker_specs');
  if (specs === undefined) return false;
  if (!isObject(specs)) return true;
  const runArgs = specs['run_args'];
  if (runArgs === undefined) return false;
  if (!isObject(runArgs)) return true;
  const caps = runArgs['cap_add'];
  return caps !== undefined && !(Array.isArray(caps) && caps.length === 0);
}

function refusalOf(row: TaskRow): RowRefusal | undefined {
  const config = row['install_config'];
  if (!isObject(config)) return 'no_install_config';
  if (!isReadable(config)) return 'unreadable_config';
  if (mayAskForCapability(config)) return 'capability';
  if (!isImageName(row['image_name'])) return 'no_image';
  const packages = setting(config, 'packages');
  if (typeof packages === 'string' && HOST_FETCH_PACKAGES.includes(packages)) return 'host_fetch';
  return undefined;
}

/**
 * One row as a line of ASCII. The tool splits the file with a function that
 * also breaks lines at characters JSON leaves as they are (U+0085, U+2028,
 * U+2029), and one of them in a patch would make the whole file unreadable.
 */
export const asciiLine = (row: TaskRow): string =>
  `${JSON.stringify(row).replace(
    /[\u007f-\uffff]/g,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )}\n`;

/**
 * The rows file for the picked tasks.
 *
 * `rowsSha256` is the fingerprint the pick recorded of the rows it read; the
 * bytes given here must have it, so the rows are the ones the pick was made
 * from and not a later state of the dataset.
 */
export function scoringRows(
  rowsBytes: Uint8Array,
  selection: { readonly picked: readonly string[]; readonly rowsSha256: string },
): ScoringRows {
  const { picked } = selection;
  if (picked.length === 0) throw new Error('the pick names no task');
  for (const id of picked) assertInstanceId(id);
  if (new Set(picked).size !== picked.length) throw new Error('the pick names a task twice');
  if (createHash('sha256').update(rowsBytes).digest('hex') !== selection.rowsSha256) {
    throw new Error('the rows are not the file the pick was made from');
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(rowsBytes);
  } catch {
    throw new Error('the rows are not UTF-8 text');
  }
  const wanted = new Set(picked);
  const found = new Map<string, TaskRow>();
  for (const row of parseRows(text)) {
    const id = row['instance_id'];
    if (typeof id !== 'string' || !wanted.has(id)) continue;
    if (found.has(id)) throw new Error('a picked task is in the rows more than once');
    found.set(id, row);
  }
  const accepted: string[] = [];
  const refused: { id: string; reason: RowRefusal }[] = [];
  const images: { id: string; imageName: string }[] = [];
  let rows = '';
  for (const id of picked) {
    const row = found.get(id);
    if (row === undefined) throw new Error('a picked task is not in the rows');
    const reason = refusalOf(row);
    if (reason !== undefined) {
      refused.push({ id, reason });
      continue;
    }
    accepted.push(id);
    images.push({ id, imageName: row['image_name'] as string });
    rows += asciiLine(row);
  }
  return { rows, accepted, refused, images };
}

export const SCORE_ROWS_HELP = `nexus-eval-ablation-score-rows: make the rows file the evaluation is given

Usage:
  nexus-eval-ablation-score-rows --rows <file> --selection <file> --out <new dir>

  --rows <file>        The full dataset rows the pick was made from. They hold the fix and the tests.
  --selection <file>   selection.json, as the task pick wrote it.
  --out <new dir>      Where to write. It must not exist yet.
  --help

Writes rows.jsonl (the picked rows, whole), images.txt (the image names, each once) and
rows-record.json.
A row is left out, with a reason, when it has no install settings, has no usable test command or
Python version, asks for a Linux capability (or has container settings that are not in form), names
no image in plain form, or would have the evaluation tool fetch a file itself. A row that is kept is not
thereby safe: its commands run as root in its container.
Exit 0: every picked row was kept.
Exit 3: written, with at least one picked row left out.
Exit 2: refused or failed, or every picked row was left out, and then nothing is written. A failure while writing leaves --out incomplete, and says so.
An image name that is taken is well-formed, not trusted.
The output goes to the scoring machine only, never to the machine the runs happen on.
It calls no model and no network, and has been run on made-up rows only.
`;

export interface ScoreRowsDeps {
  /** The bytes of a plain file; rejects when it holds more than `maxBytes` or is not a plain file. */
  readonly readPlain: (path: string, maxBytes: number) => Promise<Uint8Array>;
  /** Makes one directory that must not exist yet. */
  readonly makeNewDir: (path: string) => Promise<void>;
  /** Writes a file that must not exist yet. */
  readonly writeNew: (path: string, text: string) => Promise<void>;
  readonly write: (text: string) => void;
}

const FLAGS = ['--rows', '--selection', '--out'] as const;
type Flag = (typeof FLAGS)[number];
const isFlag = (arg: string): arg is Flag => (FLAGS as readonly string[]).includes(arg);

function parseArgs(args: readonly string[]): Record<'rows' | 'selection' | 'out', string> {
  const values = new Map<Flag, string>();
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? '';
    if (!isFlag(arg)) throw new Error('unknown argument; see --help');
    const value = args[at + 1];
    if (value === undefined || value === '' || value.startsWith('--'))
      throw new Error(`${arg} needs a value`);
    if (values.has(arg)) throw new Error(`${arg} is given twice`);
    values.set(arg, value);
    at += 1;
  }
  const need = (flag: Flag): string => {
    const value = values.get(flag);
    if (value === undefined) throw new Error(`${flag} is required`);
    return value;
  };
  return { rows: need('--rows'), selection: need('--selection'), out: need('--out') };
}

function selectionOf(bytes: Uint8Array): { picked: string[]; rowsSha256: string } {
  const fail = (): never => {
    throw new Error('the selection file cannot be used: it needs picked ids and a rows fingerprint');
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return fail();
  }
  if (!isObject(parsed)) return fail();
  const { picked, rowsSha256 } = parsed;
  if (!Array.isArray(picked) || !picked.every((id): id is string => typeof id === 'string')) return fail();
  if (typeof rowsSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(rowsSha256)) return fail();
  return { picked, rowsSha256 };
}

export async function runScoreRowsCli(args: readonly string[], deps: ScoreRowsDeps): Promise<number> {
  if (args.includes('--help')) {
    if (args.length !== 1) throw new Error('--help is given by itself');
    deps.write(SCORE_ROWS_HELP);
    return 0;
  }
  const plan = parseArgs(args);
  const selection = selectionOf(await deps.readPlain(plan.selection, MAX_SELECTION_BYTES));
  const rowsBytes = await deps.readPlain(plan.rows, MAX_ROWS_BYTES);
  const built = scoringRows(rowsBytes, selection);
  if (built.accepted.length === 0) throw new Error('no row can be used: every picked row was left out');

  const record = {
    sourceRowsSha256: selection.rowsSha256,
    rowsSha256: createHash('sha256').update(built.rows, 'utf8').digest('hex'),
    picked: selection.picked,
    accepted: built.accepted,
    refused: built.refused,
    images: built.images,
  };
  // Everything is read and checked before the directory is made, so a refusal leaves nothing behind.
  await deps.makeNewDir(plan.out);
  try {
    await deps.writeNew(join(plan.out, 'rows.jsonl'), built.rows);
    await deps.writeNew(
      join(plan.out, 'images.txt'),
      [...new Set(built.images.map(({ imageName }) => imageName))].map((name) => `${name}\n`).join(''),
    );
    await deps.writeNew(join(plan.out, 'rows-record.json'), `${JSON.stringify(record, null, 2)}\n`);
  } catch (error) {
    throw new Error('writing failed: --out is incomplete; remove it before another try', { cause: error });
  }
  deps.write(`rows sha256: ${record.rowsSha256}\n`);
  deps.write(`rows: ${String(built.accepted.length)} accepted, ${String(built.refused.length)} refused\n`);
  // Ids passed the instance-id check and reasons are from a fixed list. Image names are not printed.
  for (const { id, reason } of built.refused) deps.write(`refused ${id}: ${reason}\n`);
  return built.refused.length > 0 ? 3 : 0;
}

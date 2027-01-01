/**
 * Reads the directory an evaluation run left behind: its summary, and for each
 * submitted task the report or, without one, the log.
 *
 * The directory comes from a machine that ran hostile code. Files are read
 * only as plain files inside it, each with a size limit, and nothing of a task
 * is kept but its verdict.
 */

import { dirname, join, sep } from 'node:path';

import { openScoringRun } from './ablation-report.js';
import type { TaskFault, TaskVerdict } from './ablation-report.js';
import { assertApart } from './ablation-score-prep.js';

const MAX_SUMMARY_BYTES = 64 * 1024 * 1024;
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const MAX_LOG_BYTES = 64 * 1024 * 1024;

/** A run id becomes a directory name and part of a file name, so it is held to plain characters. */
export const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function assertRunId(runId: string): void {
  if (!RUN_ID.test(runId)) {
    throw new Error(
      '--run-id must be at most 64 letters, digits, ".", "_" or "-", and start with a letter or digit',
    );
  }
}

/** The `--timeout` of a run, in seconds. */
export function parseRunTimeout(value: string): number {
  if (!/^[1-9][0-9]{0,6}$/.test(value)) throw new Error('--timeout must be a whole number of seconds');
  return Number(value);
}

export function decodeText(bytes: Uint8Array, what: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${what} is not UTF-8 text`);
  }
}

export interface RunFilesDeps {
  /** The bytes of a plain file, at most `maxBytes`; undefined when nothing is at the path. Rejects otherwise. */
  readonly readPlainIfThere: (path: string, maxBytes: number) => Promise<Uint8Array | undefined>;
  /** The path with every link resolved as the system resolves it; undefined when it does not exist. */
  readonly realPathIfThere: (path: string) => string | undefined;
}

/** Refuses an output directory inside or around the run directory. Returns the run directory's real path. */
export function assertRunDirApart(runDir: string, out: string, deps: RunFilesDeps): string {
  const exists = (path: string): string => {
    const real = deps.realPathIfThere(path);
    if (real === undefined) throw new Error('a directory that was named does not exist');
    return real;
  };
  try {
    assertApart(runDir, out, exists);
  } catch (error) {
    // The shared check words its refusal for another command's flags.
    if (error instanceof Error && error.message.includes('must be apart')) {
      throw new Error('--out and --run-dir must be apart', { cause: error });
    }
    throw error;
  }
  return exists(runDir);
}

export interface RunFilesInput {
  readonly runDir: string;
  /** The real path of `runDir`, as {@link assertRunDirApart} returned it. */
  readonly realRunDir: string;
  readonly runId: string;
  /** The model name as the evaluation writes it in file names. */
  readonly model: string;
  readonly submitted: readonly string[];
  readonly timeoutSeconds: number;
}

export interface RunVerdicts {
  /** One per submitted id, in the order given. */
  readonly verdicts: readonly TaskVerdict[];
  readonly faults: readonly TaskFault[];
  readonly otherIdsInSummary: number;
}

export async function readRunVerdicts(input: RunFilesInput, deps: RunFilesDeps): Promise<RunVerdicts> {
  const { realRunDir } = input;
  /** A file of the run directory, read only when its directory really is inside the run directory. */
  const readInside = async (path: string, maxBytes: number): Promise<Uint8Array | undefined> => {
    const realDir = deps.realPathIfThere(dirname(path));
    if (realDir === undefined) return undefined;
    const base = realRunDir.endsWith(sep) ? realRunDir : realRunDir + sep;
    if (realDir !== realRunDir && !realDir.startsWith(base)) {
      throw new Error('a directory of the run leads outside the run directory');
    }
    return deps.readPlainIfThere(path, maxBytes);
  };

  const summaryBytes = await readInside(
    join(input.runDir, `${input.model}.${input.runId}.json`),
    MAX_SUMMARY_BYTES,
  );
  if (summaryBytes === undefined) throw new Error('the summary of the run is not there');
  const summary = decodeText(summaryBytes, 'the summary of the run');

  const run = openScoringRun({ submitted: input.submitted, timeoutSeconds: input.timeoutSeconds, summary });
  const verdicts: TaskVerdict[] = [];
  const faults: TaskFault[] = [];
  // One task at a time, and nothing of a task is kept but its verdict: a run can hold many large logs.
  for (const id of input.submitted) {
    const dir = join(input.runDir, 'logs', 'run_evaluation', input.runId, input.model, id);
    try {
      const report = await readInside(join(dir, 'report.json'), MAX_REPORT_BYTES);
      // The log decides only a task that has no report, so it is read only then.
      const log =
        report === undefined ? await readInside(join(dir, 'run_instance.log'), MAX_LOG_BYTES) : undefined;
      const read = run.readTask(id, {
        // A report that is not text is given as it is not: the reader then calls it out of form.
        ...(report === undefined ? {} : { report: new TextDecoder('utf-8').decode(report) }),
        // A log holds raw test output, which need not be text; what cannot be read becomes a mark.
        ...(log === undefined ? {} : { log: new TextDecoder('utf-8').decode(log) }),
      });
      verdicts.push(read.verdict);
      if (read.fault !== undefined) faults.push(read.fault);
    } catch {
      // One task whose files cannot be read must not cost every other task its verdict.
      verdicts.push({ instanceId: id, verdict: 'error' });
      faults.push({
        instanceId: id,
        reason: 'a file of the task could not be read as a plain file inside the run',
      });
    }
  }
  return { verdicts, faults, otherIdsInSummary: run.otherIdsInSummary };
}

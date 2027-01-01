/**
 * Reads what one run of the SWE-bench evaluation left behind, and gives each
 * submitted patch one verdict. See `docs/ablation-scoring-design.md`.
 *
 * The rules follow the source of the dataset authors' fork of the evaluation
 * at commit e4907b7a, as it was read, not run. Nothing here has been tried on
 * files that tool wrote.
 *
 * Every input is untrusted: the tool's files hold test output that a patch
 * controls. Nothing from them is copied into a verdict or a fault.
 *
 * - `resolved` and `unresolved` come from the task's own report. The tool
 *   grades from test output a patch can write, so a patch made to do so could
 *   forge `resolved`; this module cannot see that.
 * - A patch that did not apply is read from the first line about applying in
 *   the tool's log for the task: nothing a patch controls comes before it.
 * - A timeout is read from the last error line of that log. Text a patch
 *   controls can come before it, so the verdict is marked. It can turn one
 *   kind of failure into another, never a failure into a pass.
 *
 * The summary is made by the tool from the same task reports, so checking one
 * against the other shows a run whose files do not fit together, not a second
 * opinion. And a run id used twice leaves the first run's reports in place:
 * the caller must give each run a directory and a run id of its own, since
 * this module cannot tell an old report from a new one.
 *
 * Nothing here reads a file, runs a program or calls a model.
 *
 * @module ablation-report
 */

import { assertInstanceId } from './ablation-record.js';
import type { ScoreVerdict } from './ablation-scoring.js';

/** The files of one task, as text. A file that was not there is left out. */
export interface TaskFiles {
  /** `report.json`. */
  readonly report?: string;
  /** `run_instance.log`. */
  readonly log?: string;
}

export interface ScoringRunInput {
  /** The instance ids whose patches were given to this run, in order. */
  readonly submitted: readonly string[];
  /** The `--timeout` the run was given, in seconds. */
  readonly timeoutSeconds: number;
  /** The text of the run's summary file. */
  readonly summary: string;
  readonly tasks: ReadonlyMap<string, TaskFiles>;
}

export interface TaskVerdict {
  readonly instanceId: string;
  readonly verdict: Extract<
    ScoreVerdict,
    'resolved' | 'unresolved' | 'patch_did_not_apply' | 'timeout' | 'error'
  >;
  /** Set on a verdict read from a part of the log a patch can write into. */
  readonly fromPatchWritableLog?: true;
  /** Set on an `error` where the tool ran the tests and could not grade their output. */
  readonly ungradable?: true;
}

/** Something about a task that does not add up. Fixed text, never text from a file. */
export interface TaskFault {
  readonly instanceId: string;
  readonly reason: string;
}

export interface ScoringRun {
  /** One per submitted id, in the order submitted. */
  readonly verdicts: readonly TaskVerdict[];
  readonly faults: readonly TaskFault[];
  /** Ids the summary lists that were not submitted. A run of the reference fix lists the whole split. */
  readonly otherIdsInSummary: number;
}

const ID_LISTS = [
  'completed_ids',
  'incomplete_ids',
  'empty_patch_ids',
  'submitted_ids',
  'resolved_ids',
  'unresolved_ids',
  'error_ids',
] as const;
type IdList = (typeof ID_LISTS)[number];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function readSummary(text: string): Record<IdList, ReadonlySet<string>> {
  const parsed = parse(text);
  if (!isObject(parsed)) throw new Error('the summary is not in the form the tool writes');
  if (parsed['schema_version'] !== 2)
    throw new Error('the summary has a schema version this reader does not know');
  const lists = {} as Record<IdList, ReadonlySet<string>>;
  for (const name of ID_LISTS) {
    const list = parsed[name];
    if (!Array.isArray(list) || !list.every((id): id is string => typeof id === 'string')) {
      throw new Error('the summary is not in the form the tool writes');
    }
    lists[name] = new Set(list);
  }
  return lists;
}

interface Graded {
  readonly resolved: boolean;
  /** The tool's `patch_successfully_applied`: whether the test output could be graded. */
  readonly gradable: boolean;
}

/** What a task report says, or undefined when the report is not what the tool writes. */
function gradedOf(text: string, instanceId: string): Graded | undefined {
  const parsed = parse(text);
  if (!isObject(parsed)) return undefined;
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== instanceId) return undefined;
  const entry = parsed[instanceId];
  if (!isObject(entry)) return undefined;
  const resolved = entry['resolved'];
  const gradable = entry['patch_successfully_applied'];
  if (typeof resolved !== 'boolean' || typeof gradable !== 'boolean') return undefined;
  // The tool never calls a task resolved when it could not grade the output.
  if (resolved && !gradable) return undefined;
  return { resolved, gradable };
}

// The tool's own lines: a time, a level, a message. Everything else in the log is copied-in output.
const TOOL_LINE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},\d{3} - (INFO|ERROR) - (.*)$/;
const APPLIED = '>>>>> Applied Patch:';
const APPLY_FAILED = '>>>>> Patch Apply Failed:';
const ERROR_START = 'Error in evaluating model for ';

function verdictFromLog(log: string, instanceId: string, timeoutSeconds: number): TaskVerdict {
  let applied: boolean | undefined;
  let lastError: string | undefined;
  // Walked line by line without making a list of them: a log can be mostly line ends.
  for (let start = 0; start <= log.length;) {
    const found = log.indexOf('\n', start);
    const end = found === -1 ? log.length : found;
    // Every line of the tool's own starts with the year.
    const first = log.charCodeAt(start);
    if (first >= 48 && first <= 57) {
      const match = TOOL_LINE.exec(log.slice(start, end));
      if (match !== null) {
        const [, level, message] = match;
        if (applied === undefined && level === 'INFO' && (message === APPLIED || message === APPLY_FAILED)) {
          // Only the first such line counts: nothing a patch controls comes before it.
          applied = message === APPLIED;
        }
        if (level === 'ERROR' && message?.startsWith(ERROR_START) === true) lastError = message;
      }
    }
    start = end + 1;
  }
  if (applied === false) return { instanceId, verdict: 'patch_did_not_apply' };
  const timedOut = `${ERROR_START}${instanceId}: ${instanceId}: Test timed out after ${String(timeoutSeconds)} seconds.`;
  if (applied === true && lastError === timedOut) {
    return { instanceId, verdict: 'timeout', fromPatchWritableLog: true };
  }
  return { instanceId, verdict: 'error' };
}

/** What reading one task gave: its verdict, and a fault when its files did not add up. */
export interface TaskRead {
  readonly verdict: TaskVerdict;
  readonly fault?: TaskFault;
}

/** A scoring run whose summary has been read, ready to take its tasks one at a time. */
export interface OpenScoringRun {
  /** Ids the summary lists that were not submitted. A run of the reference fix lists the whole split. */
  readonly otherIdsInSummary: number;
  /** The verdict of one submitted task from its files. */
  readonly readTask: (instanceId: string, files: TaskFiles) => TaskRead;
}

const OUTCOMES = ['resolved_ids', 'unresolved_ids', 'error_ids', 'empty_patch_ids'] as const;

/**
 * Reads the summary of a run. Throws when it cannot be used: that is a scoring
 * step that failed, not a run in which nothing was resolved.
 *
 * Tasks are then read one at a time, so a caller need not hold every task's
 * files at once.
 */
export function openScoringRun(input: Omit<ScoringRunInput, 'tasks'>): OpenScoringRun {
  if (input.submitted.length === 0) throw new Error('a scoring run needs at least one submitted instance');
  for (const id of input.submitted) assertInstanceId(id);
  if (new Set(input.submitted).size !== input.submitted.length) {
    throw new Error('an instance is submitted twice');
  }
  if (!Number.isSafeInteger(input.timeoutSeconds) || input.timeoutSeconds <= 0) {
    throw new Error('the time limit must be a whole number of seconds');
  }
  const summary = readSummary(input.summary);
  const submitted = new Set(input.submitted);
  const others = new Set<string>();
  for (const name of ID_LISTS) for (const id of summary[name]) if (!submitted.has(id)) others.add(id);

  const readTask = (instanceId: string, files: TaskFiles): TaskRead => {
    if (!submitted.has(instanceId)) throw new Error('a task that was not submitted cannot be read');
    const fault = (reason: string): TaskRead => ({
      verdict: { instanceId, verdict: 'error' },
      fault: { instanceId, reason },
    });
    // The one outcome the summary gives the task, when it gives exactly one.
    const listed = OUTCOMES.filter((name) => summary[name].has(instanceId));
    const outcome = listed.length === 1 ? listed[0] : undefined;
    const completed = summary.completed_ids.has(instanceId);
    if (listed.includes('empty_patch_ids')) return fault('the summary lists the patch as empty');
    if (files.report !== undefined) {
      const graded = gradedOf(files.report, instanceId);
      if (graded === undefined) return fault('the task report is not in the form the tool writes');
      if (!completed || outcome !== (graded.resolved ? 'resolved_ids' : 'unresolved_ids')) {
        return fault('the task report and the summary disagree');
      }
      if (graded.resolved) return { verdict: { instanceId, verdict: 'resolved' } };
      if (graded.gradable) return { verdict: { instanceId, verdict: 'unresolved' } };
      // The tests ran and the tool could not grade what they printed: not a failed test.
      return { verdict: { instanceId, verdict: 'error', ungradable: true } };
    }
    if (files.log !== undefined) {
      if (outcome !== 'error_ids' || completed) {
        return fault('the task has no report and the summary does not list it as an error');
      }
      return { verdict: verdictFromLog(files.log, instanceId, input.timeoutSeconds) };
    }
    return fault('the tool left no files for the task');
  };
  return { otherIdsInSummary: others.size, readTask };
}

/**
 * Gives each submitted patch a verdict.
 *
 * Throws when the summary cannot be used. A task whose report, log and place
 * in the summary do not fit together gets `error` and one fault, never
 * `unresolved`.
 */
export function readScoringRun(input: ScoringRunInput): ScoringRun {
  const run = openScoringRun(input);
  const verdicts: TaskVerdict[] = [];
  const faults: TaskFault[] = [];
  for (const instanceId of input.submitted) {
    const read = run.readTask(instanceId, input.tasks.get(instanceId) ?? {});
    verdicts.push(read.verdict);
    if (read.fault !== undefined) faults.push(read.fault);
  }
  return { verdicts, faults, otherIdsInSummary: run.otherIdsInSummary };
}

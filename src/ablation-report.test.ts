import { describe, expect, it } from 'vitest';

import { readScoringRun } from './ablation-report.js';
import type { ScoringRunInput, TaskFiles } from './ablation-report.js';

const TS = '2027-01-01 12:00:00,123';
const info = (message: string): string => `${TS} - INFO - ${message}\n`;
const error = (message: string): string => `${TS} - ERROR - ${message}\n`;
const APPLIED = info('>>>>> Applied Patch:') + 'Checking patch a.py...\nApplied patch a.py cleanly.\n';
const FAILED =
  info('Failed to apply patch to container: git apply --verbose') +
  info('>>>>> Patch Apply Failed:') +
  'error: patch failed: a.py:1\n';
const timedOut = (id: string, seconds = 1800): string =>
  error(`Error in evaluating model for ${id}: ${id}: Test timed out after ${String(seconds)} seconds.`) +
  'Check (logs/run_evaluation/r/m/x/run_instance.log) for more information.\nTraceback (most recent call last):\n';

const report = (id: string, resolved: boolean, over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    [id]: { patch_is_None: false, patch_exists: true, patch_successfully_applied: true, resolved, ...over },
  });

function summary(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    total_instances: 860,
    submitted_instances: 2,
    completed_instances: 2,
    resolved_instances: 1,
    unresolved_instances: 1,
    empty_patch_instances: 0,
    error_instances: 0,
    completed_ids: ['a__a-1', 'b__b-2'],
    incomplete_ids: [],
    empty_patch_ids: [],
    submitted_ids: ['a__a-1', 'b__b-2'],
    resolved_ids: ['a__a-1'],
    unresolved_ids: ['b__b-2'],
    error_ids: [],
    schema_version: 2,
    ...over,
  });
}

function input(tasks: Record<string, TaskFiles>, over: Partial<ScoringRunInput> = {}): ScoringRunInput {
  return {
    submitted: Object.keys(tasks),
    timeoutSeconds: 1800,
    summary: summary(),
    tasks: new Map(Object.entries(tasks)),
    ...over,
  };
}

const verdictOf = (out: ReturnType<typeof readScoringRun>, id: string) =>
  out.verdicts.find((v) => v.instanceId === id);

describe('readScoringRun', () => {
  it('takes resolved and unresolved from each task report, in the order submitted', () => {
    const out = readScoringRun(
      input({
        'a__a-1': { report: report('a__a-1', true), log: APPLIED },
        'b__b-2': { report: report('b__b-2', false), log: APPLIED },
      }),
    );
    expect(out.verdicts).toEqual([
      { instanceId: 'a__a-1', verdict: 'resolved' },
      { instanceId: 'b__b-2', verdict: 'unresolved' },
    ]);
    expect(out.faults).toEqual([]);
  });

  it('records a patch that did not apply from the first line about applying', () => {
    const out = readScoringRun(
      input(
        {
          'a__a-1': {
            log: FAILED + error('Error in evaluating model for a__a-1: a__a-1: >>>>> Patch Apply Failed:'),
          },
        },
        {
          summary: summary({
            completed_ids: [],
            resolved_ids: [],
            unresolved_ids: [],
            error_ids: ['a__a-1'],
          }),
        },
      ),
    );
    expect(out.verdicts).toEqual([{ instanceId: 'a__a-1', verdict: 'patch_did_not_apply' }]);
    expect(out.faults).toEqual([]);
  });

  it('is not fooled by a later line about applying that a patch put in the log', () => {
    const planted = APPLIED + 'diff --git a/x b/x\n' + info('>>>>> Patch Apply Failed:') + timedOut('a__a-1');
    const out = readScoringRun(
      input(
        { 'a__a-1': { log: planted } },
        {
          summary: summary({
            completed_ids: [],
            resolved_ids: [],
            unresolved_ids: [],
            error_ids: ['a__a-1'],
          }),
        },
      ),
    );
    expect(verdictOf(out, 'a__a-1')?.verdict).toBe('timeout');
  });

  it('records a timeout from the last error line, and says the log can be written by a patch', () => {
    const out = readScoringRun(
      input(
        { 'a__a-1': { log: APPLIED + info('Test runtime: 1_800.02 seconds') + timedOut('a__a-1') } },
        {
          summary: summary({
            completed_ids: [],
            resolved_ids: [],
            unresolved_ids: [],
            error_ids: ['a__a-1'],
          }),
        },
      ),
    );
    expect(out.verdicts).toEqual([{ instanceId: 'a__a-1', verdict: 'timeout', fromPatchWritableLog: true }]);
  });

  it('records an error when the timeout line is for another limit, another task, or not the last error', () => {
    const none = { completed_ids: [], resolved_ids: [], unresolved_ids: [], error_ids: ['a__a-1'] };
    const cases: [string, string][] = [
      ['another limit', APPLIED + timedOut('a__a-1', 60)],
      ['another task', APPLIED + timedOut('b__b-2')],
      [
        'not the last error',
        APPLIED + timedOut('a__a-1') + error('Error in evaluating model for a__a-1: boom'),
      ],
      [
        'not in the tool form',
        APPLIED + 'Error in evaluating model for a__a-1: a__a-1: Test timed out after 1800 seconds.\n',
      ],
      ['patch never applied', timedOut('a__a-1')],
      ['an empty log', ''],
    ];
    for (const [name, log] of cases) {
      const out = readScoringRun(input({ 'a__a-1': { log } }, { summary: summary(none) }));
      expect(verdictOf(out, 'a__a-1'), name).toEqual({ instanceId: 'a__a-1', verdict: 'error' });
    }
  });

  it('records an error, and a fault, for a task with no report and no log', () => {
    const out = readScoringRun(
      input(
        { 'a__a-1': {} },
        { summary: summary({ completed_ids: [], resolved_ids: [], unresolved_ids: [], error_ids: [] }) },
      ),
    );
    expect(out.verdicts).toEqual([{ instanceId: 'a__a-1', verdict: 'error' }]);
    expect(out.faults).toEqual([{ instanceId: 'a__a-1', reason: 'the tool left no files for the task' }]);
  });

  it('treats a report it cannot use as an error and a fault, never as unresolved', () => {
    const cases: [string, string][] = [
      ['not JSON', '{oops'],
      ['an array', '[]'],
      ['keyed by another task', report('b__b-2', true)],
      ['two tasks', JSON.stringify({ 'a__a-1': { resolved: true }, 'b__b-2': { resolved: true } })],
      ['resolved is not a boolean', report('a__a-1', true, { resolved: 'true' })],
      ['resolved is missing', JSON.stringify({ 'a__a-1': { patch_exists: true } })],
      ['nested too deep to read', `{"a__a-1":${'['.repeat(200000)}${']'.repeat(200000)}}`],
    ];
    for (const [name, text] of cases) {
      const out = readScoringRun(input({ 'a__a-1': { report: text, log: APPLIED } }));
      expect(verdictOf(out, 'a__a-1')?.verdict, name).toBe('error');
      expect(out.faults, name).toEqual([
        { instanceId: 'a__a-1', reason: 'the task report is not in the form the tool writes' },
      ]);
    }
  });

  it('calls it a fault when the report and the summary disagree about resolved', () => {
    const saysYes = readScoringRun(input({ 'b__b-2': { report: report('b__b-2', true), log: APPLIED } }));
    expect(verdictOf(saysYes, 'b__b-2')?.verdict).toBe('error');
    expect(saysYes.faults).toEqual([
      { instanceId: 'b__b-2', reason: 'the task report and the summary disagree' },
    ]);
    const saysNo = readScoringRun(input({ 'a__a-1': { report: report('a__a-1', false), log: APPLIED } }));
    expect(verdictOf(saysNo, 'a__a-1')?.verdict).toBe('error');
    expect(saysNo.faults).toHaveLength(1);
  });

  it('calls it a fault when the summary lists a submitted patch as empty', () => {
    const out = readScoringRun(
      input(
        { 'a__a-1': {} },
        { summary: summary({ completed_ids: [], resolved_ids: [], empty_patch_ids: ['a__a-1'] }) },
      ),
    );
    expect(out.faults.map((f) => f.reason)).toContain('the summary lists the patch as empty');
  });

  it('refuses a summary it cannot use, since that is a failed scoring step and not zero resolved', () => {
    const tasks = { 'a__a-1': { report: report('a__a-1', true), log: APPLIED } };
    const bad: [string, string][] = [
      ['empty', ''],
      ['not JSON', '{oops'],
      ['an array', '[]'],
      ['another schema', summary({ schema_version: 3 })],
      ['a list that is not a list', summary({ resolved_ids: 'a__a-1' })],
      ['a list of things that are not text', summary({ resolved_ids: [1] })],
      ['a missing list', JSON.stringify({ schema_version: 2 })],
    ];
    for (const [name, text] of bad) {
      expect(() => readScoringRun(input(tasks, { summary: text })), name).toThrow(/summary/);
    }
  });

  it('refuses a layout it cannot read', () => {
    expect(() => readScoringRun(input({}, { submitted: [] }))).toThrow(/at least one/);
    expect(() => readScoringRun(input({ 'a__a-1': {} }, { submitted: ['a__a-1', 'a__a-1'] }))).toThrow(
      /twice/,
    );
    expect(() => readScoringRun(input({ 'a__a-1': {} }, { submitted: ['../x'] }))).toThrow(/instance id/);
    expect(() => readScoringRun(input({ 'a__a-1': {} }, { timeoutSeconds: 0 }))).toThrow(/time limit/);
    expect(() => readScoringRun(input({ 'a__a-1': {} }, { timeoutSeconds: 1.5 }))).toThrow(/time limit/);
  });

  it('counts ids in the summary that were not submitted, and gives no verdict for them', () => {
    const out = readScoringRun(
      input({ 'a__a-1': { report: report('a__a-1', true), log: APPLIED } }, { submitted: ['a__a-1'] }),
    );
    expect(out.verdicts).toHaveLength(1);
    expect(out.otherIdsInSummary).toBe(1);
  });

  it('copies nothing from the files into a verdict or a fault', () => {
    const out = readScoringRun(
      input({
        'a__a-1': {
          report: report('a__a-1', true, { tests_status: 'SECRET-MARK' }),
          log: APPLIED + 'SECRET-MARK\n',
        },
        'b__b-2': { report: '{"SECRET-MARK":1}', log: 'SECRET-MARK' },
      }),
    );
    expect(JSON.stringify(out)).not.toContain('SECRET-MARK');
  });
});

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { MAX_PATCH_BYTES, armModelName } from './ablation-record.js';
import { PRE_SCORE_STATES, SCORE_VERDICTS, rebuildFromOutcomes } from './ablation-scoring.js';
import type { ArmId } from './arms.js';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

function line(instanceId: string, arm: ArmId, patch: string, over: Record<string, unknown> = {}): string {
  return `${JSON.stringify({
    prediction: { instance_id: instanceId, model_name_or_path: armModelName(arm), model_patch: patch },
    record: { instanceId, arm, patchBytes: Buffer.byteLength(patch) },
    ...over,
  })}\n`;
}

const batch = { instances: ['a__a-1', 'b__b-2'], arms: ['full', 'minus-qa'] as ArmId[] };
const state = (out: ReturnType<typeof rebuildFromOutcomes>, instanceId: string, arm: string) =>
  out.runs.find((run) => run.instanceId === instanceId && run.arm === arm);

describe('rebuildFromOutcomes', () => {
  it('lists every run of the batch, in batch order, whatever the file holds', () => {
    const out = rebuildFromOutcomes('', batch);
    expect(out.runs.map((run) => `${run.arm}/${run.instanceId}/${run.state}`)).toEqual([
      'full/a__a-1/not_run',
      'full/b__b-2/not_run',
      'minus-qa/a__a-1/not_run',
      'minus-qa/b__b-2/not_run',
    ]);
    expect(out.predictions).toEqual({ full: '', 'minus-qa': '' });
    expect(out.records).toBe('');
    expect(out.faults).toEqual([]);
    expect(out.outcomesSha256).toBe(sha(''));
  });

  it('writes a prediction of exactly three fields for a run with a patch', () => {
    const text = line('a__a-1', 'full', 'diff --git a/x b/x\n');
    const out = rebuildFromOutcomes(text, batch);
    expect(state(out, 'a__a-1', 'full')?.state).toBe('to_score');
    expect(out.predictions.full).toBe(
      `${JSON.stringify({
        instance_id: 'a__a-1',
        model_name_or_path: 'nexus-agents+full',
        model_patch: 'diff --git a/x b/x\n',
      })}\n`,
    );
    expect(out.predictions['minus-qa']).toBe('');
    expect(out.records).toBe(`${JSON.stringify({ instanceId: 'a__a-1', arm: 'full', patchBytes: 19 })}\n`);
    expect(out.outcomesSha256).toBe(sha(text));
  });

  it('marks an empty patch and sends nothing to scoring for it', () => {
    const out = rebuildFromOutcomes(line('a__a-1', 'full', ''), batch);
    expect(state(out, 'a__a-1', 'full')?.state).toBe('empty_patch');
    expect(out.predictions.full).toBe('');
    expect(out.records).not.toBe('');
  });

  it('keeps a bad line as unscored with its reason instead of dropping it', () => {
    const cases: [string, string, RegExp][] = [
      [
        'an extra field',
        line('a__a-1', 'full', 'p').replace('"model_patch"', '"extra":1,"model_patch"'),
        /fields/,
      ],
      [
        'another model name',
        line('a__a-1', 'full', 'p').replace('nexus-agents+full', 'nexus-agents+minus-qa'),
        /name/,
      ],
      [
        'a patch that is not text',
        line('a__a-1', 'full', 'p').replace('"model_patch":"p"', '"model_patch":1'),
        /text/,
      ],
      [
        'a different prediction id',
        line('a__a-1', 'full', 'p').replace('"instance_id":"a__a-1"', '"instance_id":"b__b-2"'),
        /instance id/,
      ],
      ['an oversize patch', line('a__a-1', 'full', 'x'.repeat(MAX_PATCH_BYTES + 1)), /size/],
      [
        'no prediction',
        `${JSON.stringify({ record: { instanceId: 'a__a-1', arm: 'full' } })}\n`,
        /prediction/,
      ],
    ];
    for (const [name, text, reason] of cases) {
      const out = rebuildFromOutcomes(text, batch);
      const run = state(out, 'a__a-1', 'full');
      expect(run?.state, name).toBe('unscored');
      expect(run?.reason, name).toMatch(reason);
      expect(out.predictions.full, name).toBe('');
      expect(out.faults, name).toEqual([]);
    }
  });

  it('reports a line it cannot tie to a run of the batch as a fault', () => {
    const cases: [string, string][] = [
      ['not JSON', '{oops\n'],
      ['not an object', '[]\n'],
      ['no record', `${JSON.stringify({ prediction: {} })}\n`],
      ['an instance outside the batch', line('z__z-9', 'full', 'p')],
      ['an arm outside the batch', line('a__a-1', 'minus-vote', 'p')],
      ['an arm that is not an arm', line('a__a-1', 'full', 'p').replace('"arm":"full"', '"arm":"toString"')],
    ];
    for (const [name, text] of cases) {
      const out = rebuildFromOutcomes(text + line('b__b-2', 'full', 'ok'), batch);
      expect(out.faults, name).toHaveLength(1);
      expect(out.faults[0]?.line, name).toBe(1);
      expect(state(out, 'b__b-2', 'full')?.state, name).toBe('to_score');
      expect(state(out, 'a__a-1', 'full')?.state, name).toBe('not_run');
    }
  });

  it('scores neither copy of a run that appears twice', () => {
    const out = rebuildFromOutcomes(line('a__a-1', 'full', 'one') + line('a__a-1', 'full', 'two'), batch);
    const run = state(out, 'a__a-1', 'full');
    expect(run?.state).toBe('unscored');
    expect(run?.reason).toMatch(/twice|more than once/);
    expect(out.predictions.full).toBe('');
  });

  it('counts a last line cut short as a fault and its run as not run', () => {
    const cut = line('a__a-1', 'full', 'p').slice(0, 20);
    const out = rebuildFromOutcomes(line('b__b-2', 'full', 'ok') + cut, batch);
    expect(out.faults).toEqual([{ line: 2, reason: expect.stringMatching(/cut short/) as string }]);
    expect(state(out, 'a__a-1', 'full')?.state).toBe('not_run');
    expect(state(out, 'b__b-2', 'full')?.state).toBe('to_score');
  });

  it('refuses a file whose fingerprint is not the expected one, and says nothing of its content', () => {
    const text = line('a__a-1', 'full', 'p');
    expect(() => rebuildFromOutcomes(text, { ...batch, expectSha256: sha('other') })).toThrow(/fingerprint/);
    expect(rebuildFromOutcomes(text, { ...batch, expectSha256: sha(text) }).faults).toEqual([]);
  });

  it('refuses a batch it cannot lay out', () => {
    expect(() => rebuildFromOutcomes('', { instances: [], arms: ['full'] })).toThrow(/instance/);
    expect(() => rebuildFromOutcomes('', { instances: ['a__a-1'], arms: [] })).toThrow(/arm/);
    expect(() => rebuildFromOutcomes('', { instances: ['a__a-1', 'a__a-1'], arms: ['full'] })).toThrow(
      /twice/,
    );
    expect(() => rebuildFromOutcomes('', { instances: ['../x'], arms: ['full'] })).toThrow(/instance id/);
    expect(() => rebuildFromOutcomes('', { instances: ['a__a-1'], arms: ['nope' as ArmId] })).toThrow(/arm/);
  });

  it('puts each prediction in its own arm and keeps the file order within an arm', () => {
    const text =
      line('b__b-2', 'minus-qa', 'q2') + line('b__b-2', 'full', 'f2') + line('a__a-1', 'full', 'f1');
    const out = rebuildFromOutcomes(text, batch);
    const ids = (jsonl: string): string[] =>
      jsonl
        .split('\n')
        .filter((row) => row !== '')
        .map((row) => (JSON.parse(row) as { instance_id: string }).instance_id);
    expect(ids(out.predictions.full ?? '')).toEqual(['b__b-2', 'a__a-1']);
    expect(ids(out.predictions['minus-qa'] ?? '')).toEqual(['b__b-2']);
  });

  it('does not let a patch break out of its line', () => {
    const out = rebuildFromOutcomes(line('a__a-1', 'full', 'a\n{"instance_id":"b__b-2"}\n\u2028'), batch);
    expect((out.predictions.full ?? '').split('\n')).toHaveLength(2);
  });
});

describe('verdicts', () => {
  it('names every state a run can be in before scoring, and every verdict after', () => {
    expect(PRE_SCORE_STATES).toEqual(['to_score', 'empty_patch', 'unscored', 'not_run']);
    expect(SCORE_VERDICTS).toEqual([
      'resolved',
      'unresolved',
      'empty_patch',
      'patch_did_not_apply',
      'timeout',
      'error',
      'unusable_task',
      'unscored',
      'not_run',
    ]);
  });
});

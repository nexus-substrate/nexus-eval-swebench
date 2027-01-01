import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { MAX_PATCH_BYTES, armModelName } from './ablation-record.js';
import {
  MAX_FAULTS_LISTED,
  MAX_LINE_CHARS,
  PRE_SCORE_STATES,
  SCORE_VERDICTS,
  rebuildFromOutcomes,
} from './ablation-scoring.js';
import type { RebuildInput } from './ablation-scoring.js';
import type { AnyArmId as ArmId } from './arms.js';

const sha = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const bytes = (text: string): Uint8Array => Buffer.from(text, 'utf8');

/** A line as the batch writes it: JSON.stringify of prediction and record, then a newline. */
function line(instanceId: string, arm: ArmId, patch: string, record: Record<string, unknown> = {}): string {
  return `${JSON.stringify({
    prediction: { instance_id: instanceId, model_name_or_path: armModelName(arm), model_patch: patch },
    record: { instanceId, arm, ...(patch === '' ? {} : { patchStatus: 'changes' }), ...record },
  })}\n`;
}

/** A refusal as the harness records one. */
const REFUSED = {
  patchStatus: 'error',
  patchBytes: 0,
  planStatus: 'unmeasured',
  errorStage: 'refused',
  refusedFor: 'agent_settings',
} as const;

const batch: RebuildInput = { instances: ['a__a-1', 'b__b-2'], arms: ['full', 'minus-qa'] };
const rebuild = (text: string, input: RebuildInput = batch) => rebuildFromOutcomes(bytes(text), input);
const state = (out: ReturnType<typeof rebuildFromOutcomes>, instanceId: string, arm: string) =>
  out.runs.find((run) => run.instanceId === instanceId && run.arm === arm);
const recordsOf = (out: ReturnType<typeof rebuildFromOutcomes>): Record<string, unknown>[] =>
  out.records
    .split('\n')
    .filter((row) => row !== '')
    .map((row) => JSON.parse(row) as Record<string, unknown>);

describe('rebuildFromOutcomes', () => {
  it('lists every run of the batch, in batch order, for an empty file', () => {
    const out = rebuild('');
    expect(out.runs.map((run) => `${run.arm}/${run.instanceId}/${run.state}`)).toEqual([
      'full/a__a-1/not_run',
      'full/b__b-2/not_run',
      'minus-qa/a__a-1/not_run',
      'minus-qa/b__b-2/not_run',
    ]);
    expect([...out.predictions]).toEqual([
      ['full', ''],
      ['minus-qa', ''],
    ]);
    expect(out.records).toBe('');
    expect(out.faults).toEqual([]);
    expect(out.faultCount).toBe(0);
    expect(out.outcomesSha256).toBe(sha(''));
    expect(out.fingerprintChecked).toBe(false);
  });

  it('lists every run of the batch when the file holds only lines it cannot use', () => {
    const out = rebuild('{oops\n[]\n\n');
    expect(out.runs).toHaveLength(4);
    expect(out.runs.every((run) => run.state === 'not_run')).toBe(true);
    expect(out.faultCount).toBe(3);
  });

  it('writes a prediction of exactly three fields for a run with a patch', () => {
    const text = line('a__a-1', 'full', 'diff --git a/x b/x\n');
    const out = rebuild(text);
    expect(state(out, 'a__a-1', 'full')?.state).toBe('to_score');
    expect(out.predictions.get('full')).toBe(
      `${JSON.stringify({
        instance_id: 'a__a-1',
        model_name_or_path: 'nexus-agents+full',
        model_patch: 'diff --git a/x b/x\n',
      })}\n`,
    );
    expect(out.predictions.get('minus-qa')).toBe('');
    expect(out.outcomesSha256).toBe(sha(text));
  });

  it('marks an empty patch, keeps its record and sends nothing to scoring for it', () => {
    const out = rebuild(line('a__a-1', 'full', '', { patchStatus: 'base_mismatch', errorStage: 'none' }));
    expect(state(out, 'a__a-1', 'full')?.state).toBe('empty_patch');
    expect(out.predictions.get('full')).toBe('');
    expect(recordsOf(out)).toEqual([
      {
        instanceId: 'a__a-1',
        arm: 'full',
        preScore: 'empty_patch',
        patchStatus: 'base_mismatch',
        patchBytes: 'unmeasured',
        errorStage: 'none',
        refusedFor: 'unmeasured',
        planStatus: 'unmeasured',
        durationMs: 'unmeasured',
      },
    ]);
  });

  it('marks a refused run as refused, not as an empty patch, and carries the reason', () => {
    const refused = { ...REFUSED, refusedFor: 'too_many_write_paths' };
    const out = rebuild(line('a__a-1', 'single-shot', '', refused) + line('a__a-1', 'full', ''), {
      instances: ['a__a-1'],
      arms: ['full', 'single-shot'],
    });
    expect(state(out, 'a__a-1', 'single-shot')).toEqual({
      instanceId: 'a__a-1',
      arm: 'single-shot',
      state: 'refused',
    });
    expect(state(out, 'a__a-1', 'full')?.state).toBe('empty_patch');
    expect(out.predictions.get('single-shot')).toBe('');
    expect(recordsOf(out)[0]).toMatchObject({
      preScore: 'refused',
      errorStage: 'refused',
      refusedFor: 'too_many_write_paths',
    });
  });

  it.each([
    ['carries a patch', 'p', { ...REFUSED, patchStatus: 'changes' }, 'full', /carries a patch/],
    ['gives no reason', '', { ...REFUSED, refusedFor: undefined }, 'full', /no reason from the list/],
    ['gives a reason not on the list', '', { ...REFUSED, refusedFor: 'SECRET-MARK' }, 'full', /no reason/],
    [
      'gives a write-path reason on an arm with no write paths',
      '',
      { ...REFUSED, refusedFor: 'no_write_path' },
      'full',
      /its arm cannot have/,
    ],
    ['says it produced a patch', '', { ...REFUSED, patchStatus: 'changes' }, 'full', /went on/],
    ['says it produced no changes', '', { ...REFUSED, patchStatus: 'no_changes' }, 'full', /went on/],
    ['gives a patch size', '', { ...REFUSED, patchBytes: 999 }, 'full', /went on/],
    ['has a plan', '', { ...REFUSED, planStatus: 'approved' }, 'full', /went on/],
  ] as const)('does not take a refusal from a line that %s', (_name, patch, record, arm, reason) => {
    const out = rebuild(line('a__a-1', arm, patch, record));
    expect(state(out, 'a__a-1', arm)).toMatchObject({ state: 'unscored', reason });
    expect(out.predictions.get(arm)).toBe('');
    expect(out.records).not.toContain('SECRET-MARK');
    expect(recordsOf(out)[0]?.['refusedFor']).toBe('unmeasured');
  });

  it('takes a refusal over agent settings on any arm, and one over write paths on a one-task arm', () => {
    const out = rebuild(
      line('a__a-1', 'full', '', REFUSED) +
        line('a__a-1', 'single-shot', '', { ...REFUSED, refusedFor: 'no_write_path' }),
      { instances: ['a__a-1'], arms: ['full', 'single-shot'] },
    );
    expect(out.runs.map((run) => run.state)).toEqual(['refused', 'refused']);
    expect(recordsOf(out).map((record) => record['refusedFor'])).toEqual(['agent_settings', 'no_write_path']);
  });

  it('gives no reason for a refusal beside any other state', () => {
    const out = rebuild(line('a__a-1', 'full', 'p', { refusedFor: 'no_write_path', errorStage: 'none' }));
    expect(state(out, 'a__a-1', 'full')?.state).toBe('to_score');
    expect(recordsOf(out)[0]?.['refusedFor']).toBe('unmeasured');
  });

  const NOT_STARTED = { ...REFUSED, errorStage: 'prepare', refusedFor: 'unmeasured' } as const;

  it('marks a run whose checkout could not be made as not started, not as an empty patch', () => {
    const out = rebuild(line('a__a-1', 'full', '', NOT_STARTED));
    expect(state(out, 'a__a-1', 'full')).toEqual({ instanceId: 'a__a-1', arm: 'full', state: 'not_started' });
    expect(recordsOf(out)[0]).toMatchObject({ preScore: 'not_started', errorStage: 'prepare' });
  });

  it.each([
    ['carries a patch', 'p', { patchStatus: 'changes' }, /carries a patch/],
    ['says it produced no changes', '', { patchStatus: 'no_changes' }, /went on/],
    ['gives a patch size', '', { patchBytes: 9 }, /went on/],
    ['has a plan', '', { planStatus: 'approved' }, /went on/],
  ] as const)('does not take a run as not started from a line that %s', (_name, patch, over, reason) => {
    const out = rebuild(line('a__a-1', 'full', patch, { ...NOT_STARTED, ...over }));
    expect(state(out, 'a__a-1', 'full')).toMatchObject({ state: 'unscored', reason });
  });

  it('says of an empty patch whether the run was cut off, and by what', () => {
    const of = (errorStage: unknown) =>
      state(rebuild(line('a__a-1', 'full', '', { errorStage })), 'a__a-1', 'full');
    expect(of('pipeline')).toMatchObject({ state: 'empty_patch', cutOffBy: 'pipeline' });
    expect(of('timeout')).toMatchObject({ state: 'empty_patch', cutOffBy: 'timeout' });
    for (const other of ['none', 'SECRET-MARK', 7]) {
      expect(of(other)).toEqual({ instanceId: 'a__a-1', arm: 'full', state: 'empty_patch' });
    }
  });

  it('takes the one-task arms, and sends their patches to scoring under their own names', () => {
    const arms: ArmId[] = ['minus-decompose', 'worker-verifier', 'single-shot'];
    const out = rebuild(arms.map((arm) => line('a__a-1', arm, `p-${arm}`)).join(''), {
      instances: ['a__a-1'],
      arms,
    });
    expect(out.runs.map((run) => run.state)).toEqual(['to_score', 'to_score', 'to_score']);
    for (const arm of arms) {
      expect(JSON.parse(out.predictions.get(arm) ?? '{}')).toEqual({
        instance_id: 'a__a-1',
        model_name_or_path: armModelName(arm),
        model_patch: `p-${arm}`,
      });
    }
    expect(new Set(arms.map(armModelName)).size).toBe(3);
  });

  it('keeps a bad line as unscored with its reason, and keeps its record', () => {
    const good = line('a__a-1', 'full', 'p');
    const cases: [string, string, RegExp][] = [
      ['an extra field', good.replace('"model_patch"', '"extra":1,"model_patch"'), /three fields/],
      ['another model name', good.replace('nexus-agents+full', 'nexus-agents+minus-qa'), /name of its arm/],
      ['a patch that is not text', good.replace('"model_patch":"p"', '"model_patch":1'), /not text/],
      [
        'another prediction id',
        good.replace('"instance_id":"a__a-1"', '"instance_id":"b__b-2"'),
        /instance id/,
      ],
      ['an oversize patch', line('a__a-1', 'full', 'x'.repeat(MAX_PATCH_BYTES + 1)), /size limit/],
      [
        'a patch with half a character',
        good.replace('"model_patch":"p"', '"model_patch":"\\ud800"'),
        /well-formed/,
      ],
      [
        'a patch with a second half alone',
        good.replace('"model_patch":"p"', '"model_patch":"x\\udc00"'),
        /well-formed/,
      ],
      [
        'no prediction',
        `${JSON.stringify({ record: { instanceId: 'a__a-1', arm: 'full' } })}\n`,
        /no prediction/,
      ],
    ];
    for (const [name, text, reason] of cases) {
      const out = rebuild(text);
      const run = state(out, 'a__a-1', 'full');
      expect(run?.state, name).toBe('unscored');
      expect(run?.reason, name).toMatch(reason);
      expect(out.predictions.get('full'), name).toBe('');
      expect(out.faults, name).toEqual([]);
      expect(recordsOf(out), name).toHaveLength(1);
      expect(recordsOf(out)[0]?.['preScore'], name).toBe('unscored');
    }
  });

  it('scores a patch with characters of two units', () => {
    const out = rebuild(line('a__a-1', 'full', 'ok \u{1F600} ok'));
    expect(state(out, 'a__a-1', 'full')?.state).toBe('to_score');
  });

  it('scores a patch of exactly the size limit', () => {
    const out = rebuild(line('a__a-1', 'full', 'x'.repeat(MAX_PATCH_BYTES)));
    expect(state(out, 'a__a-1', 'full')?.state).toBe('to_score');
  });

  it('reports a line it cannot tie to a run of the batch as a fault', () => {
    const good = line('a__a-1', 'full', 'p');
    const cases: [string, string][] = [
      ['not JSON', '{oops\n'],
      ['an empty line', '\n'],
      ['not an object', '[]\n'],
      ['no record', `${JSON.stringify({ prediction: {} })}\n`],
      ['an instance outside the batch', line('z__z-9', 'full', 'p')],
      ['an arm outside the batch', line('a__a-1', 'minus-vote', 'p')],
      ['an arm that is not an arm', good.replace('"arm":"full"', '"arm":"toString"')],
      ['a byte order mark', `\ufeff${good}`],
      ['a carriage return', `${good.slice(0, -1)}\r\n`],
      ['a space after a colon', good.replace('"record":', '"record": ')],
      ['a repeated key', good.replace('"record":', '"prediction":{},"record":')],
      ['a repeated patch', good.replace('"model_patch":"p"', '"model_patch":"q","model_patch":"p"')],
      ['a number spelled another way', line('a__a-1', 'full', 'p', { n: 1 }).replace('"n":1', '"n":1.0')],
      ['a line over the length limit', `${' '.repeat(MAX_LINE_CHARS + 1)}\n`],
      ['nesting too deep to write back', `{"record":${'['.repeat(200000)}${']'.repeat(200000)}}\n`],
    ];
    for (const [name, text] of cases) {
      const out = rebuild(text + line('b__b-2', 'full', 'ok'));
      expect(out.faults, name).toHaveLength(1);
      expect(out.faults[0]?.line, name).toBe(1);
      expect(state(out, 'b__b-2', 'full')?.state, name).toBe('to_score');
      expect(state(out, 'a__a-1', 'full')?.state, name).toBe('not_run');
    }
  });

  it('scores no copy of a run that appears more than once, however many and in any order', () => {
    const bad = line('a__a-1', 'full', 'p').replace('nexus-agents+full', 'other');
    const cases = [
      line('a__a-1', 'full', 'one') + line('a__a-1', 'full', 'two'),
      line('a__a-1', 'full', 'one') + line('a__a-1', 'full', 'two') + line('a__a-1', 'full', 'three'),
      bad + line('a__a-1', 'full', 'valid'),
    ];
    for (const text of cases) {
      const out = rebuild(text);
      const run = state(out, 'a__a-1', 'full');
      expect(run?.state).toBe('unscored');
      expect(run?.reason).toMatch(/more than once/);
      expect(out.predictions.get('full')).toBe('');
      expect(recordsOf(out)).toHaveLength(1);
    }
  });

  it('counts a last line cut short as a fault and its run as not run', () => {
    const cut = line('a__a-1', 'full', 'p').slice(0, 20);
    const out = rebuild(line('b__b-2', 'full', 'ok') + cut);
    expect(out.faults).toEqual([{ line: 2, reason: 'the last line is cut short' }]);
    expect(state(out, 'a__a-1', 'full')?.state).toBe('not_run');
    expect(state(out, 'b__b-2', 'full')?.state).toBe('to_score');
  });

  it('lists a bounded number of faults and counts them all', () => {
    const out = rebuild('\n'.repeat(MAX_FAULTS_LISTED + 4));
    expect(out.faults).toHaveLength(MAX_FAULTS_LISTED);
    expect(out.faultCount).toBe(MAX_FAULTS_LISTED + 4);
  });

  it('refuses a file with more lines than the batch could have written, at little cost', () => {
    expect(() => rebuild('\n'.repeat(MAX_FAULTS_LISTED + 5))).toThrow(/more lines/);
    const flood = Buffer.alloc(64 * 1024 * 1024, 0x0a);
    const started = Date.now();
    expect(() => rebuildFromOutcomes(flood, batch)).toThrow(/more lines/);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('does not score a patch whose record does not say the run produced one', () => {
    for (const status of ['tampered', 'no_changes', 'oversize', 'error', undefined, 7]) {
      const out = rebuild(line('a__a-1', 'full', 'p', { patchStatus: status }));
      const run = state(out, 'a__a-1', 'full');
      expect(run?.state, String(status)).toBe('unscored');
      expect(run?.reason, String(status)).toMatch(/does not say/);
      expect(out.predictions.get('full'), String(status)).toBe('');
    }
  });

  it('keeps the size a record gives for a patch that was over the limit', () => {
    const out = rebuild(
      line('a__a-1', 'full', '', { patchStatus: 'oversize', patchBytes: MAX_PATCH_BYTES + 1 }),
    );
    expect(recordsOf(out)[0]?.['patchBytes']).toBe(MAX_PATCH_BYTES + 1);
    expect(recordsOf(out)[0]?.['patchStatus']).toBe('oversize');
  });

  it('refuses a size limit or an expected fingerprint of the wrong kind', () => {
    for (const bad of [Number.NaN, -1, 1.5, '10']) {
      expect(() => rebuild('', { ...batch, maxBytes: bad as number }), String(bad)).toThrow(/whole number/);
    }
    expect(() => rebuild('', { ...batch, expectSha256: [sha('')] as unknown as string })).toThrow(
      /64 lower-case hex/,
    );
  });

  it('refuses a file over the size limit before reading it', () => {
    expect(() => rebuild(line('a__a-1', 'full', 'p'), { ...batch, maxBytes: 10 })).toThrow(/size limit/);
  });

  it('refuses bytes that are not UTF-8, and fingerprints bytes as sha256sum does', () => {
    const one = Buffer.concat([Buffer.from('{}'), Buffer.from([0xff, 0x0a])]);
    const two = Buffer.concat([Buffer.from('{}'), Buffer.from([0xfe, 0x0a])]);
    expect(() => rebuildFromOutcomes(one, batch)).toThrow(/UTF-8/);
    expect(() => rebuildFromOutcomes(one, { ...batch, expectSha256: sha(two) })).toThrow(/fingerprint/);
    const text = line('a__a-1', 'full', 'é\u2028');
    expect(rebuild(text).outcomesSha256).toBe(sha(Buffer.from(text, 'utf8')));
  });

  it('refuses a file whose fingerprint is not the expected one, and puts none of the file in the error', () => {
    const text = line('a__a-1', 'full', 'SECRET-MARK');
    let message = '';
    try {
      rebuild(text, { ...batch, expectSha256: sha('other') });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/fingerprint/);
    expect(message).not.toContain('SECRET-MARK');
    const ok = rebuild(text, { ...batch, expectSha256: sha(text) });
    expect(ok.fingerprintChecked).toBe(true);
    expect(ok.faults).toEqual([]);
  });

  it('refuses an expected fingerprint that is not 64 lower-case hex digits', () => {
    for (const bad of ['', 'abc', sha('').toUpperCase(), `${sha('')}0`]) {
      expect(() => rebuild('', { ...batch, expectSha256: bad }), bad).toThrow(/64 lower-case hex/);
    }
  });

  it('refuses a batch it cannot lay out', () => {
    expect(() => rebuild('', { instances: [], arms: ['full'] })).toThrow(/at least one instance/);
    expect(() => rebuild('', { instances: ['a__a-1'], arms: [] })).toThrow(/at least one arm/);
    expect(() => rebuild('', { instances: ['a__a-1', 'a__a-1'], arms: ['full'] })).toThrow(
      /instance is listed twice/,
    );
    expect(() => rebuild('', { instances: ['a__a-1'], arms: ['full', 'full'] })).toThrow(
      /arm is listed twice/,
    );
    expect(() => rebuild('', { instances: ['../x'], arms: ['full'] })).toThrow(/instance id/);
    expect(() => rebuild('', { instances: ['a__a-1'], arms: ['nope' as ArmId] })).toThrow(/not known/);
  });

  it('puts each prediction in its own arm and keeps the file order within an arm', () => {
    const text =
      line('b__b-2', 'minus-qa', 'q2') + line('b__b-2', 'full', 'f2') + line('a__a-1', 'full', 'f1');
    const out = rebuild(text);
    const ids = (jsonl: string | undefined): string[] =>
      (jsonl ?? '')
        .split('\n')
        .filter((row) => row !== '')
        .map((row) => (JSON.parse(row) as { instance_id: string }).instance_id);
    expect(ids(out.predictions.get('full'))).toEqual(['b__b-2', 'a__a-1']);
    expect(ids(out.predictions.get('minus-qa'))).toEqual(['b__b-2']);
    expect(recordsOf(out).map((r) => `${String(r['arm'])}/${String(r['instanceId'])}`)).toEqual([
      'minus-qa/b__b-2',
      'full/b__b-2',
      'full/a__a-1',
    ]);
  });

  it('writes a patch on one line, with the characters some readers split on escaped', () => {
    const patch = 'a\n{"instance_id":"b__b-2"}\n\u2028b\u0085c\u2029';
    const out = rebuild(line('a__a-1', 'full', patch));
    const written = out.predictions.get('full') ?? '';
    expect(written.split('\n')).toHaveLength(2);
    expect(written).not.toMatch(/[\u0085\u2028\u2029]/);
    expect((JSON.parse(written) as { model_patch: string }).model_patch).toBe(patch);
  });

  it('carries on only record fields that pass a check, and nothing else from the record', () => {
    const out = rebuild(
      line('a__a-1', 'full', 'p', {
        patchStatus: 'changes',
        patchBytes: 1,
        errorStage: 'none',
        refusedFor: 'unmeasured',
        planStatus: 'approved',
        durationMs: 1234,
        secret: 'SECRET-MARK',
        nested: { deep: ['SECRET-MARK'] },
      }) +
        line('b__b-2', 'full', 'p', {
          patchStatus: '\u001b[31mred',
          patchBytes: -1,
          errorStage: 'SECRET-MARK',
          planStatus: 7,
          durationMs: 1e300,
        }),
    );
    expect(out.records).not.toContain('SECRET-MARK');
    expect(out.records).not.toContain('\u001b');
    expect(recordsOf(out)).toEqual([
      {
        instanceId: 'a__a-1',
        arm: 'full',
        preScore: 'to_score',
        patchStatus: 'changes',
        patchBytes: 1,
        errorStage: 'none',
        refusedFor: 'unmeasured',
        planStatus: 'approved',
        durationMs: 1234,
      },
      {
        instanceId: 'b__b-2',
        arm: 'full',
        preScore: 'unscored',
        patchStatus: 'unmeasured',
        patchBytes: 'unmeasured',
        errorStage: 'unmeasured',
        refusedFor: 'unmeasured',
        planStatus: 'unmeasured',
        durationMs: 'unmeasured',
      },
    ]);
  });

  it('is not steered by property names in the file', () => {
    const text =
      `${JSON.stringify({ prediction: { __proto__: null }, record: { instanceId: 'a__a-1', arm: 'full' } })}\n` +
      '{"prediction":{"__proto__":{"instance_id":"b__b-2"}},"record":{"instanceId":"b__b-2","arm":"full"}}\n';
    const out = rebuild(text);
    expect(state(out, 'b__b-2', 'full')?.state).toBe('unscored');
    expect(out.predictions.get('full')).toBe('');
    expect(({} as Record<string, unknown>)['instance_id']).toBeUndefined();
  });
});

describe('verdicts', () => {
  it('names every state a run can be in before scoring, and every verdict after', () => {
    expect(PRE_SCORE_STATES).toEqual([
      'to_score',
      'empty_patch',
      'refused',
      'not_started',
      'unscored',
      'not_run',
    ]);
    expect(SCORE_VERDICTS).toEqual([
      'resolved',
      'unresolved',
      'empty_patch',
      'patch_did_not_apply',
      'timeout',
      'error',
      'unusable_task',
      'refused',
      'not_started',
      'unscored',
      'not_run',
    ]);
  });
});

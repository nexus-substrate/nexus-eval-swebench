/**
 * Tests for the one-task ablation arms. Every stage here is a fake: no model is called.
 */

import type { DevPipelineStages, PipelineTask } from 'nexus-agents';
import { describe, expect, it, vi } from 'vitest';

import {
  ALL_ARM_IDS,
  ARM_IDS,
  MEASUREMENT_ONLY,
  MAX_WRITE_NAME_CHARS,
  MAX_WRITE_PATHS,
  NoWritePathError,
  ONE_TASK_ARM_IDS,
  ONE_TASK_ID,
  TASK_TITLE_CHARS,
  TooManyWritePathsError,
  anyStubbedStagesOf,
  buildOneTaskArm,
  isAnyArmId,
  isArmId,
  isOneTaskArmId,
  oneTaskStubbedStagesOf,
  stubbedStagesOf,
  writePathsOf,
} from './arms.js';
import type { OneTaskArmId } from './arms.js';

const STAGE_NAMES = [
  'research',
  'plan',
  'vote',
  'decompose',
  'implement',
  'qaReview',
  'securityScan',
] as const;

function fakeStages(): DevPipelineStages {
  const make = (tag: string): DevPipelineStages => ({
    research: vi.fn(() =>
      Promise.resolve({
        text: `${tag} research`,
        metadata: {
          discoveredItems: [],
          recommendations: [],
          qualitySignals: { totalFound: 1, newItems: 1, alreadyInRegistry: 0 },
        },
      }),
    ),
    plan: vi.fn(() => Promise.resolve(`${tag} plan`)),
    vote: vi.fn(() => Promise.resolve({ kind: 'rejected' as const, feedback: 'no', approvalPercentage: 0 })),
    decompose: vi.fn(() => Promise.resolve([] as PipelineTask[])),
    implement: vi.fn(() => Promise.resolve(`${tag} patch`)),
    qaReview: vi.fn(() => Promise.resolve({ verdict: 'reject' as const, feedback: 'no', issues: [] })),
    securityScan: vi.fn(() => Promise.resolve({ passed: true, feedback: '' })),
    qualityGate: vi.fn(() => Promise.resolve({ passed: true, feedback: '' })),
    withWorkspace: () => make(`${tag}+workspace`),
    withAcceptance: () => make(`${tag}+acceptance`),
  });
  return make('real');
}

const build = (
  id: OneTaskArmId,
  real: DevPipelineStages,
  writePaths: readonly string[] = ['README.md', 'src'],
) => buildOneTaskArm(id, real, MEASUREMENT_ONLY, { writePaths });

describe('one-task arm ids', () => {
  it('names three arms, apart from the four that stub a stage', () => {
    expect(ONE_TASK_ARM_IDS).toEqual(['minus-decompose', 'worker-verifier', 'single-shot']);
    for (const id of ONE_TASK_ARM_IDS) {
      expect(isOneTaskArmId(id)).toBe(true);
      expect(isArmId(id), id).toBe(false);
      expect((ARM_IDS as readonly string[]).includes(id), id).toBe(false);
    }
    expect(ALL_ARM_IDS).toEqual([...ARM_IDS, ...ONE_TASK_ARM_IDS]);
    expect(isOneTaskArmId('full')).toBe(false);
    expect(isOneTaskArmId('toString')).toBe(false);
  });

  it('says which stages each arm stubs', () => {
    expect(oneTaskStubbedStagesOf('minus-decompose')).toEqual(['decompose']);
    expect(oneTaskStubbedStagesOf('worker-verifier')).toEqual(['research', 'plan', 'vote', 'decompose']);
    expect(oneTaskStubbedStagesOf('single-shot')).toEqual([
      'research',
      'plan',
      'vote',
      'decompose',
      'qaReview',
    ]);
  });
});

describe('arms of either kind', () => {
  it('knows every arm of both kinds and nothing else', () => {
    for (const id of [...ARM_IDS, ...ONE_TASK_ARM_IDS]) expect(isAnyArmId(id), id).toBe(true);
    for (const id of ['', 'nope', 'constructor', '__proto__', 'toString'])
      expect(isAnyArmId(id), id).toBe(false);
  });

  it('refuses to look up the stubs of a name that is not an arm', () => {
    for (const id of ['constructor', '__proto__', 'toString', 'hasOwnProperty', '', 'nope']) {
      expect(() => anyStubbedStagesOf(id as 'full'), id).toThrow();
      expect(() => stubbedStagesOf(id as 'full'), id).toThrow();
      expect(() => oneTaskStubbedStagesOf(id as 'single-shot'), id).toThrow();
    }
    expect(() => stubbedStagesOf('single-shot' as 'full')).toThrow();
    expect(() => oneTaskStubbedStagesOf('full' as 'single-shot')).toThrow();
  });

  it('gives the stubs of an arm of either kind', () => {
    expect(anyStubbedStagesOf('full')).toEqual([]);
    expect(anyStubbedStagesOf('minus-qa')).toEqual(['qaReview']);
    expect(anyStubbedStagesOf('single-shot')).toEqual(oneTaskStubbedStagesOf('single-shot'));
    expect(anyStubbedStagesOf('minus-decompose')).toEqual(['decompose']);
  });
});

describe('writePathsOf', () => {
  it('takes every name the pipeline accepts, in a fixed order, and counts the rest', () => {
    expect(writePathsOf(['src', 'README.md', '.editorconfig', 'a b', 'tests', '.git'])).toEqual({
      paths: ['.editorconfig', 'README.md', 'a b', 'src', 'tests'],
      leftOut: 1,
    });
  });

  it('leaves out a name the pipeline would refuse the whole task for', () => {
    const refused = [
      '',
      '.',
      '..',
      '~home',
      'a:b',
      'a$b',
      'a\\b',
      'a/b',
      'a\u0000b',
      'a\nb',
      'a\u007fb',
      '.git',
    ];
    expect(writePathsOf([...refused, 'ok'])).toEqual({ paths: ['ok'], leftOut: refused.length });
  });

  it("leaves out names that are git's own, however they are spelled", () => {
    const gits = [
      '.git',
      '.GIT',
      '.git ',
      '.git.',
      '.Git. .',
      '.github',
      '.gitmodules',
      '.gitattributes',
      '.gitignore',
      'GIT~1',
      'git~12',
    ];
    expect(writePathsOf([...gits, 'git', 'gitlab', '.g', 'dot.git'])).toEqual({
      paths: ['.g', 'dot.git', 'git', 'gitlab'],
      leftOut: gits.length,
    });
  });

  it('leaves out a name with a control or format character, and one over the length limit', () => {
    const bad = [
      'a\u0085b',
      'a\u2028b',
      'a\u202eb',
      '.git\u200c',
      'a\u001bb',
      'x'.repeat(MAX_WRITE_NAME_CHARS + 1),
    ];
    const ok = 'x'.repeat(MAX_WRITE_NAME_CHARS);
    expect(writePathsOf([...bad, ok, 'é', '日本'])).toEqual({
      paths: [ok, 'é', '日本'].sort(),
      leftOut: bad.length,
    });
  });

  it('gives no path for a checkout with nothing it can name', () => {
    expect(writePathsOf([])).toEqual({ paths: [], leftOut: 0 });
    expect(writePathsOf(['.git'])).toEqual({ paths: [], leftOut: 1 });
  });

  it('counts a repeated name once', () => {
    expect(writePathsOf(['src', 'src'])).toEqual({ paths: ['src'], leftOut: 0 });
  });
});

describe('buildOneTaskArm', () => {
  it('refuses to build without the measurement-only acknowledgement', () => {
    expect(() =>
      buildOneTaskArm('single-shot', fakeStages(), 'yes' as typeof MEASUREMENT_ONLY, { writePaths: ['src'] }),
    ).toThrow(/measurement only/);
  });

  it('refuses an arm that is not a one-task arm', () => {
    expect(() => build('full' as OneTaskArmId, fakeStages())).toThrow(/not a one-task arm/);
  });

  it('cannot run with no path to write, and says so with an error of its own', () => {
    expect(() => build('single-shot', fakeStages(), [])).toThrow(NoWritePathError);
  });

  it('refuses more paths than the limit instead of cutting the list', () => {
    const many = Array.from({ length: MAX_WRITE_PATHS + 1 }, (_, n) => `d${String(n)}`);
    expect(() => build('single-shot', fakeStages(), many)).toThrow(TooManyWritePathsError);
    expect(build('single-shot', fakeStages(), many.slice(1)).writePaths).toHaveLength(MAX_WRITE_PATHS);
  });

  it('names its own arm in the stubbed vote, and carries no vote record', async () => {
    for (const id of ['single-shot', 'worker-verifier'] as const) {
      const vote = await build(id, fakeStages()).stages.vote('plan', '');
      expect(vote.kind).toBe('approved');
      expect(vote.voteRecordId).toBeUndefined();
      expect(vote.proposal).toBe(`STUBBED: no vote was held (ablation arm ${id})`);
    }
  });

  it('drops control and format characters from the title and keeps the description as given', async () => {
    const { stages } = build('single-shot', fakeStages());
    const text = 'Fix\u001b[31m the\u202e parser\u0000\u200b now';
    const [task] = await stages.decompose(text);
    expect(task?.title).toBe('Fix [31m the parser now');
    expect(task?.description).toBe(text);
  });

  it('refuses a path the pipeline would refuse, and a path given twice', () => {
    expect(() => build('single-shot', fakeStages(), ['src', '../x'])).toThrow(/not one the pipeline accepts/);
    expect(() => build('single-shot', fakeStages(), ['src', '.git'])).toThrow(/not one the pipeline accepts/);
    expect(() => build('single-shot', fakeStages(), ['src', '.github'])).toThrow(
      /not one the pipeline accepts/,
    );
    expect(() => build('single-shot', fakeStages(), ['src', 'src'])).toThrow(/twice/);
  });

  it.each(ONE_TASK_ARM_IDS)(
    '%s: replaces exactly the stages it names, and never the scan or the gate',
    (id) => {
      const real = fakeStages();
      const arm = build(id, real);
      const replaced = STAGE_NAMES.filter((name) => arm.stages[name] !== real[name]);
      expect(replaced).toEqual(
        STAGE_NAMES.filter((name) => (arm.stubbed as readonly string[]).includes(name)),
      );
      expect(arm.stubbed).toEqual(oneTaskStubbedStagesOf(id));
      expect(arm.stages.securityScan).toBe(real.securityScan);
      expect(arm.stages.qualityGate).toBe(real.qualityGate);
      expect(arm.stages.implement).toBe(real.implement);
      expect(arm.stages).not.toBe(real);
      expect(arm.writePaths).toEqual(['README.md', 'src']);
    },
  );

  it('single-shot and worker-verifier differ in the review stage and nothing else', () => {
    const real = fakeStages();
    const floor = build('single-shot', real);
    const verified = build('worker-verifier', real);
    expect(verified.stages.qaReview).toBe(real.qaReview);
    expect(floor.stages.qaReview).not.toBe(real.qaReview);
    expect(floor.stubbed.filter((stage) => !verified.stubbed.includes(stage))).toEqual(['qaReview']);
    expect(verified.stubbed.filter((stage) => !floor.stubbed.includes(stage))).toEqual([]);
  });

  it('single-shot: hands the task text to one task, whole, and calls no real stage before implement', async () => {
    const real = fakeStages();
    const { stages } = build('single-shot', real);
    const text = 'Fix the\n  parser.\n\nDo not write tests.';
    const research = await stages.research(text);
    const plan = await stages.plan(text, research.text);
    expect(plan).toBe(text);
    const vote = await stages.vote(plan, research.text);
    expect(vote.kind).toBe('approved');
    const tasks = await stages.decompose(plan);
    expect(tasks).toEqual([
      {
        id: ONE_TASK_ID,
        title: 'Fix the parser. Do not write tests.',
        description: text,
        assignedTo: 'coder',
        status: 'pending',
        writeTargets: { kind: 'workspace-relative', paths: ['README.md', 'src'] },
      },
    ]);
    const review = await stages.qaReview(tasks[0] as PipelineTask, 'patch');
    expect(review.verdict).toBe('pass');
    expect(review.feedback).toMatch(/stubbed/);
    for (const name of ['research', 'plan', 'vote', 'decompose', 'qaReview'] as const) {
      expect(real[name], name).not.toHaveBeenCalled();
    }
  });

  it('minus-decompose: the real plan becomes the one task', async () => {
    const real = fakeStages();
    const { stages } = build('minus-decompose', real);
    const plan = await stages.plan('task', 'research');
    expect(plan).toBe('real plan');
    const tasks = await stages.decompose(plan);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.description).toBe('real plan');
    expect(real.decompose).not.toHaveBeenCalled();
    expect(real.plan).toHaveBeenCalledOnce();
  });

  it('cuts the title at a fixed length without leaving half a character', async () => {
    const { stages } = build('single-shot', fakeStages());
    const long = `${'x'.repeat(TASK_TITLE_CHARS - 1)}\u{1F600}tail`;
    const [task] = await stages.decompose(long);
    expect([...(task?.title ?? '')]).toHaveLength(TASK_TITLE_CHARS);
    expect(task?.title.endsWith('\u{1F600}')).toBe(true);
    expect(task?.description).toBe(long);
  });

  it('gives each call its own task and its own list of paths', async () => {
    const paths = ['src'];
    const arm = build('single-shot', fakeStages(), paths);
    paths.push('later');
    const [first] = await arm.stages.decompose('a');
    const [second] = await arm.stages.decompose('b');
    expect(first).not.toBe(second);
    expect(first?.writeTargets).toEqual({ kind: 'workspace-relative', paths: ['src'] });
    expect(first?.writeTargets).not.toBe(second?.writeTargets);
  });

  it('the stubs survive withWorkspace and withAcceptance, which rebuild the real stages', async () => {
    const real = fakeStages();
    const arm = build('single-shot', real);
    const rebound = arm.stages.withAcceptance?.({} as never).withWorkspace?.({} as never);
    expect(rebound).toBeDefined();
    const tasks = await (rebound as DevPipelineStages).decompose('text');
    expect(tasks[0]?.id).toBe(ONE_TASK_ID);
    await expect((rebound as DevPipelineStages).plan('text', '')).resolves.toBe('text');
    await expect((rebound as DevPipelineStages).implement(tasks[0] as PipelineTask)).resolves.toBe(
      'real+acceptance+workspace patch',
    );
  });

  it('does not change the stage set it was given', () => {
    const real = fakeStages();
    const before = { ...real };
    build('single-shot', real);
    expect(real).toEqual(before);
  });
});

# Three more ablation arms: a design note

**Status: a plan. Nothing here is built and no model has been called.** What
this page says about the pipeline was read in the nexus-agents source on
2027-01-01 (`src/pipeline/dev-pipeline.ts` on its main branch) and in
`src/arms.ts` here. Nothing was run to confirm it.

## Why these arms

The four arms that exist (`full`, `minus-research`, `minus-vote`, `minus-qa`)
each remove one stage from the whole pipeline. They can show that a stage adds
little. They cannot answer the question the ablation exists for: how much of the
result comes from the pipeline at all, and how much from one capable agent given
the problem. That needs a floor to compare against, and the smallest loop that
is more than the floor:

| Arm               | What runs                                                   | Question it answers                                   |
| ----------------- | ----------------------------------------------------------- | ----------------------------------------------------- |
| `single-shot`     | One implement call on the problem statement. Nothing else   | What does one agent do alone? The floor               |
| `worker-verifier` | The same call, then the QA review, with its revision rounds | What does a reviewer add to the floor?                |
| `minus-decompose` | The whole pipeline with the plan handed over as one task    | Does splitting a plan into tasks help on these tasks? |

`full` compared with `worker-verifier` is then the measure of research, plan and
vote together.

## How the pipeline makes this possible

An arm here is a copy of the real stage set with some stages replaced by stubs
that call no model. The pipeline calls, in order: `research(task)`,
`plan(task, research, feedback)`, `vote(plan, research)`, `decompose(plan)`,
then for each task `implement(task)` and `qaReview(task, implementation)`. A
failed review puts its feedback on the task and calls `implement` again, up to
`maxQaIterations` times. The security scan and the quality gate follow.

## The arms

**`single-shot`.** Stubs: `research` (empty context, as `minus-research` does
today), `plan`, `vote` (the stub of `minus-vote`), `decompose` and `qaReview`
(the stub of `minus-qa`). The `plan` stub returns the problem statement
unchanged and the `decompose` stub returns one task whose description is that
text. The implement stage then sees the problem statement and nothing produced
by a model.

**`worker-verifier`.** The same, with the real `qaReview`. The reviewer judges
the work against the one task, which is the problem statement.

**`minus-decompose`.** Stubs `decompose` only: one task whose description is the
approved plan. Research, plan and vote are real.

## What has to change

- `StubbedStage` gains `plan` and `decompose`, and the record's list of stubbed
  stages with it. An arm's record must name all of its stubs.
- The stubs are fixed functions of their input. They take no setting and call
  nothing.
- The one task needs an `assignedTo` role. Which role the real decompose stage
  gives a coding task is not yet read from the source; the stub must use that
  one, or the implement stage may route differently from the other arms and the
  comparison is spoiled.
- The record's task counts will read one task for these arms. That is true and
  must not be read as a result.

## What would make the comparison unfair, and the answer

- **A different prompt.** The implement stage wraps a task in its own prompt.
  In the floor arm that wrapper is still there. So `single-shot` is "one call of
  the pipeline's implement stage", not "the bare CLI". A bare-CLI arm is a
  different measurement and is not proposed here.
- **Time.** All arms get the same per-instance limit. A floor arm that finishes
  early is not given more attempts.
- **The scan and the gate** run in every arm, as now, so a patch is held to the
  same bar whichever arm wrote it.
- **The acceptance binding** is absent in every arm, as now.
- **Review rounds.** `worker-verifier` and `full` use the same
  `maxQaIterations`.
- **A stubbed vote is not an approval** and a stubbed review is not a pass.
  The existing rule stands: each record names its stubs, and the plan status of
  a stubbed vote reads as stubbed.

## What to check before building

1. That the implement stage takes everything it is given from the task: if it
   also reads research or the plan from somewhere the stubs do not reach, the
   floor is not a floor.
2. That an empty research context and an unvoted plan do not make a later stage
   refuse to run. A review agent read this for `minus-research`; it has not been
   run.
3. The role question above.
4. That the pipeline does not treat a one-task decomposition as a fault.

## Tests to write first

- Each new stub returns the fixed value for any input and calls nothing.
- `single-shot` and `worker-verifier` differ in exactly one stage.
- Every arm's list of stubs matches the stages that are in fact replaced, for
  all seven arms, checked by comparing each stage with the real set.
- An arm name that is not known is refused, as now.

## Cost

Each arm added multiplies the model calls of a batch. With seven arms a task
costs seven runs. The pilot stays at two arms. Which arms the larger run carries
is the owner's choice; the proposal is `full`, `worker-verifier` and
`single-shot` first, since those three answer the main question, and the
one-stage arms only if `full` beats `worker-verifier`.

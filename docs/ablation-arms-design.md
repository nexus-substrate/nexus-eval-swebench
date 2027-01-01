# Three more ablation arms: a design note

**Status: a plan, with two of its three open choices answered on 2027-01-01
(see the end); the time limit is open. The three arms are built in
`src/arms.ts` (`buildOneTaskArm`, `writePathsOf`) with tests on fake stages. The batch command and the scoring commands accept
their names beside the four older arms, and the process runner can run one.
None has run: every test uses a stand-in for the pipeline. Before any agent starts, the parent process lists the checkout's
top-level names (plain files and directories only; a link is left out),
works out the write paths, and refuses the run when there is no path or more
than the limit, recording which of the two it was. A name that is not text is
left out, and a checkout with more than 4096 top-level names is refused without
being listed. It passes the paths to the child and records the
write scope itself (how many paths, how many names left out); that field is
never taken from the child. With decompose stubbed the record takes a task
count only when it is one task. A record's stub list comes
from the arm's name, and what a child says of the plan, the vote rounds and the
review rounds is held to what its arm could have done. Other things a child
reports (that the run completed, that the security scan ran and passed, its
task counts where decompose is real) are still the child's word in every arm. None has run and no model has been called, and
nothing here authorises a run or a model call.** What this page says about the pipeline was read by review
agents in the nexus-agents source on its main branch on 2027-01-01, and in
`src/arms.ts` and `src/ablation-runner.ts` here. Nothing was run to confirm it.

## Why these arms

The four arms that exist (`full`, `minus-research`, `minus-vote`, `minus-qa`)
each remove one stage from the whole pipeline. They can show that a stage adds
little. They cannot answer the question the ablation exists for: how much of the
result comes from the pipeline at all, and how much from one capable agent given
the problem. That needs a floor to compare against, and the smallest loop that
is more than the floor:

| Arm               | What runs                                                   | Question it answers                                   |
| ----------------- | ----------------------------------------------------------- | ----------------------------------------------------- |
| `single-shot`     | One implement call on the task text. Nothing else           | What does one agent do alone? The floor               |
| `worker-verifier` | The same call, then the QA review, with its revision rounds | What does a reviewer add to the floor?                |
| `minus-decompose` | The whole pipeline with the plan handed over as one task    | Does splitting a plan into tasks help on these tasks? |

`full` compared with `worker-verifier` measures research, plan, vote and
decompose together. Decompose is more than splitting: it is where a model
chooses which files each task may write, and it is what lets several implement
calls run side by side, each with its own review.

## How the pipeline works, as read

An arm here is a copy of the real stage set with some stages replaced by stubs
that call no model. The pipeline calls, in order: `research(task)`,
`plan(task, research, feedback)`, `vote(plan, research)`, `decompose(plan)`,
then for each task `implement(task)` and `qaReview(task, implementation)`.

- The task text the pipeline starts from is built by this harness from the
  problem statement, with an instruction not to write tests. It is that text,
  not the bare problem statement, that a stub would pass on.
- `implement` reads only the task: its id, title, description, feedback, write
  targets and a research score. In `full` it never sees the issue or the plan,
  only what decompose wrote into the task.
- A failed review puts its feedback on the task and `implement` runs again.
  `implement` runs at most `maxQaIterations` times in all, three by default.
- The reviewer is shown the task's title and the first 3000 characters of what
  `implement` returned. It is not shown the task's description.
- Decompose always gives a task the `coder` role, and nothing routes on the
  role.
- One task is not a fault in the pipeline's loop, and there is no length limit
  on a description. When the real decompose cannot parse a model's answer it
  falls back to one task whose write paths are unmeasured, and the decompose
  stage itself then throws. So a one-task result comes only from a parsed
  answer.
- A stubbed plan is reported by the record as stubbed. No stage refuses an empty
  research context or a stubbed vote.

## What a one-task arm may write: the choice and the answer

`implement` refuses a task whose write paths are missing, unmeasured or an empty
list, and makes no call at all for a task that declares it writes nothing. The whole checkout is not accepted as
a path. In the real pipeline a model picks those paths during decompose.

So none of the three arms can be built from a fixed stub. Each needs an answer
to "which paths may the one task write", and each answer changes what the arm
measures:

| Answer                                                            | Cost                                                                                         |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| A rule per task: every top-level entry of the checkout            | No model. The floor arm may write more widely than any task in `full` may                    |
| A change in nexus-agents to accept the whole checkout as a target | A change to a safety limit of the pipeline, for a measurement. Needs its own review and vote |
| One small model call that only names paths                        | The floor is no longer one call, and that call is a piece of decompose                       |
| Use the real decompose and keep only the first task's paths       | Same objection, and it throws work away                                                      |

The first was the proposal, because it adds no model and changes nothing
upstream. The implement stage's check on a path looks only at its
spelling: a relative path with no empty, `.` or `..` part and none of a few
characters (backslash, colon, dollar sign, a leading tilde, control characters).
It does not ask whether the path is a file or a directory, so the name of a
top-level directory passes and the rule can be built. A top-level entry whose
name holds one of those characters would make the stage refuse the task; the
stub has to leave such an entry out and the record has to say it did. The scope each arm was given goes into the record, so a reader can see
that the floor arm had the wider one. The owner agreed to the first on
2027-01-01, as "every top-level entry of the checkout". The agent has added
exceptions, which are its own and not the owner's: an entry the path check
would refuse; `.git` and any name that starts with it however it is spelled
(`.github`, `.gitmodules` and `.gitignore` among them); a name with a control or
format character or longer than 255 characters. A checkout with more than 256
names left is refused, not given a shorter list. The paths are given to the
implement stage in its prompt; leaving a name out keeps it out of that prompt
and out of the record, and is not a barrier.

## The arms, given an answer to that

**`single-shot`.** Stubs: `research` (empty context, as `minus-research` does
today), `plan`, `vote` (the stub of `minus-vote`), `decompose` and `qaReview`
(the stub of `minus-qa`). The `plan` stub returns the task text unchanged. The
`decompose` stub returns one task with a fixed id, the `coder` role, that text
as its description, the start of that text as its title, and the write paths
from the rule.

**`worker-verifier`.** The same, with the real `qaReview`. Because the reviewer
sees the title and not the description, a fixed title would leave it judging the
work against nothing. So in all three arms the title carries the start of the
task text: its first 200 characters, with control and format characters dropped
and runs of space made one. In `full` the reviewer
sees a title a model wrote for a sub-task, so the two reviewers are not judging
the same thing; this cannot be removed, only stated.

**`minus-decompose`.** Stubs `decompose` only: one task whose description is the
approved plan. Research, plan and vote are real.

## What has to change here

- `StubbedStage` gains `plan` and `decompose`, and the record's list of stubbed
  stages with it. An arm's record names all of its stubs.
- The record gains the write scope the arm's task was given.
- The stubs are fixed functions of their input. They take no setting and call
  nothing.
- The new arms stay behind the same acknowledgement as the old ones and stay out
  of the package entry. Any table that shows them beside `full` prints each
  arm's list of stubs.

## Where the arms are not alike, and what is done about it

- **The prompt.** The implement stage wraps a task in its own prompt. In the
  floor arm that wrapper is still there. `single-shot` is "one call of the
  pipeline's implement stage", not "the bare CLI". A bare-CLI arm is a different
  measurement and is not proposed here.
- **What the worker is told.** In the floor arm it gets the task text. In `full`
  it gets a sub-task a model wrote and never the issue. That difference is the
  thing being measured.
- **Time.** The stage time limit applies to each stage call. `full` gets one
  limit per task and may run several tasks side by side; a one-task arm gets one
  limit for the whole job. The per-instance limit is the same for every arm.
  Whether a one-task arm should have a longer stage limit is not decided. The
  harness sets no stage limit today, the pipeline caps one at its own guard,
  and the record does not store the limit a run had; a per-arm limit needs a
  change here first.
- **One failure is the whole run.** An implement call that fails or times out
  drops its task. With one task nothing is left, and the security scan and the
  quality gate are skipped. The record already tells a run with no patch from
  one with a patch.
- **The scan and the gate.** The scan runs in every arm when implement did not
  throw. The quality gate is off unless a batch turns it on, and a batch turns
  it on for all arms or none. Review differs by arm; that is the point.
- **Review rounds** reuse the same working copy in every arm, and
  `worker-verifier` and `full` use the same `maxQaIterations`.
- **The acceptance binding** is absent in every arm, as now.
- **A stubbed vote is not an approval** and a stubbed review is not a pass.
  Each record names its stubs, and the plan status of a stubbed vote reads as
  stubbed.
- **Untrusted text.** In the floor arm the task text, which comes from a public
  issue, reaches the call that can write files with no model in between, and the
  vote stub marks it approved inside the pipeline. No stage cleans task text in
  any arm, so the trust level does not change, but nothing has looked at the
  text either. The runs stay inside the machine the runbook describes.

## A refusal is not a failed run

A repository can make a one-task arm unrunnable where the other arms run: more
than 256 top-level names, or nothing but names that are left out. Such a run is
recorded as refused, with the reason and the counts, and it has an empty patch
like a run that produced nothing. A table of results must therefore count
refusals by arm and compare arms only on the tasks that ran in all of them;
otherwise a one-task arm is marked down for tasks it was never given. The
scoring preparation marks such a run `refused`, apart from `empty_patch`,
counts the states by arm, and lists the instances refused in any arm
(`refusedInstances` in its summary). It does not make the table: whoever does
must leave those instances out of every arm's total, and give the count of
refusals per arm beside the table. The list is what the run machine's file
claims, not a measurement: a line is taken as a refusal only when it reads as
the harness writes one, and a line forged to that shape cannot be told from a
real one. A refusal rate that differs sharply between arms is a reason to work
the refusals out again from the checkouts.

The names that are taken go into the implement stage's prompt as they are,
spaces and punctuation included, and a repository chooses its own names. They
are one more piece of untrusted text in that prompt, beside the task text.

## Found on the way, about an arm that exists

`minus-research` stubs the research stage, but the pipeline still gives later
stages what it recalls from earlier research and other stored context. On a
machine that has run nexus-agents before, that arm is not free of research. A
run in a fresh machine with an empty home has nothing to recall, which is how
the runbook sets it up; the record does not yet prove it.

## Tests to write first

- Each new stub returns the fixed value for any input and calls nothing.
- The one task carries write paths that the implement stage's own check
  accepts, for a checkout with one entry and with many. A checkout with no
  entry the check accepts gives no path to name: the arm records that it could
  not run, and does not run.
- `single-shot` and `worker-verifier` differ in exactly one stage.
- Every arm's list of stubs matches the stages that are in fact replaced, for
  all seven arms, checked by comparing each stage with the real set.
- An arm name that is not known is refused, as now.

## Cost

Each arm added multiplies the model calls of a batch. With seven arms a task
costs seven runs. The pilot stays at two arms. The larger run carries `full`,
`worker-verifier` and `single-shot` first, since those three answer the main
question, and the one-stage arms only if `full` beats `worker-verifier`. The
owner agreed to this on 2027-01-01. How many tasks it carries is not decided.
The agent will propose sizes; no run starts without the owner's approval of
that run.

## The owner's answers, 2027-01-01

The agent asked for three decisions and gave a recommendation for two. The
owner wrote "I agree with your recommendation".

1. **What a one-task arm may write:** every top-level entry of the checkout.
   Agreed. (The exceptions listed under "What a one-task arm may write" are the
   agent's additions.)
2. **Which arms the larger run carries:** `full`, `worker-verifier` and
   `single-shot` first. Agreed. The agent had added, in an earlier message, that
   the one-stage arms come only if `full` beats `worker-verifier`; it reads the
   agreement as covering that too.
3. **Whether a one-task arm gets a longer stage time limit:** the agent gave no
   recommendation, so this is not answered. Open until the owner rules.

Nothing in this section authorises a run or a model call.

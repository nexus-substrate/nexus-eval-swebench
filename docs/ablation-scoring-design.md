# Scoring ablation patches: a design note

**Status: a plan, with its first two steps built. No scoring has been done and
no command of the evaluation tool has been run.** Steps 1 and 2 exist as
`nexus-eval-ablation-score-prep` (`src/ablation-score-prep.ts`, with the checks
in `src/ablation-scoring.ts`): it reads `outcomes.jsonl`, takes the batch from
the caller's own task file, and writes the predictions to score, a short
checked record per run, and the state of every run. It has been run on made-up
files only, never on a batch's results. The records it writes hold a few
checked fields, not the whole record of a run; a join to the full records is
not built. What this page says about this repository was checked against its code.
What it says about the evaluation tool was read in the tool's source at one
fixed commit on 2027-01-01, by an agent that ran none of it; every such
statement is what the code says, not what was seen to happen. What it says
about the dataset was read on its web page the same day.

## The gap

A batch writes `predictions-<arm>.jsonl`: one line per finished run with
`instance_id`, `model_name_or_path` and `model_patch`. That is the shape the
SWE-bench evaluation is documented to take (not checked against the fork). Nothing in this repository runs that evaluation, so a run
records that a patch was produced, not that it is right. Until this is closed
no arm can be compared with another on the one measure that matters.

## What the dataset offers

From the dataset page of `nebius/SWE-rebench-leaderboard`, read on 2027-01-01:
each row carries `test_patch`, `FAIL_TO_PASS`, `PASS_TO_PASS`, `install_config`,
`docker_image` and `image_name`, beside the fields the agents are given.

From the README of the dataset authors' fork of the SWE-bench evaluation
(`SWE-rebench/SWE-bench-fork`, MIT license), not checked:

- It is run as `python -m swebench.harness.run_evaluation` with
  `--dataset_name nebius/SWE-rebench-leaderboard`, a predictions path, a run id,
  `--cache_level instance` and `--namespace "swerebench"`. The README shows that
  command under a heading about pre-built images and does not explain the flag.
- `--predictions_path gold` scores the reference fix itself.
- It inherits the upstream requirements: x86_64, Docker, about 120 GB of free
  disk, 16 GB of memory and 8 cores for a full set.

From the fork's source at commit `e4907b7a90eafaa1f0a6428fd04fe31cdd8b4284`
(2026-06-03), as an agent read it on 2027-01-01 without running any of it. Paths
are under `swebench/harness/`.

- **Dataset.** `--split` defaults to `test` and takes one split. A local `.json`
  or `.jsonl` file of rows is accepted in place of a dataset name, and the split
  is then ignored (`utils.py`). So scoring can be given its own file of the
  picked rows and needs no dataset download when it runs.
- **Scope.** `gold` with no instance ids scores every row. An instance id that
  is not in the rows, and a prediction for one that is not, each stop the run
  before any container starts.
- **A run id is used once.** A task that already has a report under the run id
  is skipped without a word.
- **Images.** A row's `image_name`, when it has one, is used as it stands; the
  namespace and tag flags are then ignored (`test_spec/test_spec.py`). The name
  is handed to the container engine unchanged, so a name with a digest should
  pass through; that was not tried. An image is pulled only when it is not
  there already. Nothing turns building off: an empty namespace makes the tool
  build base images even for rows that name an image, and the default cache
  level removes a digest-named image after its run.
- **The container** (`docker_build.py`) runs as root on the engine's default
  network, with no limit on memory, processes or CPU, not privileged and with
  nothing mounted. It is given the Linux capabilities the row asks for
  (`docker_specs.run_args.cap_add`): the dataset decides them.
- **The host can reach out too.** Building a task's test script can fetch a
  requirements or environment file from GitHub on the host, even when the image
  is already there (`test_spec/python.py`).
- **Applying a patch** (`eval.py`) tries `git apply`, then `git apply --reject`,
  then `patch --fuzz=5`. The tool's log for the task gets one line when a patch
  applied and another when every try failed; after that there is no test output
  and no report for the task.
- **A timeout** kills the test command. The tool's log for the task gets a line
  saying the test timed out, and the test output gets another. There is no
  report for the task.
- **Time limit.** `--timeout`, 1800 seconds by default, is the only limit the
  tool sets. `--max_workers` defaults to 4.
- **Predictions.** `model_name_or_path` becomes a directory name with only the
  slash replaced. A prediction with an empty patch is not run and is listed as
  such.
- **Per-task files** are written under
  `logs/run_evaluation/<run id>/<model>/<instance id>/`: the tool's log, the
  patch, the test script, the test output and `report.json`. The report holds,
  under the instance id, `patch_is_None`, `patch_exists`,
  `patch_successfully_applied`, `resolved` and, when the test log could be
  graded, `tests_status` with the four lists of tests. The third of those means
  "the test log could be graded", not what its name says.
- **The summary** is `<model>.<run id>.json`, always in the working directory:
  the report-directory flag is not used. It holds counts and lists of ids
  (completed, incomplete, empty patch, submitted, resolved, unresolved, error)
  and `schema_version` 2. A failed apply and a timeout are both under error.

Still not known: whether the pilot's three rows in `test` equal their rows in
`2026_03`; whether the image exists for each, and its size; whether their tests
need the network; whether the container engine's Python library really accepts a
name with a digest; whether the lines the tool writes to its own log can be
imitated there by text a patch controls, such as a file name echoed by
`git apply`; whether this commit matches the dataset as it is today.

## The plan

**Score on a second machine, never on the one that made the patches.** The
machine that runs the agents holds subscription logins and runs code from task
repositories. Scoring runs more of that code (the repository's tests, with the
agent's patch applied) and needs Docker and the reference tests. Keeping the two
apart means this harness never places the reference tests on the agent machine,
and the test run never sits beside a login. It does not hide the tests: they are
public, and the agent machine has internet.

**The scoring machine is treated as lost to the code it runs.** A patch is
written by an agent that a task repository can steer, and scoring executes it. A
test can escape its container, and whoever drives Docker is root on the machine.
So the scoring machine is a virtual machine made for this, with the network
guard of the pilot runbook, no shared folder, no login, no key and nothing of
the owner's. No agent session runs on it.

**Nothing from scoring reaches the agent machine.** Results go from the agent
machine to the laptop and from there to the scoring machine; scores come back to
the laptop only. No report, score or dataset row enters the agent machine, on a
first run or a resumed one.

1. **Bring the results out** as the runbook's step 8 does, as plain files. The
   fingerprint covers `outcomes.jsonl` only, and the value it is compared with
   comes out of the same machine in the same copy, so a match shows the files
   agree with each other, not that nothing altered them. The predictions given
   to scoring, and the records joined to at the end, are rebuilt on the laptop
   from `outcomes.jsonl`, not taken from the files that came out beside it. The predictions are rebuilt by `nexus-eval-ablation-score-prep`; the full
   records are not, and it writes a short checked record instead.
2. **Check the file's shape.** In this repository's own code, before any other
   tool reads it: the three fields and no others; an instance id from the
   batch's task list; a `model_name_or_path` that is exactly the name this
   harness gives one of the batch's arms (`nexus-agents+<arm>`); a size limit.
   The tool uses that name as a directory name with only the slash replaced, so
   the name and the run id are both matched exactly against a fixed list. A line that fails is recorded as
   unscored with the reason; it is not dropped. A run with an empty patch is
   recorded as `empty_patch` here and is not sent to scoring. This protects the
   tools that read the file. The patch itself stays hostile and is contained
   only by the machine.
3. **Pin the evaluation.** One commit of the fork, installed in a fresh Python
   environment from a lock file with hashes. The rows of the picked tasks are
   kept in a file of our own, compared with the pick, and given to the tool as
   a local file, so nothing is loaded from the dataset when it runs. A row that
   asks for any Linux capability is refused before anything runs. Each image is
   pulled once by the name in its row; the digest it resolved to goes into the
   scoring record, and the row's `image_name` in our file is rewritten to name
   that digest, so every later run asks for it. Whether the engine's library
   takes such a name is the first thing to try. The namespace flag is always
   given a value and the cache level is set to keep instance images, since the
   other settings build or delete. If a digest changes, the reference-fix run
   is done again. A digest fixes which image runs, not who built it: the images
   are built by the dataset authors, and the first digest is taken on trust
   from a tag.
4. **Fetch first, then close the network.** The images are fetched before any
   patch is on the machine; then outbound traffic is closed on the host, where
   the machine cannot reopen it. The tool sets no network of its own for a test
   container, so this is the only thing between a test and the internet. A task
   whose image is missing is reported as unusable. So is a task whose tests
   need the network, and a task for which the tool itself tries to fetch a file
   on the host, with the cause recorded.
5. **Prove the setup on the reference fix first.** Run the evaluation with
   `gold` on the picked tasks, with the network closed as it will be for the
   patches. A task whose reference fix does not pass cannot score anything and
   is reported as unusable, with the count. No agent patch is scored until this
   has been done.
6. **Score each arm's file** from a working directory made for that run, with a
   run id never used before, one worker, and its instances named. The tool's
   time limit is the only limit it sets: memory, processes and disk have to
   come from the container engine's own settings or from the size of the
   machine; how is open, so today only time would be limited.
7. **Read the report into a record of our own** rather than trusting its
   summary: per task and arm, one of `resolved`, `unresolved`, `empty_patch`,
   `patch_did_not_apply`, `timeout`, `error`, `unusable_task`, `unscored`,
   `not_run`. `not_run` is a task and arm the batch never finished, so it has no
   line in `outcomes.jsonl`. The tool's summary lists a failed apply and a timeout alike
   under error, and writes no report for either. Its own log for the task has a
   line for each, so the reader tells them apart there, and records `error`
   when it finds neither. A line is trusted only in the tool's own log, never
   in test output, which a patch controls; whether a patch can put a matching
   line into the tool's log is not yet known, so the reader matches a whole
   line in the form the tool writes and no looser. `resolved` is taken from the
   task's own report, and a report that says resolved while the summary does
   not, or the other way round, is a fault. The tool's text is not copied into
   the record. An empty file, a missing task or a report that cannot be
   parsed is a failure of the scoring step, not zero resolved. Reports and logs
   hold test output that a patch controls: they come out as plain files, as in
   the runbook's step 8, and are read as text.
8. **Join by instance id and arm**, on the laptop, to the records rebuilt in
   step 1.

## What a score will and will not mean

- A patch can pass the listed tests and still be wrong, and a right patch can
  fail them when the tests expect the reference fix's exact shape. The score is
  "the listed tests pass", nothing more.
- Tests that fail now and then exist in collected task sets. Step 5 catches a
  task that fails outright, not one that fails sometimes. Scoring a patch twice
  and reporting disagreement is the cheap check; it is part of the plan for the
  larger run and skipped for the pilot.
- The pilot's release-date rule is relaxed, so a resolved task there may be a
  remembered fix. The pilot's scores test this machinery and say nothing about
  the arms.
- Three tasks cannot separate two arms whatever the scores are.

## What it costs

No model is called. It needs a machine with Docker, disk for the images (size
per image not known) and time for each repository's tests. For the pilot that
is up to six patches (an empty one is not scored) plus three reference runs.

## Order of work

1. Read the fork's code at one commit: done, for the commit named above. Find
   out what is still not known: image existence and size by asking the
   registry, the rest by trying on the scoring machine. No run yet.
2. Build the rebuild from `outcomes.jsonl` (step 1) and the predictions check
   (step 2): done. Build the record reader (steps 7 and 8) in this repository,
   with tests against made-up reports, including the empty and unreadable
   cases, now that the report's form is known at one commit. No Docker needed.
3. Write the scoring machine's steps into a runbook, as a draft.
4. The owner carries out the reference-fix run by hand.
5. Only then score pilot patches, if a pilot has produced any.

## Open choices for the owner

- Where scoring runs: a second virtual machine on the same laptop keeps
  everything local; it needs the disk, and an escape from it reaches the laptop
  as one from the agent machine would.
- Whether the larger run scores each patch twice.

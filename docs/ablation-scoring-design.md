# Scoring ablation patches: a design note

**Status: a plan. Nothing here is built and no command on this page has been
run.** Statements about other projects are marked with where they come from;
those marked "not checked" were read on a web page on 2027-01-01 and not tried.

## The gap

A batch writes `predictions-<arm>.jsonl`: one line per task with `instance_id`,
`model_name_or_path` and `model_patch`. That is the shape the SWE-bench
evaluation takes. Nothing in this repository runs that evaluation, so a run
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
  `--cache_level instance` and `--namespace "swerebench"`, which the README
  describes as the way to use pre-built images.
- `--predictions_path gold` scores the reference fix itself.
- It inherits the upstream requirements: x86_64, Docker, about 120 GB of free
  disk, 16 GB of memory and 8 cores for a full set.

Not known, and the first things to find out: which split the evaluation reads
and how to point it at `2026_03`; whether the pre-built image exists for each
picked task; the size of one image; the exact name and fields of the report it
writes; which revision of the fork matches the dataset as it is today.

## The plan

**Score on a second machine, never on the one that made the patches.** The
machine that runs the agents holds subscription logins and runs code from task
repositories. Scoring runs more of that code (the repository's tests, with the
agent's patch applied) and needs Docker and the reference tests. Keeping the two
apart means the reference tests never sit where an agent could read them, and
the test run never sits beside a login. The scoring machine holds no login of
any kind and no key.

1. **Bring the predictions out** as the runbook already does for results: plain
   files, with the fingerprint checked.
2. **Treat every patch as hostile text.** Before anything else reads it, check
   each line of the predictions file in this repository's own code: the three
   fields and no others, an instance id from the batch's task list, an arm name
   from the batch, a size limit. A line that fails is recorded as unscored with
   the reason; it is not dropped.
3. **Pin the evaluation.** One commit of the fork, installed in a fresh Python
   environment from a lock file with hashes. The image for each task is pulled
   by digest, and the digests are written into the scoring record.
4. **Prove the setup on the reference fix first.** Run the evaluation with
   `gold` on the picked tasks. A task whose reference fix does not pass cannot
   score anything and is reported as unusable, with the count. No agent patch is
   scored until this has been done.
5. **Score each arm's file** with its own run id, one worker, and the network
   closed to the test containers if the evaluation allows it (not known).
6. **Read the report into a record of our own** rather than trusting its
   summary: per task and arm, one of `resolved`, `unresolved`, `empty_patch`,
   `patch_did_not_apply`, `error`, `unusable_task`, `unscored`. An empty file,
   a missing task or a report that cannot be parsed is a failure of the scoring
   step, not zero resolved.
7. **Join by instance id and arm** to `records.jsonl`, and refuse to join when
   the predictions fingerprint differs from the one the batch printed.

## What a score will and will not mean

- A patch can pass the listed tests and still be wrong, and a right patch can
  fail them when the tests expect the reference fix's exact shape. The score is
  "the listed tests pass", nothing more.
- Tests that fail now and then exist in collected task sets. Step 4 catches a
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
is six patches plus three reference runs.

## Order of work

1. Find out the unknowns above by reading the fork's code at one commit; write
   them into this note. No run.
2. Build the predictions check (step 2) and the record reader (steps 6 and 7)
   in this repository, with tests against made-up reports, including the empty
   and unreadable cases. No Docker needed.
3. Write the scoring machine's steps into a runbook, as a draft.
4. The owner, or a session on his machine, carries out the reference-fix run.
5. Only then score pilot patches, if a pilot has produced any.

## Open choices for the owner

- Where scoring runs: a second virtual machine on the same laptop is enough and
  keeps everything local; it needs the disk.
- Whether the larger run scores each patch twice.

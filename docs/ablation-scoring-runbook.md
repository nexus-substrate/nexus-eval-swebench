# Scoring the pilot's patches: a draft runbook

**Status: a draft that has never been carried out.** No scoring machine has been
made, no image has been fetched, the evaluation tool has not been run by this
project, and no patch has been scored. The tool's behaviour described here was
read from its source at one commit and not tried. Several steps have no command
of ours yet and are marked **not built**; until they are, this cannot be
followed end to end. Read `docs/ablation-scoring-design.md` first: it gives the
reasons, and this file only orders the steps 3 to 6 of its plan.

It takes over where `docs/ablation-vm-runbook.md` ends, after "Getting the
results ready for scoring" has written `~/ablation/pilot-scoring/` on the laptop.

## What is fixed

- **The tool.** `SWE-rebench/SWE-bench-fork` at commit
  `e4907b7a90eafaa1f0a6428fd04fe31cdd8b4284`. Everything below was read at that
  commit. At another commit, read it again before trusting any line here.
- **Three machines, one direction.** Results go from the agent machine to the
  laptop and from the laptop to the scoring machine. Verdicts come back to the
  laptop only. Nothing from scoring goes to the agent machine, ever.
- **The scoring machine is treated as lost to the code it runs.** It runs a
  task repository's tests with an agent's patch applied, as root in a
  container, and whoever drives the container engine is root on the machine. It
  holds no login, no key, no shared folder and nothing of the owner's, and no
  agent session runs on it.

## Who does what

The owner makes the scoring machine and closes its network from the laptop. No
agent session does either, and none runs on the scoring machine.

## S1. Make the scoring machine, on the laptop

A second virtual machine, apart from the agent machine, made the same way as in
step 2 of the pilot runbook, with Docker and Python 3.10 or later (the tool
asks for 3.10). Size its disk for the images: their sizes are not known yet.
Its memory and disk are the only limit on a test besides time, since the tool
sets none on a container.

## S2. Install the tool at the pinned commit, in the machine

Fetch the repository, check out the commit above and confirm `git rev-parse
HEAD` prints it. Install it into a fresh Python environment.

**Not built:** a lock file with hashes for the tool's dependencies. Without
one, the install takes whatever versions the index serves that day, and the run
is not repeatable. Write down `pip freeze` at the least.

## S3. Make the rows file, on the laptop — not built

The tool accepts a local `.json` or `.jsonl` file of rows as `--dataset_name`,
and then loads nothing from the dataset. That file has to be made and checked
by a command this repository does not have yet. It must:

- hold exactly the picked tasks, each row compared with the pick on every field
  but the image name;
- refuse a row that asks for any Linux capability (the tool passes a row's
  `cap_add` to the container);
- refuse a row that names no image, since the tool would build one;
- refuse a row for which the tool would fetch a requirements or environment
  file itself, since that fetch happens on the host and, with the network
  closed, ends the whole call.

Passing these does not make a row safe. Its commands run as root in the
container, so a row is trusted as much as its image.

## S4. Fetch the images, then record their digests — partly not built

With the network still open and **no patch on the machine yet**, pull each
row's image by the name in the row. Record the digest each name resolved to,
beside the name. Then rewrite the row's `image_name` in the rows file to the
same repository at that digest, so every later run asks for exactly that image.

**Not built:** the command that does the rewrite. **Not known:** whether the
container engine's Python library accepts a name with a digest where the tool
uses it. Try this first; if it does not, this plan needs changing before
anything is scored.

A digest fixes which image runs, not who built it. The first digest is taken on
trust from a tag.

## S5. Close the network, from the laptop

Refuse the scoring machine's outbound traffic from the laptop that hosts it,
where the machine cannot undo it: the internet, the local network and the
laptop itself. Refuse, do not silently drop, or the tool waits. The tool gives
a test container the engine's default network, so this is the only thing
between a test and everything else. The guard in the pilot runbook is an
untested starting point for this and is no more tested here.

Check from inside the machine that an outbound connection is refused before
going on.

## S6. Prove the setup on the reference fix

Only now copy the rows file to the machine. From a new, empty working directory:

```sh
python -m swebench.harness.run_evaluation \
  --dataset_name /srv/scoring/rows.jsonl \
  --predictions_path gold \
  --instance_ids <id> <id> <id> \
  --run_id gold-<date>-1 \
  --namespace <the registry namespace of the rows' images> \
  --cache_level instance \
  --max_workers 1 \
  --timeout 1800
```

Why each setting, as read in the source:

- `--instance_ids` always. `gold` without ids scores every row of the file.
- `--run_id` never used before. A task with a report under the same run id is
  skipped, not run again.
- `--namespace` always given a value: with an empty one the tool builds images.
- `--cache_level instance`: the default level may delete an image after use.
- `--timeout` is whole seconds, 1800 by default, and is the only limit the tool
  sets on a test.
- The summary is written to the working directory whatever `--report_dir`
  says, so the working directory is the run's directory.

A task whose reference fix is not resolved here cannot score any patch. Report
it as unusable, with the count, and leave it out of every arm. So is a task
whose image is missing or whose tests need the network. **No agent patch is
scored until this step has passed for the tasks that remain.**

## S7. Score one arm at a time

Copy one arm's `predictions-<arm>.jsonl` from `~/ablation/pilot-scoring/` to the
machine. The patches in it are hostile text; score-prep checked the file's
shape, not its patches. For each arm, from its own new working directory:

```sh
python -m swebench.harness.run_evaluation \
  --dataset_name /srv/scoring/rows.jsonl \
  --predictions_path /srv/scoring/predictions-<arm>.jsonl \
  --instance_ids <the ids in that file that passed S6> \
  --run_id <arm>-<date>-1 \
  --namespace <as above> --cache_level instance --max_workers 1 --timeout 1800
```

An id that is in `--instance_ids` and not in the rows file, or not in the
predictions, ends the call with an error. An arm whose predictions file is
empty has nothing to score: skip it.

If an image's digest has changed since S4, stop and do S6 again.

## S8. Bring the run out and read it, on the laptop

Bring each run's working directory out as plain files, the way step 8 of the
pilot runbook brings results out, and treat it the same way: text written on a
machine that ran hostile code. Then, per arm:

```sh
node ~/nexus-eval-swebench/dist/ablation-score-read-main.js \
  --run-dir <the run's working directory> --run-id <arm>-<date>-1 --arm <arm> \
  --runs ~/ablation/pilot-scoring/runs.jsonl --timeout 1800 \
  --out ~/ablation/pilot-verdicts-<arm>
```

Give `--timeout` the same number the run was given. This command has been run
on made-up files only. It writes a verdict for each submitted patch and nothing
for a run that was never submitted.

Revert the scoring machine to a snapshot taken before any patch was on it.

## What this does not give you

- **A table.** Nothing joins the verdicts to the runs that were not submitted
  (`empty_patch`, `refused`, `unscored`, `not_run`), drops unusable tasks and
  tasks refused in any arm from every arm, or compares arms. Not built.
- **Proof that a resolved verdict is true.** Grading reads test output that the
  patch's own code can write. A patch that forges passing output cannot be
  told from one that passes.
- **Limits on a test's memory, processes or disk.** Only time is limited.
- **Anything about the arms.** Three tasks cannot separate them.

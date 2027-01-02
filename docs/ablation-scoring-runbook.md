# Scoring the pilot's patches: a draft runbook

**Status: a draft that has never been carried out.** No scoring machine has been
made, no image has been fetched, the evaluation tool has not been run by this
project, and no patch has been scored. The tool's behaviour described here was
read from its source at one commit and not tried. The network guard has
been tried on stand-in networks only, never on the laptop. The commands of ours have been run on made-up files only. Read `docs/ablation-scoring-design.md` first: it gives the
reasons, and this file only orders steps 3 to 8 of its plan.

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
  agent session runs on it. A virtual machine is not a wall: code that escapes
  it reaches the laptop, and through the laptop the agent machine's logins.
- **The network is never open while a patch is on the machine.** Once a
  predictions file or a run's directory is on the scoring machine, its network
  stays closed until the machine has been reverted to the clean snapshot of S5.
  Anything that needs the network again (an image, a changed digest) waits for
  that revert.

## Who does what

The owner makes the scoring machine and closes its network from the laptop. No
agent session does either, and none runs on the scoring machine.

## S1. Make the scoring machine, on the laptop

A second virtual machine, apart from the agent machine, on a network and bridge
of its own, with Docker and Python 3.12 on x86-64 (the tool
asks for 3.10 or later; the lock file of S2 is made for 3.12). Follow this page
and not the pilot runbook's commands, which would put the machine on the agent
machine's network. No CLI sign-in, no `docker login`, no registry or dataset token, ever.
Size its disk for the images: their sizes are not known yet. Its memory and
disk are the only limit on a test besides time, since the tool sets none on a
container.

Its network and its guard are in `scoring/guard/` of this repository. The guard
is a table of firewall rules on the laptop, `scoring_guard`, in two states:
`open.nft` leaves public addresses open to the machine and refuses it the laptop
and the local network; `closed.nft` refuses it everything. Both drop any packet
that does not come from the machine's one address. A network reached through a
VPN of the laptop's can have public addresses too: turn the VPN off.

Read `test.py` before running it as root; it changes nothing outside network
namespaces of its own. Load the guard before the machine's network exists:

```sh
cd ~/nexus-eval-swebench/scoring/guard
sudo python3 test.py                      # must end "all as wanted"
sudo nft -f open.nft
virsh net-define network.xml && virsh net-start scoring-net
ssh-keygen -t ed25519 -f ~/.ssh/scoring   # a key for this machine and nothing else
virt-install --name scoring --memory 8192 --vcpus 4 --import \
  --disk size=<GB>,backing_store=/var/lib/libvirt/images/<ubuntu-cloud-image>.img,backing_format=qcow2 \
  --cloud-init user-data=user-data.yaml,network-config=network-config.yaml \
  --network network=scoring-net,port.isolated=yes --osinfo <name from `virt-install --osinfo list`> \
  --graphics none --noautoconsole
virsh domiflist scoring                   # must show one interface, on scoring-net
```

`user-data.yaml` is yours to write: one user, `admin`, with sudo and the public
half of that key. These `virsh` and `virt-install` lines are untested.

Do not set the network or the machine to start by themselves: rules loaded by
hand are gone after the laptop restarts, and the network would then come up with
no guard. After a restart, load the guard of the step you are in, and only then
start the network. The guard has a table and a bridge of its own, and loading it
leaves the agent machine's guard alone. Do not edit the files of one into the
other.

Copy `check.py` to the machine, and look at the guard from inside before going
on. Give it the laptop's own address on the local network:

```sh
python3 check.py open <laptop address>    # must exit 0
```

It asks with packets that only the guard refuses in the way it does, so a place
where nothing listens does not pass for a guarded one. It cannot see every
rule, the one against forged packets among them: `sudo ./loaded.sh open` on the
laptop compares them all with the file, and must exit 0 too. `test.py` shows what the
rules do by themselves; only `check.py` shows how they get on with the laptop's
other firewall rules, and on a real laptop it has never been tried. If anything
is not as it should be, stop: do not loosen the guard to get on.

## S2. Install the tool at the pinned commit, in the machine

The same user, `admin`, does everything in the machine from here to S8. It needs
`git` and `python3.12-venv`, a directory of its own at `/srv/scoring`, and the
right to use the container engine, which is the same as being root there. Copy
`scoring/evaluation-tool.lock` of this repository to `/srv/scoring/`, then:

```sh
(
  set -e
  commit=e4907b7a90eafaa1f0a6428fd04fe31cdd8b4284
  cd /srv/scoring
  git clone https://github.com/SWE-rebench/SWE-bench-fork swe-bench-fork
  git -C swe-bench-fork checkout --detach "$commit"
  test "$(git -C swe-bench-fork rev-parse HEAD)" = "$commit"
  python3.12 -m venv venv
  venv/bin/pip --version
  venv/bin/pip install --require-hashes --only-binary :all: --no-deps -r evaluation-tool.lock
  venv/bin/pip check
)
```

It stops at the first thing that fails. Write down the version of `pip` it
prints: that one comes with the machine and is not locked.

The lock names every package the tool needs, each at one version with the
hashes of its files, and `pip` refuses anything else. The packages the tool uses
by name are those that were current when its commit was made. Only packages with
a published fault were taken to later versions, as of 2026-12-25. Two known
faults are left, in `datasets` and `fsspec`, which cannot be moved without going
to a new major version of `datasets`; both are in ways of loading data that a
local rows file does not use. New faults will be published: `scoring/lock.sh`
makes the lock and says how to look for them. The install has been tried on
another machine; the tool has not been run with these packages.

The tool itself is not installed, so nothing of it is built: S6 and S7 run it
from its checkout. `-P` in those commands keeps Python from taking a file in the
working directory for a module. The tool also reads a `.env` file when it finds
one above its checkout: there must be none in `/srv/scoring` or `/srv`.

## S3. Make the rows file, on the laptop

The tool accepts a local `.json` or `.jsonl` file of rows as `--dataset_name`,
and then loads nothing from the dataset. `nexus-eval-ablation-score-rows` makes
that file. **It has been run on made-up rows only.** Give it the full rows the
pick was made from and the `selection.json` the pick wrote:

```sh
node ~/nexus-eval-swebench/dist/ablation-score-rows-main.js \
  --rows <the full rows file the pick read> \
  --selection ~/ablation/pilot-pick/selection.json --out ~/ablation/pilot-rows
```

It refuses rows whose fingerprint is not the one the pick recorded, so the rows
are the ones the pick was made from and not a later state of the dataset. It
writes `rows.jsonl` with the picked rows, whole, `images.txt` with the names of
their images, and `rows-record.json`, and
leaves out, with a reason:

- a row with no `install_config`: the tool then takes the row's settings
  from tables of its own, some of which add a capability, and a check of the
  row alone would not see them;
- a row that asks for any Linux capability (the tool passes
  `install_config.docker_specs.run_args.cap_add` to the container);
- a row that names no image, since the tool would then pull an image it
  names itself from the namespace, or build one if the namespace is empty;
- a row for which the tool would fetch a requirements or environment
  file itself, since that fetch happens on the host and, with the network
  closed, ends the whole call;
- a row with no usable test command or Python version, since the tool then
  stops for every row of the file, not only this one.

A row whose container settings are not in form counts as asking for a
capability, and one whose image name is not a plain ASCII image reference
counts as naming none. These are the cases found by reading the tool's source;
a row of some other odd shape may still stop the call.

Exit 0 means every picked row was kept; exit 3 means some were left out, and a
task left out here cannot be scored in any arm. When every row is left out it
writes nothing and exits 2.

The image names in `rows-record.json` are text written by strangers. A name
that passed the check is well-formed, not trusted: read each one before S4,
pull only from the registry and namespace you expect, and put the name in
single quotes.

`rows.jsonl` holds the fix and the tests. It goes to the scoring machine only.
Keep it and the full rows file out of reach of any agent session on the laptop,
and delete it and the pinned copy from S4 there when scoring is over.

Passing these does not make a row safe. Its commands run as root in the
container, so a row is trusted as much as its image.

## S4. Fetch the images, then pin their digests

With the network still open and **no patch on the machine yet**, read the names
in `~/ablation/pilot-rows/images.txt`. They are text from the dataset, and the
machine will connect to whatever host they name, the local network included. So
hold them to the one source you expect first; this must print nothing:

```sh
grep -vE '^(docker\.io/)?<the namespace you expect>/' ~/ablation/pilot-rows/images.txt
```

Then copy that file, and not the rows, to the machine. No container is started
in this step, but pulling still has the container engine unpack a stranger's
image as root, so bring the engine up to date first. In the machine (tried with
a stand-in for `docker` only):

```sh
(
  set -e
  rm -f digests.txt digests.part
  while IFS= read -r name; do
    docker pull "$name" </dev/null
    digests=$(docker image inspect --format '{{join .RepoDigests " "}}' "$name" </dev/null)
    printf '%s %s\n' "$name" "$digests" >> digests.part
  done < images.txt
  mv digests.part digests.txt
)
```

It stops at the first image that fails, and then leaves no `digests.txt`.

Bring `digests.txt` out as a plain file, and pin the images on the laptop:

```sh
node ~/nexus-eval-swebench/dist/ablation-score-pin-main.js \
  --rows ~/ablation/pilot-rows/rows.jsonl --rows-record ~/ablation/pilot-rows/rows-record.json \
  --digests ~/ablation/digests.txt --out ~/ablation/pilot-pinned-1
```

It writes the same rows with each image name changed to the same repository at
the digest it was fetched at, so every later run asks for exactly that image.
It refuses a digest of another repository, and an image with no digest or with
two. It cannot tell whether a digest is the one the tag stood for: whoever can
alter `digests.txt` can name an old build of the same repository, so that file is
trusted as much as the machine it came from. It has been run on made-up files only. **From here on, the rows file is
`~/ablation/pilot-pinned-1/rows.jsonl`.** It holds the fix and the tests as the
first one does, and goes to the scoring machine only. An image that cannot be fetched stops
this step: its task has to be left out of the pick, or the image found.

**Not known:** whether the container engine finds an image by a name with a
digest when the tool asks for it. Read in the source, the tool looks for the
image on the machine first and pulls only when it is not there. The Python
library of the lock file was tried against a stand-in for the engine, and hands
the name on as it is, to look the image up and to make a container. The engine
itself is found out in S6, with the network closed, since trying it means running
a row's commands; if it does not, this plan needs changing before anything is
scored.

A digest fixes which image runs, not who built it. The first digest is taken on
trust from a tag.

## S5. Close the network, then take the clean snapshot, on the laptop

Refuse the scoring machine's traffic from the laptop that hosts it, where the
machine cannot undo it: the internet, the local network and the laptop itself,
name lookups and IPv6 included. The tool gives a test container the engine's
default network, so this is the only thing between a test and everything else.

```sh
sudo nft -f ~/nexus-eval-swebench/scoring/guard/closed.nft
```

A connection the machine made before this ends with it. The laptop can still
open connections to the machine, which can answer them, and nothing more.

**Look at the guard twice for every call in S6 and S7.** It is on the laptop, so
no snapshot holds it, and a restart of the laptop or another program that
reloads the firewall takes it away:

1. after the machine has started, and before the rows or any patch is copied to
   it: on the laptop, `sudo ~/nexus-eval-swebench/scoring/guard/loaded.sh closed`
   must exit 0, and in the machine `python3 check.py closed <laptop address>` must
   exit 0;
2. after the run has been brought out (S8) and the machine ended with
   `virsh destroy`: on the laptop, `loaded.sh closed` must exit 0 again. What the
   machine itself says then counts for nothing, since a patch has run on it.

`loaded.sh` compares every rule that is loaded with the file; `check.py` shows
that the rules are what the machine really meets. Neither stands in for the
other.

If the guard is found missing or changed at any time, `virsh destroy scoring`
first, before looking into it. Then load `closed.nft`, revert to `clean`, discard
the run, since its tests may have had a network, and see "Scoring again" in S8.

Traffic is refused and not dropped, so that the tool does not wait for an
answer. For anything but TCP the laptop's kernel sends only about one refusal a
second, so a test that looks up many names can still wait for some of them. It
is the same for every arm and for the reference fix.

The network is opened again only after the machine has been reverted to `clean`,
with `open.nft`, never by removing the table.

Then look at the guard as in 1, shut the machine down and take a snapshot named
`clean`: tool in place,
images fetched, network closed, no rows file and no patch on it.

## S6. Prove the setup on the reference fix

Start the machine and look at the guard, as S5 says. Only then copy the pinned
rows file from S4 to the machine. From a new, empty working directory
under a fixed path, `/srv/scoring/runs/<run id>`:

```sh
PYTHONPATH=/srv/scoring/swe-bench-fork /srv/scoring/venv/bin/python -P -m swebench.harness.run_evaluation \
  --dataset_name /srv/scoring/rows.jsonl \
  --predictions_path gold \
  --instance_ids <id> <id> <id> \
  --run_id gold-<date>-1 \
  --cache_level instance \
  --max_workers 1 \
  --timeout 1800
```

Why each setting, as read in the source:

- `--instance_ids` always. `gold` without ids scores every row of the file.
- `--run_id` never used before. A task with a report under the same run id is
  skipped, not run again.
- `--namespace` is left alone. Its value is not used for a row that names its
  image; never pass an empty one, since the tool then builds images.
- `--cache_level instance`: the default level may delete an image after use.
- `--timeout` is whole seconds, 1800 by default, and is the only limit the tool
  sets on a test.
- The summary is written to the working directory whatever `--report_dir`
  says, so the working directory is the run's directory.

Bring the run's directory out as in S8, and read it on the laptop before any
patch is scored, so that no verdict can influence the list:

```sh
node ~/nexus-eval-swebench/dist/ablation-score-usable-main.js \
  --run-dir "$dest" --run-id gold-<date>-1 --timeout 1800 \
  --rows ~/ablation/pilot-pinned-1/rows.jsonl \
  --rows-record ~/ablation/pilot-rows/rows-record.json --out ~/ablation/pilot-usable-1
```

It has been run on made-up files only. It writes `usable.txt`, the ids whose
reference fix was resolved, and `usable-record.json` with the reason for every
other picked task. Exit 3 means at least one is unusable, or that the run lists
an id that is not in the rows, which means it was made from another file.

An `error` may say nothing about the reference fix: a lost file, an id left out
of `--instance_ids` and a fault of the container engine all end as one. Explain
each. To run this step again, run every id under a new run id, and give the new
directories the next attempt number. Say how often it was run and why: running
it until a fix that fails now and then has passed would choose the tasks by luck.

The command cannot see whether the run was made from that rows file or with that
time limit. Whoever can write to the run's directory, a container that got out
included, can make an unusable task look usable, and nothing here can tell.

A task whose reference fix is not resolved here cannot score any patch. Report
it as unusable, with the count, and leave it out of every arm. So is a task
whose image is missing or whose tests need the network: the network is not
opened for it. **No agent patch is scored until this step has passed for the
tasks that remain.**

Then `virsh destroy` the machine and revert it to `clean`, and copy the rows
file in again. The reference-fix run executed the repositories' code as root in
containers, so the first arm must not be scored on the machine it left.

## S7. Score one arm at a time

Start the machine and look at the guard, as S5 says, before each arm. Then copy
one arm's `predictions-<arm>.jsonl` from `~/ablation/pilot-scoring/` to the
machine. The patches in it are hostile text; score-prep checked the file's
shape, not its patches. For each arm, from its own new working directory:

```sh
PYTHONPATH=/srv/scoring/swe-bench-fork /srv/scoring/venv/bin/python -P -m swebench.harness.run_evaluation \
  --dataset_name /srv/scoring/rows.jsonl \
  --predictions_path /srv/scoring/predictions-<arm>.jsonl \
  --instance_ids <the ids in that file that passed S6> \
  --run_id <arm>-<date>-1 \
  --cache_level instance --max_workers 1 --timeout 1800
```

An id in `--instance_ids` that is not in the rows file ends the call, and so
does a prediction whose id is not in the rows file. An id with no prediction is
only warned about and is not run: check the ids against the file yourself. An arm whose predictions file is
empty has nothing to score: skip it.

After each arm: bring its run out (S8), then `virsh destroy` the machine and
revert it to `clean` before the next arm's file goes in, and copy the rows file
in again. A patch that gained root while one arm was scored could otherwise
change the images, the tool or the rows file under the next arm, and could make
any check run inside the machine say what it liked.

If an image's digest has changed since S4, stop: revert to `clean`, and only
then load `open.nft`, check it from inside as in S1, and do all of S4 again with
a new output directory. Close the network as in S5, take a new snapshot
`clean-2`, which takes the place of `clean` from there on, and do S6 again with
the newly pinned rows. Then
score every arm again, those already scored included, as under "Scoring again"
in S8: their verdicts were made on other images.

## S8. Bring the run out and read it, on the laptop

Bring each run's working directory out as plain files, and treat it as text
written on a machine that ran hostile code: do not `cd` into it before the
check below has passed, open its files as text, and run nothing from it. This
is the pilot runbook's step 8 with the scoring machine's paths, and it is as
untried as the rest:

```sh
dest=$(mktemp -d ~/ablation/scoring-run.XXXXXX)
ssh -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes -i ~/.ssh/scoring admin@<scoring machine> \
  'cd /srv/scoring/runs/<run id> && sudo find . -xdev -type f -size -50M -print0 | sudo tar --null --no-recursion -T - -cf -' \
  | head -c 500M | tar -xf - -C "$dest" --no-same-owner --no-same-permissions --no-overwrite-dir
find "$dest" -type f -exec chmod 0600 {} +
find "$dest" \( ! -type f ! -type d \) -o -name '.*' -o -links +1 -type f   # must print nothing
```

A file of 50 MB or more is left behind by this, and the whole copy stops at
500 MB. The reader needs the run's summary, each task's `report.json` and, for
a task with no report, its `run_instance.log`: a task that lost one of those
reads as an error, and a run that lost its summary cannot be read at all. Then, per arm, with `--run-dir "$dest"`:

```sh
node ~/nexus-eval-swebench/dist/ablation-score-read-main.js \
  --run-dir "$dest" --run-id <arm>-<date>-1 --arm <arm> \
  --runs ~/ablation/pilot-scoring/runs.jsonl --timeout 1800 \
  --out ~/ablation/pilot-verdicts-<arm>-1
```

Give `--timeout` the same number the run was given. This command has been run
on made-up files only. It writes a verdict for each submitted patch and nothing
for a run that was never submitted.

A task that was dropped at S6 but is marked `to_score` in `runs.jsonl` was not
given to the tool, so it has no files: the reader gives it `error` with a
fault and exits 3. That fault is expected, and S9 reports the task as
`unusable_task`. Look up every other fault in `read-summary.json` before going
on: a lost file or an id left out of `--instance_ids` looks like a failed patch.

**Scoring again.** When a fault of the machine spoiled a run, decide before
looking at any total, and score every arm again on all its tasks, from S7, under
new run ids. Scoring only the tasks or the arm that did badly gives them another
try. Keep the discarded run and report that it happened. The number at the end
of a run id and of the directories in S8 and S9 is the attempt: raise it for
every arm at once. When S6 was run again too, S9 takes the newest
`usable.txt`. S9 prints the run id each arm's verdicts came from; check
that they are all of the same attempt.

When the last arm is out, revert the scoring machine to `clean` once more.

## S9. Join and count, on the laptop

Give the command `usable.txt` from S6 and the verdicts of every arm
that had a patch to score. An instance that is not in `usable.txt` is
left out of every arm.

```sh
node ~/nexus-eval-swebench/dist/ablation-score-table-main.js \
  --runs ~/ablation/pilot-scoring/runs.jsonl \
  --verdicts ~/ablation/pilot-verdicts-full-1/verdicts.jsonl \
  --verdicts ~/ablation/pilot-verdicts-minus-qa-1/verdicts.jsonl \
  --usable ~/ablation/pilot-usable-1/usable.txt --out ~/ablation/pilot-table-1
```

**It has been run on made-up files only.** The rules were fixed before any patch
was scored:

- An instance counts only when every arm was measured on it. One that is
  unusable, or that is `refused`, `not_started`, `unscored` or `not_run` in any
  arm, is left out of every arm and listed with the reason.
- On an instance that counts, anything but `resolved` counts against the arm,
  an `error` and a run that was cut off included. A patch can cause an error
  and an arm can run into its time limit, so leaving these out would let an arm
  drop its own failures.

Both rules have a price, and the output shows it:

- Leaving an instance out can take a win from another arm. A batch that was
  stopped does this, and so could a file altered on the run machine. Read what
  was left out, and the number of resolved patches that went with it.
- A machine's fault, or a login or quota that ran out during the batch, counts
  against an arm like a failure of its own. Errors and runs that were cut off
  are printed under each total, but they do not show every outage: the pipeline
  goes on when a call to a model fails, and such a run ends as an empty patch
  whose cause is not known. An arm with many more of any of these than another
  is a reason to look into the batch and run it again, not a result.

A verdict is counted only with the batch it was read for, told by the
fingerprint of its results file. Exit 3 means an
instance was left out, or a scoring fault counts in a total. For every two arms
it also prints how they did instance by instance.

## What this does not give you

- **A conclusion.** The table counts. It gives no rate, no interval and no test.
- **Proof that a resolved verdict is true.** This holds for the reference-fix
  run as for a patch. Grading reads test output that the
  patch's own code can write. A patch that forges passing output cannot be
  told from one that passes.
- **Limits on a test's memory, processes or disk.** Only time is limited.
- **Anything about the arms.** Three tasks cannot separate them.

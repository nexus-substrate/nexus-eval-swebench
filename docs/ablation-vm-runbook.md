# Running the ablation pilot in a virtual machine

**Status: written, never carried out.** No command on this page has been run
as written. Treat each one as a draft to check before use, and stop at the
first that does not do what the text says.

The pilot runs three tasks on two arms of the nexus-agents dev pipeline, in a
virtual machine made for it on the owner's laptop. It shows whether the
machinery works from end to end. It cannot show a difference between arms, and
nothing here scores a patch: a run records whether a patch was produced and how
the pipeline behaved, not whether the patch is right.

## Fixed before any data is looked at

These were set on 2027-01-01, before the task rows were downloaded. Changing
one after seeing the tasks would let the tasks be chosen to taste.

| Choice | Value |
| --- | --- |
| Task source | `nebius/SWE-rebench-leaderboard`, split `2026_03` |
| Tasks | 3, one per repository |
| Seed | `pilot-2027-01-01` |
| Filters | none |
| Arms | `full`, `minus-qa` |
| CLIs | Claude Code and Codex, on subscriptions; the `opencode` and `gemini` slots are switched off |
| Acceptance binding | none (recorded as unmeasured) |

**Relaxed rule.** The plan was to use only tasks created after the release of
every model in the run. The newest split is March 2026, older than the current
models, so that rule leaves no task. It is relaxed for the pilot only. The
models may have seen these repositories' later history, and every pilot record
must be read with that in mind.

## Who does what

| Step | Where | Who |
| --- | --- | --- |
| 1. Pick the tasks | Laptop | Anyone |
| 2. Make the virtual machine | Laptop | Anyone with libvirt access |
| 3. Install the tools | In the machine | Anyone |
| 4. Sign in to the two CLIs | In the machine | The owner only |
| 5. Snapshot | Laptop | Anyone |
| 6. Dry run | In the machine | Anyone |
| 7. Pilot | In the machine | Started with the owner's go-ahead (given 2027-01-01) |
| 8. Bring results out, roll back | Laptop | Anyone |

## 1. Pick the tasks, on the laptop

The full rows hold the fix and the tests. They stay on the laptop and never
enter the machine.

```sh
git clone https://github.com/nexus-substrate/nexus-eval-swebench.git
cd nexus-eval-swebench && npm ci && npm run build

mkdir -p ~/ablation/rows && cd ~/ablation/rows
base='https://datasets-server.huggingface.co/rows?dataset=nebius%2FSWE-rebench-leaderboard&config=default&split=2026_03'
curl --fail --silent --show-error "$base&offset=0&length=100" > rows-000.json
curl --fail --silent --show-error "$base&offset=100&length=100" > rows-100.json
```

The address and its `length` limit of 100 are from memory of the Hugging Face
rows API; check them against its documentation. The split has 110 rows, so the
two files together must hold 110. The picker reads one file, so put the two
replies on one line each in a single file:

```sh
jq -c . rows-000.json rows-100.json > rows.jsonl
node ~/nexus-eval-swebench/dist/ablation-tasks-main.js \
  --rows rows.jsonl --out-dir ~/ablation/pilot-pick \
  --count 3 --seed pilot-2027-01-01 \
  --note 'pilot; release-date rule relaxed (newest split is 2026_03)'
```

Check that `selection.json` says `rowsRead` 110. Keep the whole
`pilot-pick` directory: `selection.json` is the record of the pick. Only
`instances.jsonl` goes into the machine.

## 2. Make the virtual machine

What the machine must be, whatever tool makes it. The harness cannot check any
of this.

- **Its own machine.** Not one of the existing lab guests, and not in their
  registry. A new disk, 4 processors, 8 GiB of memory, 40 GiB of disk.
- **No shares with the laptop.** No shared folder (`<filesystem>` in the
  domain), no clipboard or USB redirection.
- **Its own NAT network**, not shared with other machines and not bridged.
- **No way back to the laptop or the home network.** A NAT network alone still
  lets the guest reach both. Add a host rule that drops traffic from the
  guest's network to the laptop (except DNS and DHCP) and to private address
  ranges. The exact rule is not given here because it has not been tested;
  check it with a connection attempt from inside the guest before step 4.
- **Nothing of the owner's inside.** No SSH key, no GitHub login, no host
  files. Connect with `ssh -o ForwardAgent=no`.
- **A run user with no way up.** A user `runner` without sudo.

A sketch with `virt-install` and an Ubuntu cloud image (untested; adjust names
and paths):

```sh
virsh net-define ablation-net.xml && virsh net-start ablation-net   # <forward mode='nat'/>, its own subnet
virt-install --name ablation --memory 8192 --vcpus 4 \
  --disk size=40,backing_store=/var/lib/libvirt/images/ubuntu-26.04-server-cloudimg-amd64.img \
  --cloud-init user-data=user-data.yaml \
  --network network=ablation-net --osinfo ubuntu26.04 \
  --graphics none --noautoconsole
```

`user-data.yaml` creates two users: `admin` (sudo, your public key) for setup,
and `runner` (no sudo, no key of yours; log in to it with `sudo -iu runner`
from `admin`).

## 3. Install the tools, in the machine, as `admin`

```sh
sudo apt-get update && sudo apt-get install -y git ca-certificates curl jq
# Node 24 from the distribution or from nodejs.org; check `node --version` says v24.
sudo npm install -g @anthropic-ai/claude-code@<x.y.z> @openai/codex@<x.y.z>

sudo git clone https://github.com/nexus-substrate/nexus-eval-swebench.git /opt/harness
cd /opt/harness && sudo git checkout <commit> && sudo npm ci && sudo npm run build

sudo mkdir -p /srv/ablation/in /srv/ablation/out /srv/ablation/logs /srv/ablation/work
sudo chown runner:runner /srv/ablation/out /srv/ablation/logs /srv/ablation/work
sudo touch /etc/nexus-eval-vm          # the marker `--isolation vm` asks for
```

Write down the two CLI versions, the harness commit and `node --version`: a
run does not record them.

The harness is owned by root, so the run's agents cannot change it. The
instances file goes in as root too:

```sh
# on the laptop
scp -o ForwardAgent=no ~/ablation/pilot-pick/instances.jsonl admin@<machine>:/tmp/
# in the machine
sudo install -o root -g root -m 0644 /tmp/instances.jsonl /srv/ablation/in/instances.jsonl
```

## 4. Sign in, in the machine, as `runner` — the owner only

```sh
sudo -iu runner
claude            # sign in with the subscription, not an API key
codex login --device-auth
```

Use the device or code login: a browser callback cannot reach the machine.
Nothing checks which kind of login was made, so check it here. Sign in to
nothing else in this machine.

**These logins are exposed from here on.** The run's agents work as `runner`
on untrusted repositories with network access, so a hostile repository can
copy the logins to any server. Be ready to revoke both sessions, and revoke
them when the campaign is over.

## 5. Snapshot, on the laptop

```sh
virsh shutdown ablation && virsh snapshot-create-as ablation signed-in && virsh start ablation
```

Every batch starts from this snapshot, so that nothing a run wrote into the
home directory (settings, hooks, history) reaches the next batch.

## 6. Dry run, in the machine, as `runner`

```sh
unset SSH_AUTH_SOCK
node /opt/harness/dist/ablation-main.js \
  --instances /srv/ablation/in/instances.jsonl --arms full,minus-qa \
  --out /srv/ablation/out/pilot --log-dir /srv/ablation/logs --work-root /srv/ablation/work \
  --home /home/runner --isolation vm --disable-cli opencode,gemini
```

It must print the plan (3 instances, 2 arms, 6 runs, isolation `vm`) and end
with "Nothing was run". Any refusal is to be understood and fixed, not worked
around.

## 7. Pilot, in the machine, as `runner`

The same command with `--confirm-model-calls` added. Each of the six runs can
take up to an hour. Run it in `tmux` or with `nohup`, since a dropped
connection ends a foreground run. An interrupt cancels cleanly; starting the
same command again resumes, skipping finished runs.

Watch the first run. Stop if a CLI asks to sign in, reports a limit, or offers
to continue on paid credits: the run limit is subscriptions only.

## 8. Bring results out and roll back, on the laptop

```sh
scp -o ForwardAgent=no -r admin@<machine>:/srv/ablation/out/pilot ~/ablation/pilot-results
sha256sum ~/ablation/pilot-results/outcomes.jsonl
virsh destroy ablation && virsh snapshot-revert ablation signed-in
```

Treat what comes out as untrusted: the agents could write to the output
directory. Open the files as text; do not run anything from them. Before
reading results, check the directory holds only plain files:

```sh
find ~/ablation/pilot-results ! -type f ! -type d
```

That must print nothing.

## What the pilot does not tell you

- **Whether a patch is right.** Scoring needs each task's own test image and is
  not built.
- **Anything about the arms.** Three tasks cannot separate them.
- **Which models ran, or what they cost.** The record has no model names, call
  counts or token counts.
- **That results were not altered.** The agents and the harness share a user
  in the machine.

## After the pilot

Report: the six records (`records.jsonl`), the versions written down in step
3, anything that stopped a run, and how long each run took. The sizes of the
larger run are chosen after that and told to the owner before it starts.

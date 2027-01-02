# Running the ablation pilot in a virtual machine

**Status: written, never carried out.** Apart from the task download and pick
in step 1, which a reviewer ran on 2027-01-01, no command on this page has been
run as written. Treat each one as a draft to check before use, and stop at the
first that does not do what the text says.

The pilot runs three tasks on two arms of the nexus-agents dev pipeline, in a
virtual machine made for it on the owner's laptop. It shows whether the
machinery works from end to end. It cannot show a difference between arms, and
nothing here scores a patch: a run records whether a patch was produced and how
the pipeline behaved, not whether the patch is right.

**What a hostile repository can still do.** Code from a task repository runs as
`runner` with internet access. It can copy both subscription logins and use them
from anywhere until they are revoked, spend the plans' quota and any paid
overage left switched on, and get the accounts suspended. It can read everything
in the machine, including the other tasks, and alter results and logs. It can
use the laptop's public address to scan or attack others, and send data out
through ordinary connections or DNS. It can attack the guest kernel and then the
hypervisor; an escape reaches the laptop, its other machines and the owner's
real credentials. Files brought out can be crafted to run code when opened
carelessly. The firewall is the only barrier to the home network and is unproven
until the tests in step 2 pass.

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
| 7. Pilot | In the machine | Started only on the owner's go-ahead for that run |
| 8. Bring results out, roll back, revoke | Laptop | Anyone; revoking is the owner's |

## 1. Pick the tasks, on the laptop

The full rows hold the fix and the tests. They stay on the laptop and never
enter the machine.

```sh
git clone https://github.com/nexus-substrate/nexus-eval-swebench.git ~/nexus-eval-swebench
cd ~/nexus-eval-swebench && npm ci --ignore-scripts && npm run build

mkdir -p ~/ablation/rows && cd ~/ablation/rows
base='https://datasets-server.huggingface.co/rows?dataset=nebius%2FSWE-rebench-leaderboard&config=default&split=2026_03'
curl --fail --silent --show-error "$base&offset=0&length=100" > rows-000.json
curl --fail --silent --show-error "$base&offset=100&length=100" > rows-100.json
jq -c . rows-000.json rows-100.json > rows.jsonl

node ~/nexus-eval-swebench/dist/ablation-tasks-main.js \
  --rows rows.jsonl --out-dir ~/ablation/pilot-pick \
  --count 3 --seed pilot-2027-01-01 \
  --note 'pilot; release-date rule relaxed (newest split is 2026_03)'
```

Checked on 2027-01-01: the configuration is `default`, the service takes at
most 100 rows a call, the split has 110 rows and no field came back cut short.
The picker refuses a reply that cut a field short.

Check that `selection.json` says `rowsRead` 110. Keep the whole `pilot-pick`
directory: `selection.json` is the record of the pick. Only `instances.jsonl`
goes into the machine.

## 2. Make the virtual machine

What the machine must be, whatever tool makes it. The harness cannot check any
of this.

- **Its own machine.** A new disk, not a copy of any other machine, and kept
  apart from any other set of machines on the laptop. 4 processors, 8 GiB of
  memory, 40 GiB of disk.
- **No shares with the laptop.** No shared folder (`<filesystem>` in the
  domain), no clipboard or USB redirection.
- **Its own NAT network**, not shared with other machines and not bridged.
- **No way back to the laptop or the home network.** A NAT network alone still
  lets the guest reach both. Load the guard below before starting the network,
  and run its three tests before step 4.
- **Nothing of the owner's inside.** No SSH key of the owner's, no GitHub
  login, no host files. Connect with `ssh -o ForwardAgent=no`, using a key pair
  made for this machine only (`ssh-keygen -t ed25519 -f ~/.ssh/ablation`). No
  password and no private key in the cloud-init data.
- **A run user with no way up.** A user `runner` without sudo.
- **Not started by itself.** Do not set the network or the machine to start at
  boot: after a reboot the guard is gone until it is loaded again.

### The guard (an untested starting point)

`ablation-net.xml`, with a subnet that collides with nothing on the laptop:

```xml
<network>
  <name>ablation-net</name>
  <forward mode='nat'/>
  <bridge name='virbr-abl' stp='on' delay='0'/>
  <ip address='192.168.231.1' netmask='255.255.255.0'>
    <dhcp><range start='192.168.231.10' end='192.168.231.50'/></dhcp>
  </ip>
</network>
```

`ablation-guard.nft`, loaded with `sudo nft -f ablation-guard.nft`:

```
table inet ablation_guard
delete table inet ablation_guard
table inet ablation_guard {
  chain source {
    type filter hook prerouting priority raw; policy accept;
    iifname != "virbr-abl" return
    ip saddr 0.0.0.0 ip daddr 255.255.255.255 udp sport 68 udp dport 67 accept
    ip saddr 192.168.231.0/24 accept
    counter drop
  }
  chain input {
    type filter hook input priority filter; policy accept;
    iifname != "virbr-abl" return
    ct state established ct direction reply accept
    udp dport { 53, 67 } accept
    tcp dport 53 accept
    counter drop
  }
  chain forward {
    type filter hook forward priority filter; policy accept;
    iifname != "virbr-abl" return
    meta nfproto ipv6 counter drop
    ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16, 224.0.0.0/3 } counter drop
  }
}
```

The first chain drops what does not come from an address of this network, IPv6
included, so that the guest cannot send under an address that is not its own.
A drop in any nftables base chain is final, so this should not depend on its
order against libvirt's own rules. Not verified: which firewall backend the
laptop's libvirt uses; whether another firewall on the laptop (ufw, Docker's
forward policy) blocks the guest's way out. Do not reload a ruleset that starts
with `flush ruleset` while the network is up: it would remove libvirt's rules.
DNS stays open, so the guest can still resolve names the laptop's resolver
knows and send data out over DNS.

Test from inside the guest. Expect `200`, then `124` twice; a `0` or `1` on
either of the last two means the guard is not working:

```sh
curl -sS -m 5 -o /dev/null -w '%{http_code}\n' https://example.com
timeout 3 bash -c '</dev/tcp/192.168.231.1/22'; echo $?
timeout 3 bash -c '</dev/tcp/<home-router-address>/80'; echo $?   # and the laptop's own address, port 22
```

### Making it (an untested sketch)

```sh
sudo nft -f ablation-guard.nft
virsh net-define ablation-net.xml && virsh net-start ablation-net
virt-install --name ablation --memory 8192 --vcpus 4 --import \
  --disk size=40,backing_store=/var/lib/libvirt/images/<ubuntu-cloud-image>.img,backing_format=qcow2 \
  --cloud-init user-data=user-data.yaml \
  --network network=ablation-net --osinfo <name from `virt-install --osinfo list`> \
  --graphics none --noautoconsole
```

`user-data.yaml` creates two users: `admin` (sudo, the public half of the key
made for this machine) for setup, and `runner` (no sudo, no key; reached with
`sudo -iu runner` from `admin`).

## 3. Install the tools, in the machine, as `admin`

```sh
sudo apt-get update && sudo apt-get install -y git ca-certificates curl jq tmux bubblewrap
# Node 24 or newer, from the distribution or from nodejs.org; check `node --version`.
sudo npm install -g @anthropic-ai/claude-code@<x.y.z> @openai/codex@<x.y.z>

sudo git clone https://github.com/nexus-substrate/nexus-eval-swebench.git /opt/harness
cd /opt/harness && sudo git checkout <commit> && sudo npm ci && sudo npm run build

sudo mkdir -p /srv/ablation/in /srv/ablation/out /srv/ablation/logs /srv/ablation/work
sudo chown runner:runner /srv/ablation/out /srv/ablation/logs /srv/ablation/work
sudo touch /etc/nexus-eval-vm          # the marker `--isolation vm` asks for
sysctl kernel.yama.ptrace_scope        # must be 1 or more, so a run cannot read the harness's memory
```

`<commit>` is a commit of `main` that has the `vm` isolation kind: `29b8579` or
later. Write down the two CLI versions, the harness commit
and `node --version`: a run does not record them.

Without `bubblewrap` the pipeline's own sandbox works in its weaker mode, and
the record says `best-effort`.

The harness is owned by root, so the run's agents cannot change it. The
instances file goes in as root too:

```sh
# on the laptop
scp -o ForwardAgent=no -i ~/.ssh/ablation ~/ablation/pilot-pick/instances.jsonl admin@<machine>:/tmp/
# in the machine
sudo install -o root -g root -m 0644 /tmp/instances.jsonl /srv/ablation/in/instances.jsonl
```

## 4. Sign in, in the machine, as `runner` — the owner only

Before signing in, on a trusted device: turn off paid overage on both accounts
(for Claude a switch under Settings, Usage; the equivalent for ChatGPT credits;
check each provider's current pages),
and enable device-code login in the ChatGPT security settings if it is off. If
the providers' terms allow it, prefer accounts kept for this work.

```sh
sudo -iu runner
claude            # sign in with the subscription, not an API key
codex login --device-auth
```

Use the device or code login: a browser callback cannot reach the machine.
Check the sign-in address is the provider's own domain before opening it.
Nothing checks which kind of login was made, so check it here. Sign in to
nothing else in this machine.

**These logins are exposed from here on.** A hostile repository can copy both
tokens to any server. Reverting the snapshot does not invalidate a copied
token, and the snapshot itself holds a live one. When a batch ends or anything
looks wrong, revoke both sessions from the provider's account settings on a
trusted device; logging out inside the machine may only delete the local file.
Then delete the snapshot.

## 5. Snapshot, on the laptop

```sh
virsh shutdown ablation
until virsh domstate ablation | grep -q 'shut off'; do sleep 2; done
virsh snapshot-create-as ablation signed-in && virsh start ablation
```

Every batch starts from this snapshot, so that nothing a run wrote into the
home directory (settings, hooks, history) reaches the next batch. Not known: a
CLI may renew its login while it works, and the snapshot then holds the old
one; a new sign-in may be needed after a revert.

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

The same command with `--confirm-model-calls` added, kept alive past a dropped
connection:

```sh
tmux new -s pilot
node /opt/harness/dist/ablation-main.js <the flags of step 6> --confirm-model-calls \
  2>&1 | tee /srv/ablation/logs/pilot.out
```

- Each of the six runs may take up to an hour for the pipeline, plus up to ten
  minutes for each git command that fetches the repository.
- It has finished when it prints `ran 6, skipped 0` and then a line
  `outcomes sha256: <hex>`. A warning that the outcomes file was changed during
  the run (exit code 4) means the results are not to be used.
- A run's own error output is in `/srv/ablation/logs/`, one file per run.
- One interrupt cancels cleanly. Starting the same command again resumes. To
  resume only if the results are untouched, add `--expect-outcomes-sha256 <hex>`
  with the value of the last call, as hashed on the laptop (step 8). A call
  that failed gives the value in its error; one that was killed gives none.
- A run that failed (setup, time limit, refused repository, pipeline error) is
  a result and is not run again on resume; only cancelled runs are. To try a
  failed run again, use a new `--out`.
- If the process was killed outright, remove `/srv/ablation/out/pilot/lock`
  before resuming, after checking no run is still going.

Watch the first run. Stop if a CLI asks to sign in, reports a limit, or offers
to continue on paid credits: the run limit is subscriptions only.

## 8. Bring results out, roll back and revoke, on the laptop

The results are owned by `runner` and only plain files are taken. Do not `cd`
into the directory before the check below has passed.

```sh
dest=$(mktemp -d ~/ablation/pilot-results.XXXXXX)
ssh -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes -i ~/.ssh/ablation admin@<machine> \
  'cd /srv/ablation && sudo find out/pilot logs -xdev -type f -size -50M -print0 | sudo tar --null --no-recursion -T - -cf -' \
  | head -c 500M | tar -xf - -C "$dest" --no-same-owner --no-same-permissions --no-overwrite-dir
find "$dest" -type f -exec chmod 0600 {} +
find "$dest" \( ! -type f ! -type d \) -o -name '.*' -o -links +1 -type f   # must print nothing
sha256sum "$dest/out/pilot/outcomes.jsonl"   # must equal the `outcomes sha256` line in logs/pilot.out
virsh destroy ablation && virsh snapshot-revert ablation signed-in
```

Treat what comes out as untrusted: the agents could write to the output
directory. Open the files as text; do not run anything from them. The revert
leaves the machine shut off; start it for the next batch.

When the campaign is over, the owner revokes both sessions (step 4) and the
snapshot is deleted.

### Getting the results ready for scoring

**Draft: this command has been run on made-up files only.** Nothing scores a
patch yet; this step only sorts the runs and writes the files scoring will take.
Run it on the laptop, in the same shell as the commands above (it uses `$dest`),
from the build made in step 1; build again if that build is older than this
command. Give it the task file made in step 1 (your own copy, not one from the
results) and the 64 hex digits that `sha256sum` printed above, without the file
name that follows them.

```sh
node ~/nexus-eval-swebench/dist/ablation-score-prep-main.js \
  --instances ~/ablation/pilot-pick/instances.jsonl --arms full,minus-qa \
  --results "$dest/out/pilot" --out ~/ablation/pilot-scoring \
  --expect-outcomes-sha256 <the 64 hex digits>
```

It reads only `outcomes.jsonl`, and refuses to write into or around the results.
The output directory must not exist yet. It prints how many runs are `to_score`,
`empty_patch`, `refused`, `not_started` (the checkout could not be made, so no
agent ran), `unscored` and `not_run`, and when any run was refused, how many per
arm. `summary.json` has the counts by arm and the instances refused
in any arm; arms are compared only on instances every arm was measured on.
Exit 0 does not mean no run was refused, and the list is what the results file claims, not a
measurement.

- Exit 0: every line was used. Some runs may still be `not_run`, when the batch
  did not finish them; the printed counts say how many.
- Exit 3: the files were written, but a line could not be used, a run is
  unscored, or no run has a line. Read `summary.json` and `runs.jsonl` before
  going on.
- Exit 2: it refused or failed, for example because the output directory
  exists. If it says the output is incomplete, remove that directory first.

A matching fingerprint shows the file is the one `sha256sum` saw on the laptop.
It does not show the file is what the harness wrote: the agents ran as the same
user and could have changed it, and the line in `logs/pilot.out`, before it came
out.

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

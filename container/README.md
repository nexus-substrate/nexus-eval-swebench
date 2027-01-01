# Container for an ablation run

**Status: written, never built and never run.** No image has been built from
this recipe and no model has been called through it. Treat every command below
as untested until someone runs it.

The recipe puts the harness, git, Node 24 and two coding CLIs (Claude Code and
Codex) in an image. A run starts from `container/run.sh`, which mounts the
logins volume and three host paths, and nothing else from the host.

| In the container | What it is | Mounted |
| --- | --- | --- |
| `/home/runner` | Home directory: a copy of the CLI logins | Volume made for the batch, removed after it |
| `/in/instances.jsonl` | The stripped instances file | Read-only |
| `/out` | Outcomes, records, predictions, manifest | Read-write |
| `/logs` | Error output of each run | Read-write |
| `/work` | Scratch checkouts | Anonymous volume, removed with the container |

## What the container separates, and what it does not

It separates a run from the host: the agents cannot reach the host's home
directory, SSH keys, GitHub login, other repositories or environment.

It does not separate the agents from the harness. Both run as the same user in
the same container, so a run's agents can:

- read the CLI logins in `/home/runner` (accepted for the pilot by the owner on
  2027-01-01);
- read the instances file, which is why it must be stripped of the fix, the
  tests and hints before it is mounted (the command line refuses it otherwise);
- write to `/out` and `/logs`, so a hostile repository could in principle alter
  results. The record cannot prove it did not;
- use the network: the CLIs need it, and nothing here limits where it goes. On
  Docker's default network that includes the host's local network.

Together these mean a hostile repository can copy the subscription logins to
any server. Treat the logins as exposed after every run and be ready to revoke
them.

Each batch works on a copy of the logins volume, which is removed afterwards.
What a run's agents write into the home directory (settings, hooks, session
history) is therefore gone before the next batch and never reaches the volume
used for logging in. Within one batch it stays: a later run can read what an
earlier one left there, across instances and arms. A login that a CLI renews
during a batch is lost with the copy, so a new login may be needed; whether
that happens in practice is not known.

`container/run.sh` sets the paths, the isolation and the switched-off slots,
and refuses those flags from the caller. After the run it fails if the results
hold anything but plain files.

The harness refuses a home directory that holds push access or other logins,
such as `.ssh`, `.config/gh`, `.npmrc`, `.aws`, `.kube`, `.docker/config.json`
or `.gnupg`. It also refuses to start while an SSH agent is reachable.

## Steps

1. Build, from the repository root. The two versions are required.

   ```sh
   docker build -f container/Containerfile \
     --build-arg CLAUDE_CODE_VERSION=<x.y.z> --build-arg CODEX_VERSION=<x.y.z> \
     -t nexus-eval-ablation .
   ```

2. Log in once, into the volume. Each CLI's own login command runs inside the
   container; the exact commands below are from memory and may differ by version.

   ```sh
   docker run --rm -it -v nexus-eval-ablation-logins:/home/runner --entrypoint claude nexus-eval-ablation
   docker run --rm -it -v nexus-eval-ablation-logins:/home/runner --entrypoint codex nexus-eval-ablation login --device-auth
   ```

   A browser login that calls back to the container does not work from the
   host, so use the device or code login each CLI offers. Use the subscription
   login, not an API key: nothing checks which kind of login the volume holds.
   A run's processes get only `PATH`, `LANG`, `HTTPS_PROXY`, `NO_PROXY` and
   `SSL_CERT_FILE` from the environment.

3. Make the output and log directories, writable by user id 10001 (the user in
   the image), and make the instances file readable by it. The harness writes
   its files for that user only, so reading them on the host may need `sudo`.

4. Print the plan. Nothing runs without `--confirm-model-calls`.

   ```sh
   container/run.sh instances.jsonl out/ logs/ --arms full,minus-qa
   ```

5. Run, only with the owner's go-ahead. Three instances on two arms is the
   largest batch that needs no `--approved-by`.

   ```sh
   container/run.sh instances.jsonl out/ logs/ --arms full,minus-qa --confirm-model-calls
   ```

## Known gaps

- The image has no Python and no per-task environment, so the agents cannot run
  a task's tests. Scoring a patch is a separate step that is not built yet.
- The script switches off the `opencode` slot (metered) and the `gemini` slot
  (not in the pilot). It was written for Docker; Podman is untested. It needs
  bash and GNU `realpath`, and a path with `:` in it cannot be mounted.
- The image has no `bwrap`, so the pipeline's own sandbox runs in its weaker
  mode. How each CLI's own sandbox behaves inside a container is not known.
- The base image and the system packages are not pinned by digest.
- A run records neither the CLI versions nor the image it ran in.

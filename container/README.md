# Container for an ablation run

**Status: written, never built and never run.** No image has been built from
this recipe and no model has been called through it. Treat every command below
as untested until someone runs it.

The recipe puts the harness, git, Node 24 and two coding CLIs (Claude Code and
Codex) in an image. A run starts from `container/run.sh`, which mounts four
things and nothing else from the host.

| In the container | What it is | Mounted |
| --- | --- | --- |
| `/home/runner` | Home directory: the CLI logins | Named volume, read-write |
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
  2027-01-01; the volume must hold nothing else);
- read the instances file, which is why it must be stripped of the fix, the
  tests and hints before it is mounted (the command line refuses it otherwise);
- write to `/out` and `/logs`, so a hostile repository could in principle alter
  results. The record cannot prove it did not;
- use the network: the CLIs need it, and nothing here limits where it goes.

The harness refuses a home directory that holds `.ssh`, `.config/gh`,
`.git-credentials`, `.netrc`, `.npmrc` or `.aws`.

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
   docker run --rm -it -v nexus-eval-ablation-logins:/home/runner --entrypoint codex nexus-eval-ablation login
   ```

   Use the subscription login, not an API key. The harness passes no API key,
   token or API address to a run, and refuses to be given one.

3. Make the output and log directories, writable by user id 10001 (the user in
   the image).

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
  (not in the pilot). It was written for Docker; Podman is untested.
- The base image and the system packages are not pinned by digest.
- A run records neither the CLI versions nor the image it ran in.

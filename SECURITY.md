# Security policy

## Supported versions

Fixes go into the newest release on npm and into `main`. Older releases get none.

## Reporting a vulnerability

Please do not open a public issue for a vulnerability. Write to
[williamzujkowski@gmail.com](mailto:williamzujkowski@gmail.com) with:

- what is wrong, and in which version or commit;
- how to reproduce it;
- what it lets someone do;
- a fix, if you have one in mind.

## What to keep in mind when using this package

- Running a benchmark sends task text from a public dataset to a model, and the ablation commands
  run agents on code from public repositories. Treat all of that as untrusted. The runbooks in
  `docs/` put it on machines that hold nothing else.
- Scoring runs the code of a patch. It belongs on a machine made for it, never on one that holds
  logins. See `docs/ablation-scoring-runbook.md`.
- What comes back from those machines is read as text and checked. It is never run.

## What is checked

Every pull request, and `main`, is scanned for secrets (gitleaks), for known patterns in the code
(semgrep, whose findings are reported and do not fail the check, and CodeQL) and for dependencies
with a known fault of high severity or worse (`npm audit`).

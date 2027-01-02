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

- Running a benchmark sends task text from a public dataset to a model. Treat that text as
  untrusted.
- The ablation commands run agents on code from public repositories. Run them only on a machine made
  for it. That machine holds logins for the models, and they have to be treated as exposed and
  revoked afterwards. See `docs/ablation-vm-runbook.md`.
- Scoring runs the code of a patch. It belongs on another machine, one that holds no login at all.
  See `docs/ablation-scoring-runbook.md`.
- What comes back from either machine is read as text on your own computer, and never run there.

## What is checked

Every pull request, and `main`, is scanned for secrets (gitleaks), for known patterns in the code
(semgrep, whose findings are reported and do not fail the check, and CodeQL) and for dependencies
with a known fault of high severity or worse (`npm audit`).

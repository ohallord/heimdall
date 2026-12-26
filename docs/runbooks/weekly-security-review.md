# Runbook: weekly security review

Goal: every week, no open advisory with a fix, dependencies current, and the week's code reviewed.

## 1. Collect

```bash
./scripts/security-review.sh
```

It reads Dependabot, code scanning and secret scanning alerts, open Dependabot pull requests, runs
`npm audit` and `govulncheck`, lists outdated direct dependencies, and rebuilds both images on fresh
bases for a Trivy scan. It changes nothing. The report is written under `tmp/runner/`.

| Exit | Meaning |
| --- | --- |
| 0 | Nothing to act on |
| 1 | Action needed |
| 2 | A check could not run. Fix that first; it is not a clean result |

## 2. Fix

Work on a branch from `main`. One pull request per kind of change.

- **Alerts and advisories:** upgrade to the fixed version. With no fix, record why it does or does not
  apply.
- **Dependabot pull requests:** apply the same bump in the private repo. Do not merge on the public
  mirror: the next publish overwrites it. Dependabot closes its pull request once the publish lands.
- **Outdated dependencies:** take patch and minor releases. Hold a release younger than 7 days, and a
  major, unless it fixes a security issue; say which were held and why.
- **Image findings on old releases:** published tags are never rebuilt. Fixes ship in the next release.

## 3. Review the code

Review what changed since the last review (`git log --since='8 days ago' --stat`): route authn, permission
and org scoping, CSRF, unauthenticated input and body size, outbound requests (`safeFetch`), secrets,
installer and workflow changes. Once a quarter, review the whole tree.

Each real defect gets a failing test before its fix. Add the outcome to
[the security review](../security-review.md). Do not describe an unfixed vulnerability in a commit,
pull request or published document.

## 4. Verify

`npm run lint && npm test && npm run build` in `apps/hub`, `go test ./...` in `apps/agent`, then run
`./scripts/security-review.sh` again. Alerts clear only after the merge is published.

## Backstop

GitHub runs CI every Monday (audit, `govulncheck`, image gate) and scans released images daily, so a
missed local run still shows up.

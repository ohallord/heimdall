---
title: Set up a local Heimdall Monitoring development environment
description: "Set up Heimdall for development: prerequisites, monorepo layout, building and testing the hub and agent, an optional code graph and conventions."
---

# Development

## Prerequisites

- Node.js 26+
- Go 1.27+
- Docker (optional, for Compose image builds)
- Helm 3 (optional, for chart lint/template)

## Monorepo layout

```
apps/hub      Next.js hub (App Router, PGlite/Postgres, Vitest)
apps/agent    Go agent
deploy/docker Compose stack
deploy/helm   Helm chart
e2e           Integration helpers
scripts       Smoke scripts
docs          Operator/dev docs
```

## Hub

```bash
cd apps/hub
npm ci
npm test
npm run lint
npm run build
```

Default test DB is PGlite (`HEIMDALL_DB_DRIVER=pglite`). PGlite is in memory and not shared across the hub's page and API bundles, so use Postgres (`DATABASE_URL`) when running a real `next start` instance, for example to capture screenshots. Schema: `apps/hub/db/schema.sql`.

## Agent

```bash
cd apps/agent
go test ./...
go build -o bin/heimdall-agent ./cmd/agent
```

## Optional code knowledge graph

[codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) builds a local graph of the hub, agent, documentation, and deployment files for coding agents. It runs separately from Heimdall's monitoring MCP server. The trial used v0.13.0.

Download the archive for your platform from the [v0.13.0 release](https://github.com/DeusData/codebase-memory-mcp/releases/tag/v0.13.0), together with `checksums.txt`. Verify the archive's SHA-256 against that file and check its build provenance:

```bash
gh attestation verify <archive> --repo DeusData/codebase-memory-mcp \
  --signer-workflow DeusData/codebase-memory-mcp/.github/workflows/_build.yml
```

Extract the `codebase-memory-mcp` binary into `~/.local/bin/` or another directory on your `PATH`. On macOS and Linux, the project configurations in `.cursor/mcp.json` (Cursor and Grok Build) and `.mcp.json` (Claude Code and Grok Build) start it from either location. Restart your coding agent after installing.

From the repository root, build the index:

```bash
codebase-memory-mcp cli index_repository --repo-path "$PWD" --mode full
```

Use `codebase-memory-mcp cli list_projects` to find the project name. When working in another worktree, index that worktree only if you need its graph, and query the project for that checkout.

To enable automatic updates, call `index_repository` through an active MCP session for the current checkout. CLI indexing does not register a watcher; rerun the CLI command to refresh a CLI-only index.

The index stays in `~/.cache/codebase-memory-mcp/` by default. `.cbmignore` excludes the dependency lockfile and local credentials in addition to the paths excluded by `.gitignore`.

## Conventions

- Conventional commits (`feat`, `fix`, `chore`, `docs`, `refactor`, `test`).
- Prefer small focused commits per subsystem.
- The health endpoint's `phase` field is a legacy constant and does not track feature phases.
- This repository is published from the maintainer's working copy; see [CONTRIBUTING.md](https://github.com/ohallord/heimdall/blob/main/CONTRIBUTING.md#how-pull-requests-land).
- Screenshots in `docs/screenshots/` must use synthetic data only (fake hosts, `example.com`, no real emails or IPs).

## Deploy docs

See [deploy.md](deploy.md) for Compose, Helm, OIDC callback, multi-cluster, remotes, and backup.

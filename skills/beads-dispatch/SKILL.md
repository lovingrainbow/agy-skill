---
name: beads-dispatch
description: >-
  Dispatch a beads task by ID to an isolated worker via Antigravity
  ConversationService, run objective verification, record failures to fail.md,
  and support controlled retries. Use when the user asks to execute, dispatch,
  or retry a beads task ID.
---

# Beads Task Dispatch

Dispatch a `beads` task to an isolated worktree worker while keeping the main session context clean and using the orchestrator script as the single writer for `beads` state.

## Prerequisites

- The target repository has `.beads/` initialized and `.agy-runs/` gitignored.
- Run inside an `agy` shell where `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are set.
- If `bd` is not on the default `PATH`, pass `BD_BIN=/path/to/bd`.

## Workflow

1. **Dispatch the task** using [beads-orchestrator.mjs](./scripts/beads-orchestrator.mjs):
   ```bash
   node <skill-dir>/scripts/beads-orchestrator.mjs <taskId> \
     --repo <repo-path> \
     --model flash \
     --verify "<test-or-build-cmd>"
   ```
   Useful flags:
   - `--retry-mode reset` (default, clean worktree reset to base HEAD) or `--retry-mode resume` (keep previous diff)
   - `--max-retries <n>` (default: `3`)
   - `--auto-merge` (fast-forward merge verified commit back to the base branch)
   - `--force` (bypass beads done/dependency preflight checks)

2. **Inspect the JSON output** printed to stdout:
   - `status: "done"`: Report `branch`, `commitHash`, `merged`, and `summary` to the user.
   - `status: "failed"`: Read `<repo>/.agy-runs/<taskId>/fail.md`, diagnose the failure stage (`verify_failed`, `boundary_violation`, `timeout`, `missing_report`, etc.), and either retry with `--retry-mode reset|resume` or ask the user if requirements are ambiguous.
   - `status: "blocked"`: Stop retrying and summarize `<repo>/.agy-runs/<taskId>/fail.md` for the user.

3. **Do not duplicate work in the main session**: Avoid reading the entire target codebase into the main session before dispatching; only inspect `<repo>/.agy-runs/<taskId>/fail.md` or the resulting commit diff when reviewing or deciding on retries.

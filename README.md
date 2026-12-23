# rerun-if-internal

English | [中文](README_zh.md)

> Note: This is a SHA-256 Git repository. This does not affect usage, but developers should take extra care.

Automatically rerun GitHub Actions jobs that fail due to platform-side **`Internal server error`** (queue timeout / no runner assigned), with mixed failures skipped by default.

## Features

- **Precise platform-error detection**: Only triggers a rerun for jobs where the conclusion is `failure` or `cancelled`, `steps` is empty, no runner was assigned (`runner_id` is empty/`0` and `runner_name` is empty), and a failure-level check-run annotation matches the configured error patterns. Other cancellations are ignored. If a cancelled job is the only platform error and no other jobs failed, the action targets that job by ID. GitHub also reruns its dependents.
- **Avoids rerunning unrelated failures**: Defaults to `mixed-failure-strategy: skip`, which skips the run if the same attempt contains failed jobs caused by non-platform errors. Opting into `single-job` allows GitHub to rerun dependent jobs too. `rerun-all-failed` retries all failed jobs.
- **Configurable retry count and interval (stateless)**: Defaults to **3 immediate retries with no delay** (`attempt 2..4`), followed by **1 retry every 15 minutes for up to 5 more failures** (`attempt 5..9`, up to 8 retries total). Calculated directly from `run_attempt` and the previous failed job's `completed_at`—no external storage or `sleep` burning runner minutes.
- **Two scoping modes**:
  - **Default**: Explicitly list the workflows to monitor (`all-workflows: false` + `workflows`).
  - **Optional**: Enable `all-workflows: true` with a `schedule`-only trigger to scan the entire repository (automatically excludes the watcher workflow itself).
- **Rerun safeguards** include a final check of the attempt, status and conclusion, `dry-run` mode, and guards for GitHub's 30-day window and 50-rerun limit. The watcher never checks out or executes PR code.

## Usage

> Note: The watcher workflow file must be committed to the target repository's **default branch** (e.g., `main` / `master`) and requires `actions: write` and `checks: read` permissions.

### 1. Recommended Default: Dual-Trigger Mode (explicit workflow list)

`workflow_run` handles the first 3 immediate retries with zero wait; `schedule` drives the subsequent 15-minute delayed retries and acts as a fallback when `workflow_run` does not fire or the watcher itself fails.

```yaml
# .github/workflows/rerun-if-internal.yml
name: Rerun on Internal Server Error

on:
  workflow_run:
    workflows: ["CI", "Build"] # Replace with the display names of workflows to monitor
    types: [completed]
  schedule:
    - cron: "*/5 * * * *"
  workflow_dispatch:

permissions:
  actions: write
  checks: read

concurrency:
  group: rerun-if-internal
  cancel-in-progress: false

jobs:
  check-and-rerun:
    # Consider decoupling from busy workload runner pools; if using ubuntu-slim, note its 15-minute job limit
    runs-on: ubuntu-slim
    if: >-
      github.event_name != 'workflow_run' ||
      github.event.workflow_run.conclusion == 'failure'
    steps:
      - uses: ZheFeng7110/rerun-if-internal@v1
        with:
          token: ${{ github.token }}
          # In schedule mode, only workflows listed here are scanned (filenames, paths, or display names)
          workflows: |
            ci.yml
            build.yml
          immediate-retries: 3
          delayed-retries: 5
          retry-interval: 15m
          mixed-failure-strategy: skip
          dry-run: false
```

### 2. Optional: `schedule`-Only Repository-Wide Mode

If you do not want to maintain an explicit `workflows` list, pass `all-workflows: true` and keep only the `schedule` trigger (the watcher itself is automatically excluded). The trade-off is that the first 3 retries may also be delayed by up to one cron interval.

```yaml
# .github/workflows/rerun-if-internal.yml
name: Rerun on Internal Server Error

on:
  schedule:
    - cron: "*/5 * * * *"
  workflow_dispatch:

permissions:
  actions: write
  checks: read

concurrency:
  group: rerun-if-internal
  cancel-in-progress: false

jobs:
  scan-and-rerun:
    runs-on: ubuntu-slim
    steps:
      - uses: ZheFeng7110/rerun-if-internal@v1
        with:
          token: ${{ github.token }}
          all-workflows: true
          immediate-retries: 3
          delayed-retries: 5
          retry-interval: 15m
          mixed-failure-strategy: skip
          lookback-window: 24h
          max-runs-per-scan: 100
```

## Inputs

| Input | Default | Description |
| :--- | :--- | :--- |
| `token` | `${{ github.token }}` | Requires `actions: write` and `checks: read`. Pass a GitHub App token or PAT if you need to bypass `GITHUB_TOKEN` recursion prevention. |
| `workflows` | `""` | Comma- or newline-separated target workflows (filename, relative path, or display name). Required in `schedule`/scan mode when `all-workflows: false`. |
| `all-workflows` | `"false"` | When `true`, scans all workflows in the repository (automatically excludes the current watcher workflow). |
| `run-id` | `""` | Target a specific run ID; defaults to `github.event.workflow_run.id` on `workflow_run` events. |
| `immediate-retries` | `"3"` | Number of immediate reruns (no delay) after the initial failure. |
| `delayed-retries` | `"5"` | Number of additional reruns spaced by `retry-interval` after immediate retries are exhausted. |
| `retry-interval` | `"15m"` | Minimum delay between retries during the delayed phase (supports `s`/`m`/`h`/`d` or plain seconds). |
| `mixed-failure-strategy` | `"skip"` | For mixed failures, `skip` skips the attempt. `single-job` opts into rerunning exactly one internal-error job **and its dependents**, including unrelated failures. `rerun-all-failed` retries all failed jobs. |
| `error-patterns` | Built-in regexes | Newline-separated case-insensitive regular expressions. Defaults to `Internal server error\.?` and `The job was not acquired by Runner .* even after multiple attempts`. |
| `include-startup-failure` | `"false"` | Whether to also inspect runs with `conclusion: startup_failure` (only reruns when qualifying failed jobs are found, avoiding YAML syntax errors). |
| `lookback-window` | `"24h"` | In scan mode, only inspects workflow runs created within this time window. |
| `max-runs-per-scan` | `"100"` | Maximum number of candidate failed runs to inspect per scan. |
| `dry-run` | `"false"` | When `true`, logs decisions and outputs without actually triggering any rerun. |

## Outputs

| Output | Description |
| :--- | :--- |
| `mode` | `single-run` or `scan` |
| `evaluated-count` | Number of runs evaluated in this execution |
| `rerun-count` | Number of runs actually rerun (`0` in `dry-run` mode) |
| `would-rerun-count` | Number of runs eligible for a rerun |
| `skipped-count` | Number of skipped runs |
| `results` | JSON array containing each run's decision, failed job IDs, retry phase, and `nextEligibleAt` |

The action also writes its execution status lines (mode, candidate count, triggered/dry-run messages, and per-run decisions) to the workflow run's job summary (`GITHUB_STEP_SUMMARY`).
If the summary would exceed 1 MiB, the action omits whole status lines from the end and reports how many it omitted. The step log still contains all status lines.

During scans, an individual run that returns HTTP 404, 410 or 422 during evaluation is recorded as `skipped` with a reason such as `run-api-error:404`. The scan continues. Authentication, permission and rate limit errors still fail the action. A missing or invalid `check_run_url` leaves a candidate job unverified and counts it among other failures.

## Known limitations

1. **Dependent jobs.** GitHub [reruns dependent jobs](https://docs.github.com/en/rest/actions/workflow-runs#re-run-a-job-from-a-workflow-run) along with the selected job. With `single-job`, even a downstream `if: always()` report that failed independently can run again. The action warns before requesting this rerun, including in dry runs. For mixed failures, it skips attempts with multiple internal-error jobs because rerunning the first creates a new attempt. Keep `skip` if unrelated failures must be excluded.
2. **Concurrent reruns.** A changed attempt, status or conclusion results in `already-running-or-superseded`. The [failed-jobs API](https://docs.github.com/en/rest/actions/workflow-runs#re-run-failed-jobs-from-a-workflow-run) accepts a run ID without an expected attempt number. Another actor can still complete a new attempt between the final check and the rerun request.
3. **High-volume scans.** Both scan modes request `status=failure` by default. Enabling `include-startup-failure` requires scanning completed runs and can consume more API requests. The action splits searches at [GitHub's 1,000-result limit](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository) into smaller time ranges. If more than 1,000 results match in one second, some runs can remain hidden.
4. **`GITHUB_TOKEN` event-triggering limit**: To prevent infinite loops, events triggered with the default `GITHUB_TOKEN` generally do not start new workflow runs. Keep the dual-trigger configuration above (so `schedule` acts as a fallback and drives delayed retries), or pass a GitHub App installation token / fine-grained PAT if needed.
5. **`schedule` jitter**: GitHub Actions scheduled workflows can be delayed by several minutes during peak load, so `retry-interval: 15m` means "at least 15 minutes apart."
6. **Watcher permissions**: Always grant `checks: read` explicitly; otherwise reading check-run annotations fails with `403`.

## Local Development (pnpm)

Requirements: Node.js `24` (matching `runs.using: node24` in `action.yml`) and `pnpm`.

```bash
pnpm install
pnpm typecheck   # tsc --noEmit
pnpm test        # bundle tests with esbuild + run node --test
pnpm build       # generate dist/index.js (must be committed alongside source)
pnpm verify      # run typecheck, test, and build in sequence
```

> GitHub Actions executes the committed `dist/index.js` directly. Whenever you modify `src/` or upgrade dependencies, be sure to run `pnpm build` and commit the updated `dist/index.js`.

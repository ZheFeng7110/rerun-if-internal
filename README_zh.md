# rerun-if-internal

[English](README.md) | 中文

> 本仓库是 sha256 git 仓库，不影响使用，但开发者需要额外注意。

自动重跑因 GitHub Actions 平台侧 **`Internal server error`**（排队超时 / 未分配到 runner）而失败的 job，并且**避免重跑因其他原因（代码报错、单测失败、超时等）而失败的 job**。

## 特性

- **精准识别平台错误**：仅对 `conclusion: failure`、`steps` 为空、未分配 runner（`runner_id` 为空/0 且 `runner_name` 为空），且失败级别 check-run annotation 命中匹配规则的 job 触发重跑。
- **不重跑其他原因失败的 job**：默认 `mixed-failure-strategy: skip`；若同一 attempt 中混杂非平台错误导致的失败 job，直接跳过。也支持 `single-job`（仅 1 个内部错误 job 时单独重跑该 job）与 `rerun-all-failed`。
- **可调重试次数与间隔（无状态）**：默认**无等待立即重试 3 次**（`attempt 2..4`），之后**每 15 分钟重试 1 次直到再失败 5 次**（`attempt 5..9`，总计最多重试 8 次）。直接基于 `run_attempt` 与上一轮失败 job 的 `completed_at` 计算，无需外部存储或 `sleep` 占满 runner 分钟数。
- **两种范围控制方式**：
  - **默认**：显式列出要监控的 workflow（`all-workflows: false` + `workflows`）。
  - **可选**：开启 `all-workflows: true` 配合纯 `schedule` 扫描全仓库（自动排除当前 watcher 自身）。
- **安全与幂等**：不 checkout 或执行 PR 代码；内置 `dry-run`、并发竞态容错（`409` / `already running`）、GitHub 30 天窗口与 50 次重跑上限保护。

## 调用方式

> 注意：监听器 workflow 文件必须提交到目标仓库的**默认分支**（如 `main` / `master`），且需要 `actions: write` 与 `checks: read` 权限。

### 1. 默认推荐：双触发模式（显式列出目标 workflows）

`workflow_run` 负责前 3 次零等待立即重试；`schedule` 负责后续 15 分钟间隔重试，并在 `workflow_run` 未触发或 watcher 自身失败时兜底。

```yaml
# .github/workflows/rerun-if-internal.yml
name: Rerun on Internal Server Error

on:
  workflow_run:
    workflows: ["CI", "Build"] # 替换为需要监控的 workflow display name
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
    # 建议与容易拥堵的业务 runner 池解耦；若使用 ubuntu-slim，注意其单 job 最长 15 分钟
    runs-on: ubuntu-slim
    if: >-
      github.event_name != 'workflow_run' ||
      github.event.workflow_run.conclusion == 'failure'
    steps:
      - uses: <owner>/rerun-if-internal@v1
        with:
          token: ${{ github.token }}
          # schedule 模式下也仅扫描此处列出的 workflow（支持文件名、路径或 display name）
          workflows: |
            ci.yml
            build.yml
          immediate-retries: 3
          delayed-retries: 5
          retry-interval: 15m
          mixed-failure-strategy: skip
          dry-run: false
```

### 2. 可选：纯 `schedule` 全仓库模式

如果不想逐个维护 `workflows` 列表，可以显式传入 `all-workflows: true` 并仅保留 `schedule` 触发器（会自动排除 watcher 自身）。代价是前 3 次重试也会最多延迟一个 cron 周期。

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
      - uses: <owner>/rerun-if-internal@v1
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

| Input | 默认值 | 说明 |
| :--- | :--- | :--- |
| `token` | `${{ github.token }}` | 需要 `actions: write` 与 `checks: read`；如需绕开 `GITHUB_TOKEN` 防递归限制可传入 GitHub App token / PAT |
| `workflows` | `""` | 逗号或换行分隔的目标 workflow（文件名、相对路径或 display name）。`schedule` / 扫描模式下当 `all-workflows: false` 时必填 |
| `all-workflows` | `"false"` | 设为 `true` 时扫描全仓库所有 workflow（自动排除当前 watcher 自身） |
| `run-id` | `""` | 指定单个 run ID；`workflow_run` 事件下默认自动取 `github.event.workflow_run.id` |
| `immediate-retries` | `"3"` | 初始失败后无等待立即重跑的次数 |
| `delayed-retries` | `"5"` | 立即重跑次数耗尽后，按 `retry-interval` 间隔继续重跑的次数 |
| `retry-interval` | `"15m"` | 延迟重跑阶段的最小间隔（支持 `s`/`m`/`h`/`d` 或纯秒数） |
| `mixed-failure-strategy` | `"skip"` | 同一 attempt 同时存在平台错误 job 与其他失败 job 时的策略：`skip` / `single-job` / `rerun-all-failed` |
| `error-patterns` | 内置正则 | 换行分隔的大小写不敏感正则，默认匹配 `Internal server error\.?` 与 `The job was not acquired by Runner .* even after multiple attempts` |
| `include-startup-failure` | `"false"` | 是否也检查 `conclusion: startup_failure`（仅在能找到符合条件的失败 job 时才会重跑，避免误重跑 YAML 语法错误） |
| `lookback-window` | `"24h"` | 扫描模式下仅检查该时间窗口内创建的 workflow run |
| `max-runs-per-scan` | `"100"` | 单次扫描最多检查的候选失败 run 数量 |
| `dry-run` | `"false"` | 为 `true` 时只输出判定结果与日志，不真正触发重跑 |

## Outputs

| Output | 说明 |
| :--- | :--- |
| `mode` | `single-run` 或 `scan` |
| `evaluated-count` | 本次评估的 run 数量 |
| `rerun-count` | 实际触发重跑的 run 数量（`dry-run` 时为 `0`） |
| `would-rerun-count` | 符合重跑条件的 run 数量 |
| `skipped-count` | 被跳过的 run 数量 |
| `results` | JSON 数组，记录每个 run 的判定结果、失败 job ID、重试阶段与 `nextEligibleAt` |

## 关键平台限制说明

1. **混合失败且 ≥2 个内部错误 job**：GitHub REST API 的 `POST /actions/jobs/{job_id}/rerun` 每次调用都会生成新的 `attempt`，导致紧接着重跑第 2 个 job 时报 `403 Only jobs from the current attempt can be re-run`。因此默认 `mixed-failure-strategy: skip` 是最严格满足“不重跑其他原因失败的 job”的策略；`single-job` 仅在恰好 1 个内部错误 job 时单独重跑它。
2. **`GITHUB_TOKEN` 触发限制**：GitHub 为防止递归循环，使用默认 `GITHUB_TOKEN` 触发的事件通常不会创建新的 workflow run。建议保持上述双触发配置（靠 `schedule` 兜底与推进延迟重试），或按需传入 GitHub App installation token / fine-grained PAT。
3. **`schedule` 抖动**：GitHub Actions 的定时任务在高峰期可能延后几分钟，因此 `retry-interval: 15m` 表示“至少间隔 15 分钟”。
4. **Watcher 权限**：请务必显式授予 `checks: read`，否则读取 check-run annotations 会返回 `403`。

## 本地开发（pnpm）

要求：Node.js `24`（与 `action.yml` 的 `runs.using: node24` 一致）与 `pnpm`。

```bash
pnpm install
pnpm typecheck   # tsc --noEmit
pnpm test        # esbuild 打包测试 + node --test
pnpm build       # 生成 dist/index.js（需随源码一并提交）
pnpm verify      # 依次执行 typecheck、test、build
```

> 首次在仓库中运行或升级依赖时，GitHub Actions 直接执行已提交的 `dist/index.js`，改动 `src/` 后请务必运行 `pnpm build` 并提交更新后的 `dist/index.js`。

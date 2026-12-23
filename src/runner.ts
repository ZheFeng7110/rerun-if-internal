import {
  decideRerunPlan,
  findMatchingFailureAnnotation,
  isCandidateForInternalErrorCheck,
  type JobClassification,
} from './classifier.js';
import type { ActionConfig } from './config.js';
import type { GitHubApiClient, WorkflowRunSummary } from './github-client.js';
import {
  evaluateRetryPolicy,
  GITHUB_MAX_RERUNS,
  GITHUB_RERUN_WINDOW_MS,
} from './retry-policy.js';

export interface Logger {
  info(message: string): void;
  warning(message: string): void;
  debug(message: string): void;
}

export interface SelfWorkflowIdentity {
  name: string;
  path?: string;
}

export interface ExecutionContext {
  eventName: string;
  workflowRunId?: number;
  self: SelfWorkflowIdentity;
  nowMs?: number;
}

export interface RunEvaluationResult {
  runId: number;
  workflowName: string;
  workflowPath: string;
  attempt: number;
  decision: 'rerun' | 'would-rerun' | 'skipped';
  reason: string;
  rerunMode?: 'rerun-failed-jobs' | 'rerun-job';
  rerunJobId?: number;
  retryStage?: 'immediate' | 'delayed';
  retryNumber?: number;
  internalErrorJobIds: number[];
  otherFailedJobIds: number[];
  nextEligibleAt?: string;
}

export interface ActionResult {
  mode: 'single-run' | 'scan';
  evaluatedCount: number;
  rerunCount: number;
  wouldRerunCount: number;
  skippedCount: number;
  results: RunEvaluationResult[];
}

function normalizePath(p: string): string {
  return p
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .toLowerCase()
    .replace(/^[^/]+\/[^/]+\/(?=\.github\/workflows\/)/, '')
    .replace(/(\.ya?ml)@.*$/, '$1');
}

export function extractSelfWorkflowIdentity(
  workflowName: string,
  workflowRef?: string,
): SelfWorkflowIdentity {
  const path = normalizePath(workflowRef ?? '');
  return path.startsWith('.github/workflows/')
    ? { name: workflowName, path }
    : { name: workflowName };
}

export function isSelfWorkflow(
  workflow: { name: string; path: string },
  self: SelfWorkflowIdentity,
): boolean {
  if (self.path) {
    return normalizePath(workflow.path) === normalizePath(self.path);
  }
  return self.name.length > 0 && workflow.name === self.name;
}

export function matchesWorkflowSelector(
  workflow: { name: string; path: string },
  selectors: string[],
): boolean {
  const normalizedPath = normalizePath(workflow.path);
  const baseName = normalizedPath.slice(normalizedPath.lastIndexOf('/') + 1);
  const normalizedName = workflow.name.trim().toLowerCase();

  return selectors.some((rawSelector) => {
    const selector = normalizePath(rawSelector);
    return (
      selector === normalizedPath ||
      selector === baseName ||
      rawSelector.trim().toLowerCase() === normalizedName
    );
  });
}

export function isConcurrentRerunError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const status = (err as { status?: unknown }).status;
  const message =
    err instanceof Error
      ? err.message
      : typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : '';
  if (status === 409) return true;
  if (
    (status === 403 || status === 422) &&
    /already running|only jobs from the current attempt can be re-run|cannot be re-run while/i.test(
      message,
    )
  ) {
    return true;
  }
  return false;
}

function getLatestCompletedAt(
  timestamps: Array<string | null>,
  fallback: string,
): string {
  let bestMs = Number.NEGATIVE_INFINITY;
  let bestIso: string | null = null;
  for (const ts of timestamps) {
    if (!ts) continue;
    const ms = Date.parse(ts);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      bestIso = ts;
    }
  }
  return bestIso ?? fallback;
}

function allowedConclusionsFor(config: ActionConfig): Set<string> {
  const allowed = new Set<string>(['failure']);
  if (config.includeStartupFailure) {
    allowed.add('startup_failure');
  }
  return allowed;
}

function runResultBase(run: WorkflowRunSummary) {
  return {
    runId: run.id,
    workflowName: run.name,
    workflowPath: run.path,
    attempt: run.run_attempt,
    internalErrorJobIds: [] as number[],
    otherFailedJobIds: [] as number[],
  };
}

async function evaluateRun(
  run: WorkflowRunSummary,
  config: ActionConfig,
  client: GitHubApiClient,
  context: ExecutionContext,
  logger: Logger,
  nowMs: number,
  checkSelector: boolean,
): Promise<RunEvaluationResult> {
  const baseResult = runResultBase(run);

  if (isSelfWorkflow(run, context.self)) {
    return { ...baseResult, decision: 'skipped', reason: 'self-workflow' };
  }

  if (
    checkSelector &&
    !config.allWorkflows &&
    config.workflows.length > 0 &&
    !matchesWorkflowSelector(run, config.workflows)
  ) {
    return { ...baseResult, decision: 'skipped', reason: 'workflow-not-selected' };
  }

  if (run.status !== 'completed') {
    return { ...baseResult, decision: 'skipped', reason: 'not-completed' };
  }

  const allowedConclusions = allowedConclusionsFor(config);
  if (!run.conclusion || !allowedConclusions.has(run.conclusion)) {
    return {
      ...baseResult,
      decision: 'skipped',
      reason: `unsupported-conclusion:${run.conclusion ?? 'none'}`,
    };
  }

  // Cheap pre-checks before fetching jobs/annotations.
  const retriesUsed = Math.max(0, run.run_attempt - 1);
  const totalRetriesAllowed = config.immediateRetries + config.delayedRetries;
  const createdMs = Date.parse(run.created_at);
  if (Number.isFinite(createdMs) && nowMs - createdMs > GITHUB_RERUN_WINDOW_MS) {
    return { ...baseResult, decision: 'skipped', reason: 'rerun-window-expired' };
  }
  if (retriesUsed >= GITHUB_MAX_RERUNS) {
    return {
      ...baseResult,
      decision: 'skipped',
      reason: 'github-rerun-limit-reached',
    };
  }
  if (retriesUsed >= totalRetriesAllowed) {
    return { ...baseResult, decision: 'skipped', reason: 'retries-exhausted' };
  }

  const jobs = await client.listJobsForAttempt(run.id, run.run_attempt);
  if (jobs.length === 0) {
    const reason =
      run.conclusion === 'startup_failure'
        ? 'startup-failure-without-jobs'
        : 'no-jobs-found';
    return { ...baseResult, decision: 'skipped', reason };
  }

  const classification: JobClassification = {
    internalErrorJobs: [],
    otherFailedJobs: [],
    ignoredJobs: [],
  };

  for (const job of jobs) {
    if (job.conclusion === 'timed_out') {
      classification.otherFailedJobs.push({ job, reason: 'conclusion:timed_out' });
      continue;
    }

    const candidate = isCandidateForInternalErrorCheck(job);
    if (!candidate.candidate) {
      if (job.conclusion === 'failure') {
        classification.otherFailedJobs.push({
          job,
          reason: candidate.reason ?? 'not-internal-error',
        });
      } else {
        classification.ignoredJobs.push(job);
      }
      continue;
    }

    if (job.check_run_id == null) {
      if (job.conclusion === 'cancelled') {
        classification.ignoredJobs.push(job);
        continue;
      }
      logger.warning(
        `Run #${run.id} job #${job.id} has no valid check_run_url. Cannot verify its failure.`,
      );
      classification.otherFailedJobs.push({ job, reason: 'missing-check-run-id' });
      continue;
    }

    const annotations = await client.listAnnotations(job.check_run_id);
    const matched = findMatchingFailureAnnotation(
      annotations,
      config.errorPatterns,
    );
    if (matched) {
      classification.internalErrorJobs.push({ job, matchedMessage: matched });
      logger.debug(
        `Run #${run.id} job "${job.name}" (${job.id}) matched internal error: ${matched}`,
      );
    } else if (job.conclusion === 'cancelled') {
      classification.ignoredJobs.push(job);
    } else {
      classification.otherFailedJobs.push({
        job,
        reason: 'annotation-did-not-match',
      });
    }
  }

  const internalErrorJobIds = classification.internalErrorJobs.map((x) => x.job.id);
  const otherFailedJobIds = classification.otherFailedJobs.map((x) => x.job.id);

  const plan = decideRerunPlan(classification, config.mixedFailureStrategy);
  if (plan.action === 'skip') {
    return {
      ...baseResult,
      internalErrorJobIds,
      otherFailedJobIds,
      decision: 'skipped',
      reason: plan.reason,
    };
  }

  const relevantTimestamps =
    plan.action === 'rerun-failed-jobs' && plan.warnMixedFailure
      ? [
          ...classification.internalErrorJobs.map((x) => x.job.completed_at),
          ...classification.otherFailedJobs.map((x) => x.job.completed_at),
        ]
      : classification.internalErrorJobs.map((x) => x.job.completed_at);

  const lastCompletedAt = getLatestCompletedAt(relevantTimestamps, run.updated_at);
  const retryDecision = evaluateRetryPolicy({
    runAttempt: run.run_attempt,
    runCreatedAt: run.created_at,
    lastCompletedAt,
    nowMs,
    policy: {
      immediateRetries: config.immediateRetries,
      delayedRetries: config.delayedRetries,
      retryIntervalSeconds: config.retryIntervalSeconds,
    },
  });

  if (!retryDecision.shouldRetry) {
    return {
      ...baseResult,
      internalErrorJobIds,
      otherFailedJobIds,
      decision: 'skipped',
      reason: retryDecision.reason,
      retryNumber: retryDecision.retryNumber,
      ...(retryDecision.reason === 'waiting-for-interval'
        ? { nextEligibleAt: retryDecision.nextEligibleAt }
        : {}),
    };
  }

  // The failed-jobs endpoint always targets the latest attempt. Discard stale plans.
  const latest = await client.getWorkflowRun(run.id);
  if (
    latest.run_attempt !== run.run_attempt ||
    latest.status !== 'completed' ||
    latest.conclusion !== run.conclusion
  ) {
    logger.warning(
      `Run #${run.id} changed after inspection (attempt ${run.run_attempt} -> ${latest.run_attempt}, status=${latest.status}, conclusion=${latest.conclusion}). Skipping.`,
    );
    return {
      ...baseResult,
      internalErrorJobIds,
      otherFailedJobIds,
      decision: 'skipped',
      reason: 'already-running-or-superseded',
    };
  }

  if (plan.action === 'rerun-job' && otherFailedJobIds.length > 0) {
    logger.warning(
      `Run #${run.id} uses mixed-failure-strategy=single-job. GitHub reruns job #${plan.jobId} and its dependent jobs, including any that failed for unrelated reasons.`,
    );
  } else if (plan.action === 'rerun-failed-jobs' && plan.warnMixedFailure) {
    logger.warning(
      `Run #${run.id} has mixed failures (${otherFailedJobIds.length} non-internal failed job(s)); rerunning all failed jobs due to mixed-failure-strategy=rerun-all-failed.`,
    );
  }

  if (config.dryRun) {
    logger.info(
      `[dry-run] Would ${plan.action} for run #${run.id} (${run.name}, attempt ${run.run_attempt} -> retry ${retryDecision.retryNumber}/${retryDecision.totalRetriesAllowed}, stage=${retryDecision.stage}).`,
    );
    return {
      ...baseResult,
      internalErrorJobIds,
      otherFailedJobIds,
      decision: 'would-rerun',
      reason: plan.reason,
      rerunMode: plan.action,
      ...(plan.action === 'rerun-job' ? { rerunJobId: plan.jobId } : {}),
      retryStage: retryDecision.stage,
      retryNumber: retryDecision.retryNumber,
    };
  }

  try {
    if (plan.action === 'rerun-job') {
      await client.rerunJob(plan.jobId);
    } else {
      await client.rerunFailedJobs(run.id);
    }
  } catch (err) {
    if (isConcurrentRerunError(err)) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warning(
        `Run #${run.id} could not be rerun because it is already running or superseded: ${msg}`,
      );
      return {
        ...baseResult,
        internalErrorJobIds,
        otherFailedJobIds,
        decision: 'skipped',
        reason: 'already-running-or-superseded',
      };
    }
    throw err;
  }

  logger.info(
    `Triggered ${plan.action} for run #${run.id} (${run.name}, attempt ${run.run_attempt} -> retry ${retryDecision.retryNumber}/${retryDecision.totalRetriesAllowed}, stage=${retryDecision.stage}).`,
  );

  return {
    ...baseResult,
    internalErrorJobIds,
    otherFailedJobIds,
    decision: 'rerun',
    reason: plan.reason,
    rerunMode: plan.action,
    ...(plan.action === 'rerun-job' ? { rerunJobId: plan.jobId } : {}),
    retryStage: retryDecision.stage,
    retryNumber: retryDecision.retryNumber,
  };
}

function summarize(
  mode: 'single-run' | 'scan',
  results: RunEvaluationResult[],
): ActionResult {
  let rerunCount = 0;
  let wouldRerunCount = 0;
  let skippedCount = 0;
  for (const r of results) {
    if (r.decision === 'rerun') {
      rerunCount += 1;
      wouldRerunCount += 1;
    } else if (r.decision === 'would-rerun') {
      wouldRerunCount += 1;
    } else {
      skippedCount += 1;
    }
  }
  return {
    mode,
    evaluatedCount: results.length,
    rerunCount,
    wouldRerunCount,
    skippedCount,
    results,
  };
}

function formatRunEvaluationLog(result: RunEvaluationResult): string {
  return `Run #${result.runId} (${result.workflowName}, attempt ${result.attempt}): ${result.decision} (${result.reason})${result.nextEligibleAt ? ` nextEligibleAt=${result.nextEligibleAt}` : ''}`;
}

export async function runAction(
  config: ActionConfig,
  client: GitHubApiClient,
  context: ExecutionContext,
  logger: Logger,
): Promise<ActionResult> {
  const nowMs = context.nowMs ?? Date.now();

  const targetRunId =
    config.runId ??
    (context.eventName === 'workflow_run' ? context.workflowRunId : undefined);

  if (targetRunId !== undefined) {
    logger.info(`Mode: single-run (run #${targetRunId})`);
    const run = await client.getWorkflowRun(targetRunId);
    const shouldCheckSelector = config.runId === undefined;
    const result = await evaluateRun(
      run,
      config,
      client,
      context,
      logger,
      nowMs,
      shouldCheckSelector,
    );
    logger.info(formatRunEvaluationLog(result));
    return summarize('single-run', [result]);
  }

  // Scan mode (schedule / workflow_dispatch without run-id).
  if (!config.allWorkflows && config.workflows.length === 0) {
    throw new Error(
      'In scan mode, "workflows" must specify at least one workflow when "all-workflows" is false. Set "all-workflows: true" to opt into scanning all repository workflows.',
    );
  }

  const createdSinceIso = new Date(
    nowMs - config.lookbackWindowSeconds * 1000,
  ).toISOString();
  const allowedConclusions = allowedConclusionsFor(config);

  let runsToEvaluate: WorkflowRunSummary[] = [];

  if (config.allWorkflows) {
    logger.info(
      `Mode: scan (all workflows, excluding "${context.self.path ?? context.self.name}", created >= ${createdSinceIso}, limit=${config.maxRunsPerScan})`,
    );
    runsToEvaluate = await client.listCompletedRunsForRepo(
      createdSinceIso,
      config.maxRunsPerScan,
      allowedConclusions,
      (run) => isSelfWorkflow(run, context.self),
      nowMs,
    );
  } else {
    logger.info(
      `Mode: scan (workflows: ${config.workflows.join(', ')}, created >= ${createdSinceIso}, limit=${config.maxRunsPerScan})`,
    );
    const repoWorkflows = await client.listWorkflows();
    const matchedWorkflows = new Map<number, { name: string; path: string }>();

    for (const selector of config.workflows) {
      const matches = repoWorkflows.filter((wf) =>
        matchesWorkflowSelector(wf, [selector]),
      );
      if (matches.length === 0) {
        logger.warning(
          `Configured workflow selector "${selector}" did not match any workflow in this repository.`,
        );
        continue;
      }
      for (const wf of matches) {
        if (isSelfWorkflow(wf, context.self)) {
          logger.warning(
            `Skipping self workflow "${wf.name}" (${wf.path}) even though it matched selector "${selector}".`,
          );
          continue;
        }
        matchedWorkflows.set(wf.id, wf);
      }
    }

    const dedupedRuns = new Map<number, WorkflowRunSummary>();
    for (const wfId of matchedWorkflows.keys()) {
      const wfRuns = await client.listCompletedRunsForWorkflow(
        wfId,
        createdSinceIso,
        config.maxRunsPerScan,
        allowedConclusions,
        nowMs,
      );
      for (const run of wfRuns) {
        dedupedRuns.set(run.id, run);
      }
    }

    runsToEvaluate = [...dedupedRuns.values()]
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .slice(0, config.maxRunsPerScan);
  }

  logger.info(`Found ${runsToEvaluate.length} candidate workflow run(s) to evaluate.`);

  const results: RunEvaluationResult[] = [];
  for (const run of runsToEvaluate) {
    let res: RunEvaluationResult;
    try {
      res = await evaluateRun(run, config, client, context, logger, nowMs, false);
    } catch (err) {
      // Only isolate errors specific to a missing or invalid run resource.
      // Permission, rate limit, service and unexpected errors must surface.
      const status = (err as { status?: unknown } | null)?.status;
      if (status !== 404 && status !== 410 && status !== 422) throw err;
      logger.warning(
        `Skipping run #${run.id} after GitHub API error ${status}: ${err instanceof Error ? err.message : String(err)}`,
      );
      res = {
        ...runResultBase(run),
        decision: 'skipped',
        reason: `run-api-error:${status}`,
      };
    }
    logger.info(formatRunEvaluationLog(res));
    results.push(res);
  }

  return summarize('scan', results);
}

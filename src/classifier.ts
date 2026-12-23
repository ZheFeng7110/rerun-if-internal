import type { MixedFailureStrategy } from './config.js';

export interface WorkflowJobStep {
  name?: string;
  status?: string;
  conclusion?: string | null;
}

export interface WorkflowJobSummary {
  id: number;
  check_run_id: number | null;
  name: string;
  conclusion: string | null;
  completed_at: string | null;
  runner_id: number | null;
  runner_name: string | null;
  steps?: WorkflowJobStep[] | null;
}

export interface CheckRunAnnotation {
  annotation_level: string | null;
  message: string | null;
}

export interface JobClassification {
  internalErrorJobs: Array<{ job: WorkflowJobSummary; matchedMessage: string }>;
  otherFailedJobs: Array<{ job: WorkflowJobSummary; reason: string }>;
  ignoredJobs: WorkflowJobSummary[];
}

export type RerunPlan =
  | { action: 'skip'; reason: string }
  | { action: 'rerun-failed-jobs'; reason: string; warnMixedFailure?: boolean }
  | { action: 'rerun-job'; reason: string; jobId: number };

export interface CandidateCheckResult {
  candidate: boolean;
  reason?: string;
}

export function isCandidateForInternalErrorCheck(
  job: WorkflowJobSummary,
): CandidateCheckResult {
  if (job.conclusion !== 'failure' && job.conclusion !== 'cancelled') {
    return { candidate: false, reason: `conclusion:${job.conclusion ?? 'none'}` };
  }
  if (Array.isArray(job.steps) && job.steps.length > 0) {
    return { candidate: false, reason: 'job-started-steps' };
  }
  const hasRunnerId = typeof job.runner_id === 'number' && job.runner_id > 0;
  const hasRunnerName =
    typeof job.runner_name === 'string' && job.runner_name.trim().length > 0;
  if (hasRunnerId || hasRunnerName) {
    return { candidate: false, reason: 'runner-assigned' };
  }
  return { candidate: true };
}

export function findMatchingFailureAnnotation(
  annotations: CheckRunAnnotation[],
  patterns: RegExp[],
): string | null {
  for (const annotation of annotations) {
    if (annotation.annotation_level !== 'failure') continue;
    const message = annotation.message;
    if (typeof message !== 'string' || message.length === 0) continue;
    if (patterns.some((pattern) => pattern.test(message))) {
      return message;
    }
  }
  return null;
}

export function decideRerunPlan(
  classification: JobClassification,
  strategy: MixedFailureStrategy,
): RerunPlan {
  if (classification.internalErrorJobs.length === 0) {
    return {
      action: 'skip',
      reason: 'no-internal-error-jobs',
    };
  }

  if (classification.otherFailedJobs.length === 0) {
    // Target a lone cancelled job explicitly instead of relying on the failed-jobs filter.
    const [only] = classification.internalErrorJobs;
    if (classification.internalErrorJobs.length === 1 && only?.job.conclusion === 'cancelled') {
      return { action: 'rerun-job', jobId: only.job.id, reason: 'cancelled-internal-error-job' };
    }
    return {
      action: 'rerun-failed-jobs',
      reason: 'all-failed-jobs-are-internal-errors',
    };
  }

  switch (strategy) {
    case 'skip':
      return {
        action: 'skip',
        reason: 'mixed-failure-skipped',
      };
    case 'single-job': {
      // This opt-in selects one root job. GitHub also reruns its dependents.
      if (classification.internalErrorJobs.length === 1) {
        const only = classification.internalErrorJobs[0]!;
        return {
          action: 'rerun-job',
          jobId: only.job.id,
          reason: 'mixed-failure-single-internal-job',
        };
      }
      return {
        action: 'skip',
        reason: 'mixed-failure-multiple-internal-jobs',
      };
    }
    case 'rerun-all-failed':
      return {
        action: 'rerun-failed-jobs',
        reason: 'mixed-failure-rerun-all-failed',
        warnMixedFailure: true,
      };
  }
}

export const GITHUB_MAX_RERUNS = 50;
export const GITHUB_RERUN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export interface RetryPolicyConfig {
  immediateRetries: number;
  delayedRetries: number;
  retryIntervalSeconds: number;
}

export interface RetryPolicyInput {
  runAttempt: number;
  runCreatedAt: string;
  lastCompletedAt: string | null;
  nowMs: number;
  policy: RetryPolicyConfig;
}

export type RetryDecision =
  | {
      shouldRetry: true;
      stage: 'immediate' | 'delayed';
      retryNumber: number;
      totalRetriesAllowed: number;
    }
  | {
      shouldRetry: false;
      reason:
        | 'rerun-window-expired'
        | 'github-rerun-limit-reached'
        | 'retries-exhausted';
      retryNumber: number;
      totalRetriesAllowed: number;
    }
  | {
      shouldRetry: false;
      reason: 'waiting-for-interval';
      retryNumber: number;
      totalRetriesAllowed: number;
      nextEligibleAt: string;
      remainingSeconds: number;
    };

export function evaluateRetryPolicy(input: RetryPolicyInput): RetryDecision {
  const { runAttempt, runCreatedAt, lastCompletedAt, nowMs, policy } = input;
  const retriesUsed = Math.max(0, runAttempt - 1);
  const totalRetriesAllowed = policy.immediateRetries + policy.delayedRetries;
  const retryNumber = retriesUsed + 1;

  const createdMs = Date.parse(runCreatedAt);
  if (Number.isFinite(createdMs) && nowMs - createdMs > GITHUB_RERUN_WINDOW_MS) {
    return {
      shouldRetry: false,
      reason: 'rerun-window-expired',
      retryNumber,
      totalRetriesAllowed,
    };
  }

  if (retriesUsed >= GITHUB_MAX_RERUNS) {
    return {
      shouldRetry: false,
      reason: 'github-rerun-limit-reached',
      retryNumber,
      totalRetriesAllowed,
    };
  }

  if (retriesUsed >= totalRetriesAllowed) {
    return {
      shouldRetry: false,
      reason: 'retries-exhausted',
      retryNumber,
      totalRetriesAllowed,
    };
  }

  if (retriesUsed < policy.immediateRetries) {
    return {
      shouldRetry: true,
      stage: 'immediate',
      retryNumber,
      totalRetriesAllowed,
    };
  }

  const intervalMs = policy.retryIntervalSeconds * 1000;
  if (intervalMs <= 0) {
    return {
      shouldRetry: true,
      stage: 'delayed',
      retryNumber,
      totalRetriesAllowed,
    };
  }

  const lastCompletedMs = lastCompletedAt ? Date.parse(lastCompletedAt) : Number.NaN;
  if (!Number.isFinite(lastCompletedMs)) {
    // Fallback to waiting from now if GitHub omitted completion timestamps.
    return {
      shouldRetry: false,
      reason: 'waiting-for-interval',
      retryNumber,
      totalRetriesAllowed,
      nextEligibleAt: new Date(nowMs + intervalMs).toISOString(),
      remainingSeconds: policy.retryIntervalSeconds,
    };
  }

  const elapsedMs = Math.max(0, nowMs - lastCompletedMs);
  if (elapsedMs >= intervalMs) {
    return {
      shouldRetry: true,
      stage: 'delayed',
      retryNumber,
      totalRetriesAllowed,
    };
  }

  const remainingMs = intervalMs - elapsedMs;
  return {
    shouldRetry: false,
    reason: 'waiting-for-interval',
    retryNumber,
    totalRetriesAllowed,
    nextEligibleAt: new Date(lastCompletedMs + intervalMs).toISOString(),
    remainingSeconds: Math.ceil(remainingMs / 1000),
  };
}

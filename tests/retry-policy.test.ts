import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRetryPolicy } from '../src/retry-policy.js';

const DEFAULT_POLICY = {
  immediateRetries: 3,
  delayedRetries: 5,
  retryIntervalSeconds: 900, // 15m
};

describe('retry-policy', () => {
  const baseCreatedAt = '2026-12-22T10:00:00.000Z';
  const lastCompletedAt = '2026-12-22T12:00:00.000Z';
  const completedMs = Date.parse(lastCompletedAt);

  it('retries immediately for attempts 1, 2, 3 (3 immediate retries)', () => {
    for (const attempt of [1, 2, 3]) {
      const decision = evaluateRetryPolicy({
        runAttempt: attempt,
        runCreatedAt: baseCreatedAt,
        lastCompletedAt,
        nowMs: completedMs + 1000,
        policy: DEFAULT_POLICY,
      });
      assert.deepEqual(decision, {
        shouldRetry: true,
        stage: 'immediate',
        retryNumber: attempt,
        totalRetriesAllowed: 8,
      });
    }
  });

  it('waits 15m before each delayed retry for attempts 4..8', () => {
    // 14m 59s elapsed -> still waiting
    const waiting = evaluateRetryPolicy({
      runAttempt: 4,
      runCreatedAt: baseCreatedAt,
      lastCompletedAt,
      nowMs: completedMs + 899_000,
      policy: DEFAULT_POLICY,
    });
    assert.deepEqual(waiting, {
      shouldRetry: false,
      reason: 'waiting-for-interval',
      retryNumber: 4,
      totalRetriesAllowed: 8,
      nextEligibleAt: '2026-12-22T12:15:00.000Z',
      remainingSeconds: 1,
    });

    // Exactly 15m elapsed -> trigger delayed retry
    for (const attempt of [4, 5, 6, 7, 8]) {
      const ready = evaluateRetryPolicy({
        runAttempt: attempt,
        runCreatedAt: baseCreatedAt,
        lastCompletedAt,
        nowMs: completedMs + 900_000,
        policy: DEFAULT_POLICY,
      });
      assert.deepEqual(ready, {
        shouldRetry: true,
        stage: 'delayed',
        retryNumber: attempt,
        totalRetriesAllowed: 8,
      });
    }
  });

  it('stops after 3 immediate + 5 delayed failures (attempt 9)', () => {
    const exhausted = evaluateRetryPolicy({
      runAttempt: 9,
      runCreatedAt: baseCreatedAt,
      lastCompletedAt,
      nowMs: completedMs + 3600_000,
      policy: DEFAULT_POLICY,
    });
    assert.deepEqual(exhausted, {
      shouldRetry: false,
      reason: 'retries-exhausted',
      retryNumber: 9,
      totalRetriesAllowed: 8,
    });
  });

  it('enforces GitHub 30-day window and 50-rerun hard limit', () => {
    const expired = evaluateRetryPolicy({
      runAttempt: 1,
      runCreatedAt: '2026-11-01T00:00:00.000Z',
      lastCompletedAt,
      nowMs: completedMs,
      policy: DEFAULT_POLICY,
    });
    assert.equal(expired.shouldRetry, false);
    if (!expired.shouldRetry) {
      assert.equal(expired.reason, 'rerun-window-expired');
    }

    const capped = evaluateRetryPolicy({
      runAttempt: 51,
      runCreatedAt: baseCreatedAt,
      lastCompletedAt,
      nowMs: completedMs + 3600_000,
      policy: { immediateRetries: 100, delayedRetries: 0, retryIntervalSeconds: 0 },
    });
    assert.equal(capped.shouldRetry, false);
    if (!capped.shouldRetry) {
      assert.equal(capped.reason, 'github-rerun-limit-reached');
    }
  });

  it('handles zero retry-interval during delayed stage', () => {
    const decision = evaluateRetryPolicy({
      runAttempt: 4,
      runCreatedAt: baseCreatedAt,
      lastCompletedAt,
      nowMs: completedMs,
      policy: { immediateRetries: 3, delayedRetries: 2, retryIntervalSeconds: 0 },
    });
    assert.deepEqual(decision, {
      shouldRetry: true,
      stage: 'delayed',
      retryNumber: 4,
      totalRetriesAllowed: 5,
    });
  });
});

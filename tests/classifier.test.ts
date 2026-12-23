import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  decideRerunPlan,
  findMatchingFailureAnnotation,
  isCandidateForInternalErrorCheck,
  type WorkflowJobSummary,
} from '../src/classifier.js';
import { parseErrorPatterns } from '../src/config.js';

function makeJob(overrides: Partial<WorkflowJobSummary> = {}): WorkflowJobSummary {
  return {
    id: 1,
    check_run_id: 101,
    name: 'build',
    conclusion: 'failure',
    completed_at: '2026-12-22T12:00:00Z',
    runner_id: 0,
    runner_name: null,
    steps: [],
    ...overrides,
  };
}

describe('classifier', () => {
  it('accepts failed job with no steps and no runner', () => {
    assert.deepEqual(isCandidateForInternalErrorCheck(makeJob()), { candidate: true });
    assert.deepEqual(
      isCandidateForInternalErrorCheck(makeJob({ runner_id: null, runner_name: '' })),
      { candidate: true },
    );
  });

  it('checks cancelled jobs only if no runner or steps were assigned', () => {
    const cancelled = makeJob({ conclusion: 'cancelled', runner_name: '' });
    assert.equal(isCandidateForInternalErrorCheck(cancelled).candidate, true);
    assert.equal(
      isCandidateForInternalErrorCheck({ ...cancelled, steps: [{ name: 'Set up job' }] }).candidate,
      false,
    );
  });

  it('rejects jobs that already ran steps or got a runner', () => {
    assert.equal(
      isCandidateForInternalErrorCheck(
        makeJob({ steps: [{ name: 'Set up job', status: 'completed', conclusion: 'failure' }] }),
      ).candidate,
      false,
    );
    assert.equal(
      isCandidateForInternalErrorCheck(makeJob({ runner_id: 123 })).candidate,
      false,
    );
    assert.equal(
      isCandidateForInternalErrorCheck(makeJob({ runner_name: 'GitHub Actions 2' })).candidate,
      false,
    );
    assert.equal(
      isCandidateForInternalErrorCheck(makeJob({ conclusion: 'cancelled', runner_id: 123 })).candidate,
      false,
    );
    assert.equal(
      isCandidateForInternalErrorCheck(makeJob({ conclusion: 'success' })).candidate,
      false,
    );
  });

  it('matches only failure-level annotations against patterns', () => {
    const patterns = parseErrorPatterns('');
    assert.equal(
      findMatchingFailureAnnotation(
        [
          { annotation_level: 'warning', message: 'Internal server error' },
          { annotation_level: 'failure', message: 'Billing limit reached' },
        ],
        patterns,
      ),
      null,
    );
    assert.equal(
      findMatchingFailureAnnotation(
        [
          {
            annotation_level: 'failure',
            message: 'Internal server error. Correlation ID: 1234-5678',
          },
        ],
        patterns,
      ),
      'Internal server error. Correlation ID: 1234-5678',
    );
    assert.equal(
      findMatchingFailureAnnotation(
        [
          {
            annotation_level: 'failure',
            message: 'The job was not acquired by Runner of type hosted even after multiple attempts',
          },
        ],
        patterns,
      ),
      'The job was not acquired by Runner of type hosted even after multiple attempts',
    );
  });

  it('decides rerun plan according to mixed-failure-strategy', () => {
    const internal1 = { job: makeJob({ id: 10 }), matchedMessage: 'Internal server error' };
    const internal2 = { job: makeJob({ id: 11 }), matchedMessage: 'Internal server error' };
    const other = { job: makeJob({ id: 20 }), reason: 'job-started-steps' };

    assert.deepEqual(
      decideRerunPlan(
        { internalErrorJobs: [], otherFailedJobs: [other], ignoredJobs: [] },
        'skip',
      ),
      { action: 'skip', reason: 'no-internal-error-jobs' },
    );

    assert.deepEqual(
      decideRerunPlan(
        { internalErrorJobs: [internal1, internal2], otherFailedJobs: [], ignoredJobs: [] },
        'skip',
      ),
      { action: 'rerun-failed-jobs', reason: 'all-failed-jobs-are-internal-errors' },
    );

    assert.deepEqual(
      decideRerunPlan(
        { internalErrorJobs: [internal1], otherFailedJobs: [other], ignoredJobs: [] },
        'skip',
      ),
      { action: 'skip', reason: 'mixed-failure-skipped' },
    );

    assert.deepEqual(
      decideRerunPlan(
        { internalErrorJobs: [internal1], otherFailedJobs: [other], ignoredJobs: [] },
        'single-job',
      ),
      {
        action: 'rerun-job',
        jobId: 10,
        reason: 'mixed-failure-single-internal-job',
      },
    );

    assert.deepEqual(
      decideRerunPlan(
        { internalErrorJobs: [internal1, internal2], otherFailedJobs: [other], ignoredJobs: [] },
        'single-job',
      ),
      { action: 'skip', reason: 'mixed-failure-multiple-internal-jobs' },
    );

    assert.deepEqual(
      decideRerunPlan(
        { internalErrorJobs: [internal1, internal2], otherFailedJobs: [other], ignoredJobs: [] },
        'rerun-all-failed',
      ),
      {
        action: 'rerun-failed-jobs',
        reason: 'mixed-failure-rerun-all-failed',
        warnMixedFailure: true,
      },
    );
  });
});

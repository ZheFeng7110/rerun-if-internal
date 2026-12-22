import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { CheckRunAnnotation, WorkflowJobSummary } from '../src/classifier.js';
import { parseConfig, type ActionConfig } from '../src/config.js';
import type {
  GitHubApiClient,
  WorkflowDefinition,
  WorkflowRunSummary,
} from '../src/github-client.js';
import {
  extractSelfWorkflowIdentity,
  isConcurrentRerunError,
  matchesWorkflowSelector,
  runAction,
  type Logger,
} from '../src/runner.js';

const NOW_ISO = '2026-12-22T12:30:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);

function makeConfig(overrides: Partial<ActionConfig> = {}): ActionConfig {
  const base = parseConfig({
    token: 'ghs_test',
    workflows: 'ci.yml',
    allWorkflows: 'false',
    runId: '',
    immediateRetries: '3',
    delayedRetries: '5',
    retryInterval: '15m',
    mixedFailureStrategy: 'skip',
    errorPatterns: '',
    includeStartupFailure: 'false',
    lookbackWindow: '24h',
    maxRunsPerScan: '100',
    dryRun: 'false',
  });
  return { ...base, ...overrides };
}

function makeRun(overrides: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary {
  return {
    id: 1001,
    workflow_id: 10,
    name: 'CI',
    path: '.github/workflows/ci.yml',
    status: 'completed',
    conclusion: 'failure',
    run_attempt: 1,
    created_at: '2026-12-22T12:00:00.000Z',
    updated_at: '2026-12-22T12:10:00.000Z',
    ...overrides,
  };
}

function makeJob(overrides: Partial<WorkflowJobSummary> = {}): WorkflowJobSummary {
  return {
    id: 5001,
    name: 'test',
    conclusion: 'failure',
    completed_at: '2026-12-22T12:10:00.000Z',
    runner_id: 0,
    runner_name: null,
    steps: [],
    ...overrides,
  };
}

function makeLogger(): { logger: Logger; warnings: string[]; infos: string[] } {
  const warnings: string[] = [];
  const infos: string[] = [];
  return {
    warnings,
    infos,
    logger: {
      info: (msg) => infos.push(msg),
      warning: (msg) => warnings.push(msg),
      debug: () => {},
    },
  };
}

function makeMockClient(fixtures: {
  runs?: WorkflowRunSummary[];
  workflows?: WorkflowDefinition[];
  jobsByRun?: Record<number, WorkflowJobSummary[]>;
  annotationsByJob?: Record<number, CheckRunAnnotation[]>;
  onRerunFailedJobs?: (runId: number) => Promise<void>;
  onRerunJob?: (jobId: number) => Promise<void>;
}): {
  client: GitHubApiClient;
  rerunFailedRunIds: number[];
  rerunJobIds: number[];
  annotationQueries: number[];
} {
  const runs = fixtures.runs ?? [];
  const workflows = fixtures.workflows ?? [
    { id: 10, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' },
    { id: 20, name: 'Build', path: '.github/workflows/build.yml', state: 'active' },
    {
      id: 99,
      name: 'Watcher',
      path: '.github/workflows/rerun-if-internal.yml',
      state: 'active',
    },
  ];
  const rerunFailedRunIds: number[] = [];
  const rerunJobIds: number[] = [];
  const annotationQueries: number[] = [];

  const client: GitHubApiClient = {
    async getWorkflowRun(runId) {
      const found = runs.find((r) => r.id === runId);
      if (!found) throw new Error(`Run ${runId} not found`);
      return found;
    },
    async listWorkflows() {
      return workflows;
    },
    async listCompletedRunsForWorkflow(workflowId, _createdSinceIso, maxRuns, allowed) {
      return runs
        .filter((r) => r.workflow_id === workflowId && r.conclusion && allowed.has(r.conclusion))
        .slice(0, maxRuns);
    },
    async listCompletedRunsForRepo(_createdSinceIso, maxRuns, allowed, exclude) {
      return runs
        .filter((r) => r.conclusion && allowed.has(r.conclusion) && !exclude(r))
        .slice(0, maxRuns);
    },
    async listJobsForAttempt(runId) {
      return fixtures.jobsByRun?.[runId] ?? [];
    },
    async listAnnotations(checkRunId) {
      annotationQueries.push(checkRunId);
      return fixtures.annotationsByJob?.[checkRunId] ?? [];
    },
    async rerunFailedJobs(runId) {
      if (fixtures.onRerunFailedJobs) {
        await fixtures.onRerunFailedJobs(runId);
      }
      rerunFailedRunIds.push(runId);
    },
    async rerunJob(jobId) {
      if (fixtures.onRerunJob) {
        await fixtures.onRerunJob(jobId);
      }
      rerunJobIds.push(jobId);
    },
  };

  return { client, rerunFailedRunIds, rerunJobIds, annotationQueries };
}

describe('runner helpers', () => {
  it('extracts self workflow path from GITHUB_WORKFLOW_REF', () => {
    const self = extractSelfWorkflowIdentity(
      'Rerun on Internal Server Error',
      'acme/repo/.github/workflows/rerun-if-internal.yml@refs/heads/main',
    );
    assert.deepEqual(self, {
      name: 'Rerun on Internal Server Error',
      path: '.github/workflows/rerun-if-internal.yml',
    });
  });

  it('matches workflow selectors by path, basename, or display name', () => {
    const wf = { name: 'CI Pipeline', path: '.github/workflows/ci.yml' };
    assert.equal(matchesWorkflowSelector(wf, ['ci.yml']), true);
    assert.equal(matchesWorkflowSelector(wf, ['.github/workflows/ci.yml']), true);
    assert.equal(matchesWorkflowSelector(wf, ['./.github/workflows/ci.yml']), true);
    assert.equal(matchesWorkflowSelector(wf, ['ci pipeline']), true);
    assert.equal(matchesWorkflowSelector(wf, ['build.yml']), false);
  });

  it('distinguishes concurrent rerun errors from real permission errors', () => {
    assert.equal(isConcurrentRerunError({ status: 409, message: 'Conflict' }), true);
    assert.equal(
      isConcurrentRerunError(
        Object.assign(new Error('Only jobs from the current attempt can be re-run'), {
          status: 403,
        }),
      ),
      true,
    );
    assert.equal(
      isConcurrentRerunError(
        Object.assign(new Error('Resource not accessible by integration'), {
          status: 403,
        }),
      ),
      false,
    );
  });
});

describe('runAction', () => {
  it('reruns failed jobs immediately on workflow_run when all failed jobs hit Internal server error', async () => {
    const mock = makeMockClient({
      runs: [makeRun({ id: 1001, run_attempt: 1 })],
      jobsByRun: {
        1001: [
          makeJob({ id: 5001, name: 'linux' }),
          makeJob({ id: 5002, name: 'macos' }),
          makeJob({ id: 5003, name: 'lint', conclusion: 'success', runner_id: 1, runner_name: 'r1', steps: [{ name: 'run' }] }),
          makeJob({ id: 5004, name: 'deploy', conclusion: 'skipped' }),
          makeJob({ id: 5005, name: 'sibling', conclusion: 'cancelled' }),
        ],
      },
      annotationsByJob: {
        5001: [{ annotation_level: 'failure', message: 'Internal server error. Correlation ID: aaa' }],
        5002: [{ annotation_level: 'failure', message: 'The job was not acquired by Runner of type hosted even after multiple attempts' }],
      },
    });
    const { logger } = makeLogger();
    const result = await runAction(
      makeConfig(),
      mock.client,
      {
        eventName: 'workflow_run',
        workflowRunId: 1001,
        self: { name: 'Watcher', path: '.github/workflows/rerun-if-internal.yml' },
        nowMs: NOW_MS,
      },
      logger,
    );

    assert.equal(result.mode, 'single-run');
    assert.equal(result.rerunCount, 1);
    assert.deepEqual(mock.rerunFailedRunIds, [1001]);
    assert.deepEqual(mock.rerunJobIds, []);
    assert.equal(result.results[0]?.retryStage, 'immediate');
    assert.equal(result.results[0]?.retryNumber, 1);
  });

  it('skips mixed failures by default and avoids querying annotations for started jobs', async () => {
    const mock = makeMockClient({
      runs: [makeRun({ id: 1002, run_attempt: 1 })],
      jobsByRun: {
        1002: [
          makeJob({ id: 5001, name: 'internal-fail' }),
          makeJob({
            id: 5002,
            name: 'unit-test-fail',
            runner_id: 99,
            runner_name: 'GitHub Actions 1',
            steps: [{ name: 'npm test' }],
          }),
        ],
      },
      annotationsByJob: {
        5001: [{ annotation_level: 'failure', message: 'Internal server error' }],
      },
    });
    const { logger } = makeLogger();
    const result = await runAction(
      makeConfig({ mixedFailureStrategy: 'skip' }),
      mock.client,
      {
        eventName: 'workflow_run',
        workflowRunId: 1002,
        self: { name: 'Watcher', path: '.github/workflows/rerun-if-internal.yml' },
        nowMs: NOW_MS,
      },
      logger,
    );

    assert.equal(result.rerunCount, 0);
    assert.equal(result.results[0]?.reason, 'mixed-failure-skipped');
    assert.deepEqual(mock.annotationQueries, [5001]);
    assert.deepEqual(mock.rerunFailedRunIds, []);
    assert.deepEqual(mock.rerunJobIds, []);
  });

  it('reruns only the single internal-error job when mixed-failure-strategy=single-job', async () => {
    const mock = makeMockClient({
      runs: [makeRun({ id: 1003, run_attempt: 1 })],
      jobsByRun: {
        1003: [
          makeJob({ id: 5001, name: 'internal-fail' }),
          makeJob({ id: 5002, name: 'timed-out-job', conclusion: 'timed_out', runner_id: 1, runner_name: 'r1' }),
        ],
      },
      annotationsByJob: {
        5001: [{ annotation_level: 'failure', message: 'Internal server error' }],
      },
    });
    const { logger } = makeLogger();
    const result = await runAction(
      makeConfig({ mixedFailureStrategy: 'single-job' }),
      mock.client,
      {
        eventName: 'workflow_run',
        workflowRunId: 1003,
        self: { name: 'Watcher', path: '.github/workflows/rerun-if-internal.yml' },
        nowMs: NOW_MS,
      },
      logger,
    );

    assert.equal(result.rerunCount, 1);
    assert.deepEqual(mock.rerunJobIds, [5001]);
    assert.deepEqual(mock.rerunFailedRunIds, []);
    assert.equal(result.results[0]?.rerunMode, 'rerun-job');
    assert.equal(result.results[0]?.rerunJobId, 5001);
  });

  it('requires workflows list in scan mode unless all-workflows is true', async () => {
    const mock = makeMockClient({});
    const { logger } = makeLogger();
    await assert.rejects(
      () =>
        runAction(
          makeConfig({ workflows: [], allWorkflows: false }),
          mock.client,
          {
            eventName: 'schedule',
            self: { name: 'Watcher', path: '.github/workflows/rerun-if-internal.yml' },
            nowMs: NOW_MS,
          },
          logger,
        ),
      /all-workflows/,
    );
  });

  it('scans all workflows (excluding self) when all-workflows=true and enforces delayed interval', async () => {
    const mock = makeMockClient({
      runs: [
        // Self workflow run: must be excluded.
        makeRun({
          id: 9001,
          workflow_id: 99,
          name: 'Watcher',
          path: '.github/workflows/rerun-if-internal.yml',
        }),
        // Attempt 4 completed 20m ago -> eligible for delayed retry #4.
        makeRun({
          id: 2001,
          workflow_id: 10,
          run_attempt: 4,
          updated_at: '2026-12-22T12:10:00.000Z',
        }),
        // Attempt 4 completed 5m ago -> must wait 10m more.
        makeRun({
          id: 2002,
          workflow_id: 20,
          name: 'Build',
          path: '.github/workflows/build.yml',
          run_attempt: 4,
          updated_at: '2026-12-22T12:25:00.000Z',
        }),
        // Attempt 9 -> exhausted, should skip without fetching annotations.
        makeRun({
          id: 2003,
          workflow_id: 20,
          name: 'Build',
          path: '.github/workflows/build.yml',
          run_attempt: 9,
        }),
      ],
      jobsByRun: {
        2001: [makeJob({ id: 6001, completed_at: '2026-12-22T12:10:00.000Z' })],
        2002: [makeJob({ id: 6002, completed_at: '2026-12-22T12:25:00.000Z' })],
      },
      annotationsByJob: {
        6001: [{ annotation_level: 'failure', message: 'Internal server error' }],
        6002: [{ annotation_level: 'failure', message: 'Internal server error' }],
      },
    });
    const { logger } = makeLogger();
    const result = await runAction(
      makeConfig({ workflows: [], allWorkflows: true }),
      mock.client,
      {
        eventName: 'schedule',
        self: { name: 'Watcher', path: '.github/workflows/rerun-if-internal.yml' },
        nowMs: NOW_MS,
      },
      logger,
    );

    assert.equal(result.mode, 'scan');
    assert.equal(result.evaluatedCount, 3);
    assert.equal(result.rerunCount, 1);
    assert.equal(result.skippedCount, 2);
    assert.deepEqual(mock.rerunFailedRunIds, [2001]);

    const r2002 = result.results.find((r) => r.runId === 2002);
    assert.equal(r2002?.reason, 'waiting-for-interval');
    assert.equal(r2002?.nextEligibleAt, '2026-12-22T12:40:00.000Z');

    const r2003 = result.results.find((r) => r.runId === 2003);
    assert.equal(r2003?.reason, 'retries-exhausted');
  });

  it('respects dry-run mode and handles concurrent 409 rerun errors gracefully', async () => {
    const dryMock = makeMockClient({
      runs: [makeRun({ id: 3001 })],
      jobsByRun: { 3001: [makeJob({ id: 7001 })] },
      annotationsByJob: {
        7001: [{ annotation_level: 'failure', message: 'Internal server error' }],
      },
    });
    const { logger } = makeLogger();
    const dryRes = await runAction(
      makeConfig({ dryRun: true }),
      dryMock.client,
      {
        eventName: 'workflow_run',
        workflowRunId: 3001,
        self: { name: 'Watcher', path: '.github/workflows/rerun-if-internal.yml' },
        nowMs: NOW_MS,
      },
      logger,
    );
    assert.equal(dryRes.rerunCount, 0);
    assert.equal(dryRes.wouldRerunCount, 1);
    assert.equal(dryRes.results[0]?.decision, 'would-rerun');
    assert.deepEqual(dryMock.rerunFailedRunIds, []);

    const raceMock = makeMockClient({
      runs: [makeRun({ id: 3002 })],
      jobsByRun: { 3002: [makeJob({ id: 7002 })] },
      annotationsByJob: {
        7002: [{ annotation_level: 'failure', message: 'Internal server error' }],
      },
      onRerunFailedJobs: async () => {
        throw Object.assign(new Error('This workflow is already running'), { status: 403 });
      },
    });
    const raceRes = await runAction(
      makeConfig(),
      raceMock.client,
      {
        eventName: 'workflow_run',
        workflowRunId: 3002,
        self: { name: 'Watcher', path: '.github/workflows/rerun-if-internal.yml' },
        nowMs: NOW_MS,
      },
      logger,
    );
    assert.equal(raceRes.rerunCount, 0);
    assert.equal(raceRes.skippedCount, 1);
    assert.equal(raceRes.results[0]?.reason, 'already-running-or-superseded');
  });

  it('scans only listed workflows by default and skips startup_failure without jobs', async () => {
    const mock = makeMockClient({
      runs: [
        makeRun({ id: 4001, workflow_id: 10, conclusion: 'startup_failure' }),
        makeRun({ id: 4002, workflow_id: 20, name: 'Build', path: '.github/workflows/build.yml' }),
      ],
      jobsByRun: {
        4001: [],
        4002: [makeJob({ id: 8002 })],
      },
      annotationsByJob: {
        8002: [{ annotation_level: 'failure', message: 'Internal server error' }],
      },
    });
    const { logger, warnings } = makeLogger();
    const res = await runAction(
      makeConfig({ workflows: ['ci.yml', 'missing.yml'], includeStartupFailure: true }),
      mock.client,
      {
        eventName: 'schedule',
        self: { name: 'Watcher', path: '.github/workflows/rerun-if-internal.yml' },
        nowMs: NOW_MS,
      },
      logger,
    );

    assert.equal(res.evaluatedCount, 1);
    assert.equal(res.results[0]?.runId, 4001);
    assert.equal(res.results[0]?.reason, 'startup-failure-without-jobs');
    assert.equal(warnings.length, 1);
    assert.deepEqual(mock.rerunFailedRunIds, []);
  });
});

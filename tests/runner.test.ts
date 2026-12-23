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
const scanContext = {
  eventName: 'schedule',
  self: { name: 'Watcher', path: '.github/workflows/rerun-if-internal.yml' },
  nowMs: NOW_MS,
};
const internalError = { annotation_level: 'failure', message: 'Internal server error' };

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
    check_run_id: overrides.id ?? 5001,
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
  annotationsByCheckRun?: Record<number, CheckRunAnnotation[]>;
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
      return fixtures.annotationsByCheckRun?.[checkRunId] ?? [];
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

  it('matches repository-qualified paths with a ref, including refs containing slashes', () => {
    const wf = { name: 'Pipeline', path: 'acme/repo/.github/workflows/CI.yml@refs/heads/main' };
    assert.equal(matchesWorkflowSelector(wf, ['ci.yml']), true);
    assert.equal(matchesWorkflowSelector(wf, ['.github/workflows/ci.yml']), true);
    assert.equal(matchesWorkflowSelector(wf, ['main']), false);
    assert.equal(matchesWorkflowSelector(wf, ['acme/repo/.github/workflows/ci.yml@dev']), true);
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
      annotationsByCheckRun: {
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

  it('targets the cancelled macOS job when a hosted runner never acquired it', async () => {
    const mock = makeMockClient({
      runs: [makeRun()],
      jobsByRun: {
        1001: [
          makeJob({ name: 'macos-latest', conclusion: 'cancelled', runner_name: '' }),
          makeJob({ id: 5002, conclusion: 'success' }),
          makeJob({ id: 5003, conclusion: 'success' }),
        ],
      },
      annotationsByCheckRun: {
        5001: [
          { annotation_level: 'notice', message: 'Longer queue times' },
          { annotation_level: 'failure', message: 'The job was not acquired by Runner of type hosted even after multiple attempts' },
        ],
      },
    });
    const result = await runAction(
      makeConfig(),
      mock.client,
      { ...scanContext, eventName: 'workflow_run', workflowRunId: 1001 },
      makeLogger().logger,
    );

    assert.deepEqual(mock.annotationQueries, [5001]);
    assert.deepEqual(result.results[0]?.internalErrorJobIds, [5001]);
    assert.deepEqual(mock.rerunJobIds, [5001]);
    assert.deepEqual(mock.rerunFailedRunIds, []);
  });

  it('ignores cancellations without a matching failure annotation', async () => {
    const cancelled = makeJob({ conclusion: 'cancelled' });
    const mock = makeMockClient({
      runs: [makeRun()],
      jobsByRun: {
        1001: [
          cancelled,
          { ...cancelled, id: 5002, check_run_id: 5002 },
          { ...cancelled, id: 5003, check_run_id: null },
          { ...cancelled, id: 5004, check_run_id: 5004, runner_id: 42 },
          { ...cancelled, id: 5005, check_run_id: 5005, steps: [{ name: 'Set up job' }] },
        ],
      },
      annotationsByCheckRun: {
        5002: [
          { annotation_level: 'notice', message: 'Internal server error' },
          { annotation_level: 'failure', message: 'Cancelled by user' },
        ],
      },
    });
    const result = await runAction(makeConfig(), mock.client, scanContext, makeLogger().logger);

    assert.deepEqual(mock.annotationQueries, [5001, 5002]);
    assert.deepEqual(result.results[0]?.otherFailedJobIds, []);
    assert.equal(result.results[0]?.reason, 'no-internal-error-jobs');
    assert.equal(result.rerunCount, 0);
  });

  it('respects the mixed failure policy for a cancelled platform job', async () => {
    const mock = makeMockClient({
      runs: [makeRun()],
      jobsByRun: {
        1001: [makeJob({ conclusion: 'cancelled' }), makeJob({ id: 5002, runner_id: 42 })],
      },
      annotationsByCheckRun: { 5001: [internalError] },
    });
    const { logger } = makeLogger();
    const result = await runAction(makeConfig(), mock.client, scanContext, logger);
    assert.equal(result.results[0]?.reason, 'mixed-failure-skipped');
    assert.deepEqual(mock.rerunJobIds, []);

    await runAction(makeConfig({ mixedFailureStrategy: 'single-job' }), mock.client, scanContext, logger);
    assert.deepEqual(mock.rerunJobIds, [5001]);
    assert.deepEqual(mock.rerunFailedRunIds, []);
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
      annotationsByCheckRun: {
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

  it('uses the check-run ID for annotations and warns about dependents before targeting the job ID', async () => {
    const mock = makeMockClient({
      runs: [makeRun({ id: 1003, run_attempt: 1 })],
      jobsByRun: {
        1003: [
          makeJob({ id: 5001, check_run_id: 4, name: 'internal-fail' }),
          makeJob({ id: 5002, name: 'timed-out-job', conclusion: 'timed_out', runner_id: 1, runner_name: 'r1' }),
        ],
      },
      annotationsByCheckRun: {
        4: [internalError],
      },
    });
    const { logger, warnings } = makeLogger();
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
    assert.deepEqual(mock.annotationQueries, [4]);
    assert.deepEqual(mock.rerunJobIds, [5001]);
    assert.match(warnings[0]!, /dependent jobs.*unrelated/);
    assert.deepEqual(mock.rerunFailedRunIds, []);
    assert.equal(result.results[0]?.rerunMode, 'rerun-job');
    assert.equal(result.results[0]?.rerunJobId, 5001);
  });

  it('treats unverifiable failures as other failures without guessing a check-run ID', async () => {
    const mock = makeMockClient({
      runs: [makeRun()],
      jobsByRun: { 1001: [makeJob(), makeJob({ id: 5002, check_run_id: null })] },
      annotationsByCheckRun: { 5001: [internalError], 5002: [internalError] },
    });
    const { logger, warnings } = makeLogger();
    const result = await runAction(makeConfig(), mock.client, scanContext, logger);
    assert.deepEqual(mock.annotationQueries, [5001]);
    assert.deepEqual(result.results[0]?.otherFailedJobIds, [5002]);
    assert.equal(result.results[0]?.reason, 'mixed-failure-skipped');
    assert.match(warnings[0]!, /check_run_url/);
    assert.deepEqual(mock.rerunFailedRunIds, []);
  });

  for (const changed of [{ run_attempt: 2 }, { status: 'in_progress' }, { conclusion: 'success' }]) {
    it(`discards a stale rerun plan after inspecting jobs when ${JSON.stringify(changed)}`, async () => {
      const mock = makeMockClient({
        runs: [makeRun()],
        jobsByRun: { 1001: [makeJob()] },
        annotationsByCheckRun: { 5001: [internalError] },
      });
      mock.client.getWorkflowRun = async () => {
        assert.deepEqual(mock.annotationQueries, [5001]);
        return makeRun(changed);
      };
      const result = await runAction(makeConfig(), mock.client, scanContext, makeLogger().logger);
      assert.equal(result.results[0]?.reason, 'already-running-or-superseded');
      assert.equal(result.results[0]?.attempt, 1);
      assert.deepEqual(mock.rerunFailedRunIds, []);
      assert.deepEqual(mock.rerunJobIds, []);
    });
  }

  it('records a deleted run and keeps results from before and after the 404', async () => {
    const mock = makeMockClient({
      runs: [1, 2, 3].map((id) => makeRun({ id })),
      annotationsByCheckRun: { 5001: [internalError] },
    });
    mock.client.listJobsForAttempt = async (id) => {
      if (id === 2) throw Object.assign(new Error('Not Found'), { status: 404 });
      return [makeJob()];
    };
    const { logger, warnings } = makeLogger();
    const result = await runAction(makeConfig({ allWorkflows: true }), mock.client, scanContext, logger);
    assert.deepEqual(mock.rerunFailedRunIds, [1, 3]);
    assert.equal(result.rerunCount, 2);
    assert.equal(result.skippedCount, 1);
    assert.equal(result.results[1]?.runId, 2);
    assert.equal(result.results[1]?.reason, 'run-api-error:404');
    assert.match(warnings[0]!, /#2.*404/);
  });

  it('propagates permission, rate limit, service and unexpected errors during a scan', async () => {
    for (const status of [401, 403, 429, 503, undefined]) {
      const mock = makeMockClient({ runs: [makeRun()], jobsByRun: { 1001: [makeJob()] } });
      const error = Object.assign(new Error('API error'), { status });
      mock.client.listAnnotations = async () => { throw error; };
      await assert.rejects(
        runAction(makeConfig(), mock.client, scanContext, makeLogger().logger),
        error,
      );
    }
  });

  it('keeps API failures visible in explicit single-run mode', async () => {
    const mock = makeMockClient({ runs: [makeRun()] });
    mock.client.listJobsForAttempt = async () => {
      throw Object.assign(new Error('Not Found'), { status: 404 });
    };
    await assert.rejects(
      runAction(makeConfig({ runId: 1001 }), mock.client, scanContext, makeLogger().logger),
      /Not Found/,
    );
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
          path: 'acme/repo/.github/workflows/rerun-if-internal.yml@main',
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
      annotationsByCheckRun: {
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
      annotationsByCheckRun: {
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
      annotationsByCheckRun: {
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
      annotationsByCheckRun: {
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

  it('logs single-run mode and evaluation lines including nextEligibleAt when waiting', async () => {
    const mock = makeMockClient({
      runs: [
        makeRun({
          id: 51277167121,
          name: 'Build and Tests',
          run_attempt: 4,
          updated_at: '2026-12-22T12:25:00.000Z',
        }),
      ],
      jobsByRun: {
        51277167121: [makeJob({ id: 9001, completed_at: '2026-12-22T12:25:00.000Z' })],
      },
      annotationsByCheckRun: {
        9001: [internalError],
      },
    });
    const { logger, infos } = makeLogger();
    const res = await runAction(
      makeConfig({ runId: 51277167121 }),
      mock.client,
      { ...scanContext, eventName: 'workflow_dispatch' },
      logger,
    );

    assert.equal(res.results[0]?.reason, 'waiting-for-interval');
    assert.deepEqual(infos, [
      'Mode: single-run (run #51277167121)',
      'Run #51277167121 (Build and Tests, attempt 4): skipped (waiting-for-interval) nextEligibleAt=2026-12-22T12:40:00.000Z',
    ]);
  });
});

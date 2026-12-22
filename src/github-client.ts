import * as core from '@actions/core';
import * as github from '@actions/github';
import type { CheckRunAnnotation, WorkflowJobSummary } from './classifier.js';

export interface WorkflowDefinition {
  id: number;
  name: string;
  path: string;
  state: string;
}

export interface WorkflowRunSummary {
  id: number;
  workflow_id: number;
  name: string;
  path: string;
  status: string | null;
  conclusion: string | null;
  run_attempt: number;
  created_at: string;
  updated_at: string;
  html_url?: string;
}

export interface GitHubApiClient {
  getWorkflowRun(runId: number): Promise<WorkflowRunSummary>;
  listWorkflows(): Promise<WorkflowDefinition[]>;
  listCompletedRunsForWorkflow(
    workflowId: number,
    createdSinceIso: string,
    maxRuns: number,
    allowedConclusions: Set<string>,
    createdUntilMs?: number,
  ): Promise<WorkflowRunSummary[]>;
  listCompletedRunsForRepo(
    createdSinceIso: string,
    maxRuns: number,
    allowedConclusions: Set<string>,
    excludeWorkflow: (run: WorkflowRunSummary) => boolean,
    createdUntilMs?: number,
  ): Promise<WorkflowRunSummary[]>;
  listJobsForAttempt(
    runId: number,
    attemptNumber: number,
  ): Promise<WorkflowJobSummary[]>;
  listAnnotations(checkRunId: number): Promise<CheckRunAnnotation[]>;
  rerunFailedJobs(runId: number): Promise<void>;
  rerunJob(jobId: number): Promise<void>;
}

const PAGE_SIZE = 100;
const SEARCH_LIMIT = 1000;

function checkRunId(url: string | null | undefined): number | null {
  const path = url && URL.parse(url)?.pathname;
  const match = path && /\/check-runs\/(\d+)\/?$/.exec(path);
  const id = match ? Number(match[1]) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function isoSecond(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
}

export function createOctokitClient(
  token: string,
  owner: string,
  repo: string,
  options?: Parameters<typeof github.getOctokit>[1],
): GitHubApiClient {
  const octokit = github.getOctokit(token, options);
  const actions = octokit.rest.actions;

  type RawRun = Awaited<ReturnType<typeof actions.getWorkflowRun>>['data'];

  function summarizeRun(run: RawRun): WorkflowRunSummary {
    return {
      id: run.id,
      workflow_id: run.workflow_id,
      name: run.name ?? '',
      path: run.path,
      status: run.status,
      conclusion: run.conclusion,
      run_attempt: run.run_attempt ?? 1,
      created_at: run.created_at,
      updated_at: run.updated_at,
      html_url: run.html_url,
    };
  }

  async function listCompletedRuns(
    createdSinceIso: string,
    createdUntilMs = Date.now(),
    maxRuns: number,
    allowedConclusions: Set<string>,
    workflowId?: number,
    excludeWorkflow?: (run: WorkflowRunSummary) => boolean,
  ): Promise<WorkflowRunSummary[]> {
    const results = new Map<number, WorkflowRunSummary>();
    // startup_failure isn't a supported REST status filter.
    const status =
      allowedConclusions.size === 1 && allowedConclusions.has('failure')
        ? 'failure'
        : 'completed';

    async function scanRange(from: number, through: number): Promise<void> {
      if (results.size >= maxRuns || from > through) return;
      const created = `${isoSecond(from)}..${isoSecond(through)}`;
      for (let page = 1; page * PAGE_SIZE <= SEARCH_LIMIT; page++) {
        const params = { owner, repo, status, created, per_page: PAGE_SIZE, page } as const;
        const { data } = workflowId === undefined
          ? await actions.listWorkflowRunsForRepo(params)
          : await actions.listWorkflowRuns({ ...params, workflow_id: workflowId });

        for (const raw of data.workflow_runs) {
          if (!raw.conclusion || !allowedConclusions.has(raw.conclusion)) continue;
          const run = summarizeRun(raw);
          if (excludeWorkflow?.(run)) continue;
          results.set(run.id, run);
          if (results.size >= maxRuns) return;
        }

        // GitHub caps filtered searches, even when more pages would be needed.
        // Re-query disjoint, inclusive seconds newest first. Deduplicate the probe page.
        if (page === 1 && data.total_count >= SEARCH_LIMIT && from < through) {
          const middle = Math.floor((from + through) / 2);
          await scanRange(middle + 1, through);
          await scanRange(from, middle);
          return;
        }
        if (data.workflow_runs.length < PAGE_SIZE) return;
        if (page * PAGE_SIZE === SEARCH_LIMIT) {
          core.warning(
            `GitHub search reached ${SEARCH_LIMIT} runs in ${created}. Some runs may be missing.`,
          );
        }
        if (page * PAGE_SIZE >= data.total_count) return;
      }
    }

    await scanRange(
      Math.ceil(Date.parse(createdSinceIso) / 1000),
      Math.floor(createdUntilMs / 1000),
    );
    return [...results.values()];
  }

  return {
    async getWorkflowRun(runId: number): Promise<WorkflowRunSummary> {
      const { data } = await actions.getWorkflowRun({ owner, repo, run_id: runId });
      return summarizeRun(data);
    },

    async listWorkflows(): Promise<WorkflowDefinition[]> {
      const workflows = await octokit.paginate(
        actions.listRepoWorkflows,
        { owner, repo, per_page: 100 },
      );
      return workflows.map((wf) => ({
        id: wf.id,
        name: wf.name,
        path: wf.path,
        state: wf.state,
      }));
    },

    listCompletedRunsForWorkflow(workflowId, since, maxRuns, allowed, until) {
      return listCompletedRuns(since, until, maxRuns, allowed, workflowId);
    },

    listCompletedRunsForRepo(since, maxRuns, allowed, exclude, until) {
      return listCompletedRuns(since, until, maxRuns, allowed, undefined, exclude);
    },

    async listJobsForAttempt(
      runId: number,
      attemptNumber: number,
    ): Promise<WorkflowJobSummary[]> {
      const jobs = await octokit.paginate(
        actions.listJobsForWorkflowRunAttempt,
        {
          owner,
          repo,
          run_id: runId,
          attempt_number: attemptNumber,
          per_page: 100,
        },
      );
      return jobs.map((job) => ({
        id: job.id,
        check_run_id: checkRunId(job.check_run_url),
        name: job.name,
        conclusion: job.conclusion,
        completed_at: job.completed_at,
        runner_id: job.runner_id,
        runner_name: job.runner_name,
        steps: job.steps,
      }));
    },

    async listAnnotations(checkRunId: number): Promise<CheckRunAnnotation[]> {
      const annotations = await octokit.paginate(
        octokit.rest.checks.listAnnotations,
        {
          owner,
          repo,
          check_run_id: checkRunId,
          per_page: 100,
        },
      );
      return annotations.map((ann) => ({
        annotation_level: ann.annotation_level,
        message: ann.message,
      }));
    },

    async rerunFailedJobs(runId: number): Promise<void> {
      await actions.reRunWorkflowFailedJobs({
        owner,
        repo,
        run_id: runId,
      });
    },

    async rerunJob(jobId: number): Promise<void> {
      await actions.reRunJobForWorkflowRun({
        owner,
        repo,
        job_id: jobId,
      });
    },
  };
}

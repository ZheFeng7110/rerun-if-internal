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
  ): Promise<WorkflowRunSummary[]>;
  listCompletedRunsForRepo(
    createdSinceIso: string,
    maxRuns: number,
    allowedConclusions: Set<string>,
    excludeWorkflow: (run: WorkflowRunSummary) => boolean,
  ): Promise<WorkflowRunSummary[]>;
  listJobsForAttempt(
    runId: number,
    attemptNumber: number,
  ): Promise<WorkflowJobSummary[]>;
  listAnnotations(checkRunId: number): Promise<CheckRunAnnotation[]>;
  rerunFailedJobs(runId: number): Promise<void>;
  rerunJob(jobId: number): Promise<void>;
}

const MAX_SCAN_PAGES = 20;

export function createOctokitClient(
  token: string,
  owner: string,
  repo: string,
): GitHubApiClient {
  const octokit = github.getOctokit(token);

  return {
    async getWorkflowRun(runId: number): Promise<WorkflowRunSummary> {
      const { data } = await octokit.rest.actions.getWorkflowRun({
        owner,
        repo,
        run_id: runId,
      });
      return {
        id: data.id,
        workflow_id: data.workflow_id,
        name: data.name ?? '',
        path: data.path,
        status: data.status,
        conclusion: data.conclusion,
        run_attempt: data.run_attempt ?? 1,
        created_at: data.created_at,
        updated_at: data.updated_at,
        html_url: data.html_url,
      };
    },

    async listWorkflows(): Promise<WorkflowDefinition[]> {
      const workflows = await octokit.paginate(
        octokit.rest.actions.listRepoWorkflows,
        { owner, repo, per_page: 100 },
      );
      return workflows.map((wf) => ({
        id: wf.id,
        name: wf.name,
        path: wf.path,
        state: wf.state,
      }));
    },

    async listCompletedRunsForWorkflow(
      workflowId: number,
      createdSinceIso: string,
      maxRuns: number,
      allowedConclusions: Set<string>,
    ): Promise<WorkflowRunSummary[]> {
      const results: WorkflowRunSummary[] = [];
      for (let page = 1; page <= MAX_SCAN_PAGES && results.length < maxRuns; page += 1) {
        const { data } = await octokit.rest.actions.listWorkflowRuns({
          owner,
          repo,
          workflow_id: workflowId,
          status: 'completed',
          created: `>=${createdSinceIso}`,
          per_page: 100,
          page,
        });
        for (const run of data.workflow_runs) {
          if (results.length >= maxRuns) break;
          if (!run.conclusion || !allowedConclusions.has(run.conclusion)) continue;
          results.push({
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
          });
        }
        if (data.workflow_runs.length < 100) break;
      }
      return results;
    },

    async listCompletedRunsForRepo(
      createdSinceIso: string,
      maxRuns: number,
      allowedConclusions: Set<string>,
      excludeWorkflow: (run: WorkflowRunSummary) => boolean,
    ): Promise<WorkflowRunSummary[]> {
      const results: WorkflowRunSummary[] = [];
      for (let page = 1; page <= MAX_SCAN_PAGES && results.length < maxRuns; page += 1) {
        const { data } = await octokit.rest.actions.listWorkflowRunsForRepo({
          owner,
          repo,
          status: 'completed',
          created: `>=${createdSinceIso}`,
          per_page: 100,
          page,
        });
        for (const raw of data.workflow_runs) {
          if (results.length >= maxRuns) break;
          if (!raw.conclusion || !allowedConclusions.has(raw.conclusion)) continue;
          const run: WorkflowRunSummary = {
            id: raw.id,
            workflow_id: raw.workflow_id,
            name: raw.name ?? '',
            path: raw.path,
            status: raw.status,
            conclusion: raw.conclusion,
            run_attempt: raw.run_attempt ?? 1,
            created_at: raw.created_at,
            updated_at: raw.updated_at,
            html_url: raw.html_url,
          };
          if (excludeWorkflow(run)) continue;
          results.push(run);
        }
        if (data.workflow_runs.length < 100) break;
      }
      return results;
    },

    async listJobsForAttempt(
      runId: number,
      attemptNumber: number,
    ): Promise<WorkflowJobSummary[]> {
      const jobs = await octokit.paginate(
        octokit.rest.actions.listJobsForWorkflowRunAttempt,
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
      await octokit.rest.actions.reRunWorkflowFailedJobs({
        owner,
        repo,
        run_id: runId,
      });
    },

    async rerunJob(jobId: number): Promise<void> {
      await octokit.rest.actions.reRunJobForWorkflowRun({
        owner,
        repo,
        job_id: jobId,
      });
    },
  };
}

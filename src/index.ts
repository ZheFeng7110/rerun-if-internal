import * as core from '@actions/core';
import * as github from '@actions/github';
import { parseConfig } from './config.js';
import { createOctokitClient } from './github-client.js';
import {
  extractSelfWorkflowIdentity,
  runAction,
  type ActionResult,
} from './runner.js';
import { writeStepSummary } from './summary.js';

async function main(): Promise<void> {
  const config = parseConfig({
    token: core.getInput('token'),
    workflows: core.getInput('workflows'),
    allWorkflows: core.getInput('all-workflows'),
    runId: core.getInput('run-id'),
    immediateRetries: core.getInput('immediate-retries'),
    delayedRetries: core.getInput('delayed-retries'),
    retryInterval: core.getInput('retry-interval'),
    mixedFailureStrategy: core.getInput('mixed-failure-strategy'),
    errorPatterns: core.getInput('error-patterns'),
    includeStartupFailure: core.getInput('include-startup-failure'),
    lookbackWindow: core.getInput('lookback-window'),
    maxRunsPerScan: core.getInput('max-runs-per-scan'),
    dryRun: core.getInput('dry-run'),
  });

  const { owner, repo } = github.context.repo;
  const client = createOctokitClient(config.token, owner, repo);

  const workflowRunPayload = github.context.payload.workflow_run as
    | { id?: number }
    | undefined;

  const statusLines: string[] = [];
  let result: ActionResult;
  try {
    result = await runAction(
      config,
      client,
      {
        eventName: github.context.eventName,
        workflowRunId:
          typeof workflowRunPayload?.id === 'number'
            ? workflowRunPayload.id
            : undefined,
        self: extractSelfWorkflowIdentity(
          github.context.workflow,
          process.env.GITHUB_WORKFLOW_REF,
        ),
      },
      {
        info: (msg) => {
          statusLines.push(msg);
          core.info(msg);
        },
        warning: (msg) => core.warning(msg),
        debug: (msg) => core.debug(msg),
      },
    );
  } finally {
    await writeStepSummary(statusLines);
  }

  core.setOutput('mode', result.mode);
  core.setOutput('evaluated-count', String(result.evaluatedCount));
  core.setOutput('rerun-count', String(result.rerunCount));
  core.setOutput('would-rerun-count', String(result.wouldRerunCount));
  core.setOutput('skipped-count', String(result.skippedCount));
  core.setOutput('results', JSON.stringify(result.results));
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  core.setFailed(message);
});

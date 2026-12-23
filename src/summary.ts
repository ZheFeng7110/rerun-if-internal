import * as core from '@actions/core';

export const SUMMARY_HEADING = 'Rerun if Internal Server Error';
const SUMMARY_ENV_VAR = 'GITHUB_STEP_SUMMARY';

export interface WriteSummaryOptions {
  env?: NodeJS.ProcessEnv;
  write?: (markdown: string) => Promise<void>;
  warning?: (message: string) => void;
}

export function formatStepSummary(statusLines: readonly string[]): string {
  if (statusLines.length === 0) return '';

  const body = statusLines
    .map((line) => line.replace(/\r\n?/g, '\n'))
    .join('\n');

  let maxBackticks = 0;
  for (const match of body.matchAll(/`+/g)) {
    if (match[0].length > maxBackticks) {
      maxBackticks = match[0].length;
    }
  }
  const fence = '`'.repeat(Math.max(3, maxBackticks + 1));

  return `### ${SUMMARY_HEADING}\n\n${fence}text\n${body}\n${fence}\n\n`;
}

export async function writeStepSummary(
  statusLines: readonly string[],
  options?: WriteSummaryOptions,
): Promise<boolean> {
  if (statusLines.length === 0) return false;

  const env = options?.env ?? process.env;
  if (!env[SUMMARY_ENV_VAR]?.trim()) return false;

  const markdown = formatStepSummary(statusLines);
  const usingDefaultWriter = !options?.write;

  try {
    if (options?.write) {
      await options.write(markdown);
    } else {
      await core.summary.emptyBuffer().addRaw(markdown).write();
    }
    return true;
  } catch (err) {
    if (usingDefaultWriter) {
      core.summary.emptyBuffer();
    }
    const message = err instanceof Error ? err.message : String(err);
    const warn = options?.warning ?? core.warning;
    warn(`Failed to write job summary: ${message}`);
    return false;
  }
}

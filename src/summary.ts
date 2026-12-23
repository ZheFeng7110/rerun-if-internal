import * as core from '@actions/core';

export const SUMMARY_HEADING = 'Rerun if Internal Server Error';
const SUMMARY_ENV_VAR = 'GITHUB_STEP_SUMMARY';
const MAX_SUMMARY_BYTES = 1024 * 1024;

export interface WriteSummaryOptions {
  env?: NodeJS.ProcessEnv;
  write?: (markdown: string) => Promise<void>;
  warning?: (message: string) => void;
}

function renderSummary(body: string, fence: string, omitted: number): string {
  return `### ${SUMMARY_HEADING}\n\n${fence}text\n${body}${fence}\n\n${omissionNotice(omitted)}`;
}

function omissionNotice(count: number): string {
  if (count === 0) return '';
  return `*Summary truncated to 1 MiB. ${count} status ${count === 1 ? 'line' : 'lines'} omitted. See the step log for details.*\n\n`;
}

export function formatStepSummary(statusLines: readonly string[]): string {
  if (statusLines.length === 0) return '';

  const lines: string[] = [];
  let bytes = Buffer.byteLength(renderSummary('', '', 0));
  let fenceLength = 3;
  let kept = 0;
  let keptFenceLength = fenceLength;

  for (const raw of statusLines) {
    const line = raw.replace(/\r\n?/g, '\n') + '\n';
    bytes += Buffer.byteLength(line);
    if (bytes > MAX_SUMMARY_BYTES) break;

    for (const match of line.matchAll(/`+/g)) {
      fenceLength = Math.max(fenceLength, match[0].length + 1);
    }
    const total = bytes + 2 * fenceLength;
    if (total > MAX_SUMMARY_BYTES) break;
    lines.push(line);

    // A short final line may still fit once the omission notice is no longer needed.
    const omitted = statusLines.length - lines.length;
    if (total + Buffer.byteLength(omissionNotice(omitted)) <= MAX_SUMMARY_BYTES) {
      kept = lines.length;
      keptFenceLength = fenceLength;
    }
  }

  lines.length = kept;
  return renderSummary(lines.join(''), '`'.repeat(keptFenceLength), statusLines.length - kept);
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

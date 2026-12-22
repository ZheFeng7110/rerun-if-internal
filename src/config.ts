export type MixedFailureStrategy = 'skip' | 'single-job' | 'rerun-all-failed';

export const DEFAULT_ERROR_PATTERNS = [
  'Internal server error\\.?',
  'The job was not acquired by Runner .* even after multiple attempts',
] as const;

export interface RawInputs {
  token: string;
  workflows: string;
  allWorkflows: string;
  runId: string;
  immediateRetries: string;
  delayedRetries: string;
  retryInterval: string;
  mixedFailureStrategy: string;
  errorPatterns: string;
  includeStartupFailure: string;
  lookbackWindow: string;
  maxRunsPerScan: string;
  dryRun: string;
}

export interface ActionConfig {
  token: string;
  workflows: string[];
  allWorkflows: boolean;
  runId?: number;
  immediateRetries: number;
  delayedRetries: number;
  retryIntervalSeconds: number;
  mixedFailureStrategy: MixedFailureStrategy;
  errorPatterns: RegExp[];
  includeStartupFailure: boolean;
  lookbackWindowSeconds: number;
  maxRunsPerScan: number;
  dryRun: boolean;
}

const DURATION_UNITS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
};

export function parseDurationSeconds(
  raw: string,
  fieldName: string,
  options: { allowZero?: boolean } = {},
): number {
  const trimmed = raw.trim();
  const match = /^(\d+)([smhd])?$/i.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid duration for "${fieldName}": "${raw}". Expected a non-negative integer optionally suffixed with s, m, h, or d (e.g. "900", "15m", "24h").`,
    );
  }
  const amount = Number.parseInt(match[1] ?? '', 10);
  const unitKey = (match[2] ?? 's').toLowerCase();
  const multiplier = DURATION_UNITS[unitKey];
  if (!Number.isSafeInteger(amount) || multiplier === undefined) {
    throw new Error(`Invalid duration for "${fieldName}": "${raw}".`);
  }
  const seconds = amount * multiplier;
  if (!Number.isSafeInteger(seconds) || (!options.allowZero && seconds <= 0)) {
    throw new Error(
      `Invalid duration for "${fieldName}": "${raw}". Value must be greater than 0.`,
    );
  }
  return seconds;
}

export function parseNonNegativeInt(raw: string, fieldName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid integer for "${fieldName}": "${raw}". Expected a non-negative integer.`,
    );
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `Invalid integer for "${fieldName}": "${raw}". Expected a non-negative safe integer.`,
    );
  }
  return value;
}

export function parsePositiveInt(raw: string, fieldName: string): number {
  const value = parseNonNegativeInt(raw, fieldName);
  if (value <= 0) {
    throw new Error(
      `Invalid integer for "${fieldName}": "${raw}". Expected a positive integer.`,
    );
  }
  return value;
}

export function parseBoolean(raw: string, fieldName: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(
    `Invalid boolean for "${fieldName}": "${raw}". Expected "true" or "false".`,
  );
}

export function parseList(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[\r\n,]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function parseMixedFailureStrategy(raw: string): MixedFailureStrategy {
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === 'skip' ||
    normalized === 'single-job' ||
    normalized === 'rerun-all-failed'
  ) {
    return normalized;
  }
  throw new Error(
    `Invalid "mixed-failure-strategy": "${raw}". Expected one of: skip, single-job, rerun-all-failed.`,
  );
}

export function parseErrorPatterns(raw: string): RegExp[] {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const sourceLines = lines.length > 0 ? lines : [...DEFAULT_ERROR_PATTERNS];
  return sourceLines.map((pattern) => {
    try {
      return new RegExp(pattern, 'i');
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Invalid regex in "error-patterns": "${pattern}" (${detail}).`,
      );
    }
  });
}

export function parseConfig(inputs: RawInputs): ActionConfig {
  const token = inputs.token.trim();
  if (!token) {
    throw new Error('Input "token" must not be empty.');
  }

  const runIdRaw = inputs.runId.trim();
  const runId = runIdRaw ? parsePositiveInt(runIdRaw, 'run-id') : undefined;

  return {
    token,
    workflows: parseList(inputs.workflows),
    allWorkflows: parseBoolean(inputs.allWorkflows || 'false', 'all-workflows'),
    runId,
    immediateRetries: parseNonNegativeInt(
      inputs.immediateRetries || '3',
      'immediate-retries',
    ),
    delayedRetries: parseNonNegativeInt(
      inputs.delayedRetries || '5',
      'delayed-retries',
    ),
    retryIntervalSeconds: parseDurationSeconds(
      inputs.retryInterval || '15m',
      'retry-interval',
      { allowZero: true },
    ),
    mixedFailureStrategy: parseMixedFailureStrategy(
      inputs.mixedFailureStrategy || 'skip',
    ),
    errorPatterns: parseErrorPatterns(inputs.errorPatterns),
    includeStartupFailure: parseBoolean(
      inputs.includeStartupFailure || 'false',
      'include-startup-failure',
    ),
    lookbackWindowSeconds: parseDurationSeconds(
      inputs.lookbackWindow || '24h',
      'lookback-window',
      { allowZero: false },
    ),
    maxRunsPerScan: parsePositiveInt(
      inputs.maxRunsPerScan || '100',
      'max-runs-per-scan',
    ),
    dryRun: parseBoolean(inputs.dryRun || 'false', 'dry-run'),
  };
}

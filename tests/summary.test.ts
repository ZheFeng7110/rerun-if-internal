import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatStepSummary,
  SUMMARY_HEADING,
  writeStepSummary,
} from '../src/summary.js';

describe('summary', () => {
  it('returns an empty string when there are no status lines', () => {
    assert.equal(formatStepSummary([]), '');
  });

  it('formats single-run status lines inside a text code block', () => {
    const lines = [
      'Mode: single-run (run #51277167121)',
      'Run #51277167121 (Build and Tests, attempt 4): skipped (no-internal-error-jobs)',
    ];
    assert.equal(
      formatStepSummary(lines),
      `### ${SUMMARY_HEADING}\n\n\`\`\`text\n${lines[0]}\n${lines[1]}\n\`\`\`\n\n`,
    );
  });

  it('formats multi-line scan output and expands backtick fence safely', () => {
    const lines = [
      'Mode: scan (all workflows, excluding "Watcher", created >= 2026-12-21T12:30:00.000Z, limit=100)',
      'Found 2 candidate workflow run(s) to evaluate.',
      'Run #101 (Build ```main```, attempt 2): skipped (no-internal-error-jobs)',
      'Run #102 (CI\r\nPipeline, attempt 4): skipped (waiting-for-interval) nextEligibleAt=2026-12-22T12:40:00.000Z',
    ];
    assert.equal(
      formatStepSummary(lines),
      [
        `### ${SUMMARY_HEADING}`,
        '',
        '````text',
        'Mode: scan (all workflows, excluding "Watcher", created >= 2026-12-21T12:30:00.000Z, limit=100)',
        'Found 2 candidate workflow run(s) to evaluate.',
        'Run #101 (Build ```main```, attempt 2): skipped (no-internal-error-jobs)',
        'Run #102 (CI\nPipeline, attempt 4): skipped (waiting-for-interval) nextEligibleAt=2026-12-22T12:40:00.000Z',
        '````',
        '',
        '',
      ].join('\n'),
    );
  });

  it('skips writing when statusLines is empty or GITHUB_STEP_SUMMARY is unset/blank', async () => {
    let calls = 0;
    const write = async () => {
      calls += 1;
    };

    assert.equal(
      await writeStepSummary([], {
        env: { GITHUB_STEP_SUMMARY: '/tmp/summary.md' },
        write,
      }),
      false,
    );
    assert.equal(
      await writeStepSummary(['Mode: single-run (run #1)'], {
        env: {},
        write,
      }),
      false,
    );
    assert.equal(
      await writeStepSummary(['Mode: single-run (run #1)'], {
        env: { GITHUB_STEP_SUMMARY: '   ' },
        write,
      }),
      false,
    );
    assert.equal(calls, 0);
  });

  it('catches writer errors, logs a warning, and returns false', async () => {
    const warnings: string[] = [];
    const ok = await writeStepSummary(['Mode: single-run (run #1)'], {
      env: { GITHUB_STEP_SUMMARY: '/tmp/summary.md' },
      write: async () => {
        throw new Error('disk full');
      },
      warning: (msg) => warnings.push(msg),
    });

    assert.equal(ok, false);
    assert.deepEqual(warnings, ['Failed to write job summary: disk full']);
  });

  it('writes formatted markdown to GITHUB_STEP_SUMMARY using the default writer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'rerun-if-internal-summary-'));
    const summaryFile = join(dir, 'step-summary.md');
    await writeFile(summaryFile, '', 'utf8');

    const previous = process.env.GITHUB_STEP_SUMMARY;
    process.env.GITHUB_STEP_SUMMARY = summaryFile;

    const lines = [
      'Mode: single-run (run #51277167121)',
      'Run #51277167121 (Build and Tests, attempt 4): skipped (no-internal-error-jobs)',
    ];

    try {
      const ok = await writeStepSummary(lines);
      assert.equal(ok, true);
      const written = await readFile(summaryFile, 'utf8');
      assert.equal(written, formatStepSummary(lines));
    } finally {
      if (previous === undefined) {
        delete process.env.GITHUB_STEP_SUMMARY;
      } else {
        process.env.GITHUB_STEP_SUMMARY = previous;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});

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

const ONE_MIB = 1024 * 1024;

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

  it('keeps a summary that fits exactly, including a short final line', () => {
    const overhead = Buffer.byteLength(formatStepSummary(['', 'end']));
    const first = 'x'.repeat(ONE_MIB - overhead);
    const markdown = formatStepSummary([first, 'end']);
    assert.equal(Buffer.byteLength(markdown), ONE_MIB);
    assert.ok(markdown.endsWith('x\nend\n```\n\n'));

    // One extra byte forces both lines out to make room for the notice.
    const truncated = formatStepSummary([first, 'end!']);
    assert.ok(Buffer.byteLength(truncated) <= ONE_MIB);
    assert.ok(truncated.includes('```text\n```\n\n*Summary truncated'));
    assert.match(truncated, /2 status lines omitted/);
  });

  it('truncates a large scan at a complete UTF-8 status line and reports the omitted count', () => {
    const lines = Array.from({ length: 15_000 }, (_, i) =>
      `Run #${i} (构建和集成测试 \`\`\`main\`\`\`, attempt 1): skipped (expired)`,
    );
    const markdown = formatStepSummary(lines);
    assert.ok(Buffer.byteLength(markdown) <= ONE_MIB);
    const match = markdown.match(/(\d+) status lines omitted/);
    assert.ok(match);
    const kept = lines.length - Number(match[1]);
    assert.ok(kept > 0 && kept < lines.length);
    const body = lines.slice(0, kept).join('\n');
    assert.ok(markdown.includes('````text\n' + body + '\n````\n\n*Summary truncated'));
  });

  it('counts both fences and ignores backticks from an omitted line', () => {
    const markdown = formatStepSummary(['Mode: scan', '`'.repeat(ONE_MIB / 2)]);
    assert.ok(markdown.startsWith(formatStepSummary(['Mode: scan'])));
    assert.match(markdown, /1 status line omitted/);
    assert.ok(Buffer.byteLength(markdown) <= ONE_MIB);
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

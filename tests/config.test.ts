import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ERROR_PATTERNS,
  parseBoolean,
  parseConfig,
  parseDurationSeconds,
  parseErrorPatterns,
  parseList,
  parseMixedFailureStrategy,
  parseNonNegativeInt,
  parsePositiveInt,
} from '../src/config.js';

describe('config parsers', () => {
  it('parses durations in seconds, minutes, hours, and days', () => {
    assert.equal(parseDurationSeconds('900', 'retry-interval'), 900);
    assert.equal(parseDurationSeconds('15m', 'retry-interval'), 900);
    assert.equal(parseDurationSeconds('2H', 'lookback-window'), 7200);
    assert.equal(parseDurationSeconds('1d', 'lookback-window'), 86400);
    assert.equal(parseDurationSeconds('0', 'retry-interval', { allowZero: true }), 0);
    assert.equal(parseDurationSeconds('0s', 'retry-interval', { allowZero: true }), 0);
  });

  it('rejects invalid durations', () => {
    assert.throws(() => parseDurationSeconds('', 'retry-interval'));
    assert.throws(() => parseDurationSeconds('-5m', 'retry-interval'));
    assert.throws(() => parseDurationSeconds('1.5h', 'retry-interval'));
    assert.throws(() => parseDurationSeconds('10w', 'retry-interval'));
    assert.throws(() => parseDurationSeconds('0m', 'lookback-window', { allowZero: false }));
  });

  it('parses integers and booleans strictly', () => {
    assert.equal(parseNonNegativeInt('0', 'immediate-retries'), 0);
    assert.equal(parseNonNegativeInt('3', 'immediate-retries'), 3);
    assert.throws(() => parseNonNegativeInt('-1', 'immediate-retries'));
    assert.throws(() => parseNonNegativeInt('3.2', 'immediate-retries'));
    assert.equal(parsePositiveInt('42', 'max-runs-per-scan'), 42);
    assert.throws(() => parsePositiveInt('0', 'max-runs-per-scan'));

    assert.equal(parseBoolean('true', 'dry-run'), true);
    assert.equal(parseBoolean(' FALSE ', 'dry-run'), false);
    assert.throws(() => parseBoolean('yes', 'dry-run'));
  });

  it('parses comma- and newline-separated lists with deduplication', () => {
    assert.deepEqual(parseList('ci.yml, build.yml\nci.yml\n\n release.yml '), [
      'ci.yml',
      'build.yml',
      'release.yml',
    ]);
    assert.deepEqual(parseList('  , \n '), []);
  });

  it('parses mixed-failure-strategy and error-patterns', () => {
    assert.equal(parseMixedFailureStrategy('skip'), 'skip');
    assert.equal(parseMixedFailureStrategy('SINGLE-JOB'), 'single-job');
    assert.equal(parseMixedFailureStrategy('rerun-all-failed'), 'rerun-all-failed');
    assert.throws(() => parseMixedFailureStrategy('invalid'));

    const defaults = parseErrorPatterns('');
    assert.equal(defaults.length, DEFAULT_ERROR_PATTERNS.length);
    assert.equal(
      defaults[0]!.test('Internal server error. Correlation ID: 595cb466-5887-4c05-ab71-d8d81baf423d'),
      true,
    );
    assert.equal(
      defaults[1]!.test('The job was not acquired by Runner of type hosted even after multiple attempts'),
      true,
    );
    assert.throws(() => parseErrorPatterns('[unclosed'));
  });

  it('parses full default config', () => {
    const config = parseConfig({
      token: 'ghs_test',
      workflows: 'ci.yml',
      allWorkflows: '',
      runId: '',
      immediateRetries: '',
      delayedRetries: '',
      retryInterval: '',
      mixedFailureStrategy: '',
      errorPatterns: '',
      includeStartupFailure: '',
      lookbackWindow: '',
      maxRunsPerScan: '',
      dryRun: '',
    });
    assert.equal(config.allWorkflows, false);
    assert.deepEqual(config.workflows, ['ci.yml']);
    assert.equal(config.runId, undefined);
    assert.equal(config.immediateRetries, 3);
    assert.equal(config.delayedRetries, 5);
    assert.equal(config.retryIntervalSeconds, 900);
    assert.equal(config.mixedFailureStrategy, 'skip');
    assert.equal(config.includeStartupFailure, false);
    assert.equal(config.lookbackWindowSeconds, 86400);
    assert.equal(config.maxRunsPerScan, 100);
    assert.equal(config.dryRun, false);
  });

  it('requires non-empty token', () => {
    assert.throws(() =>
      parseConfig({
        token: '   ',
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
      }),
    );
  });
});

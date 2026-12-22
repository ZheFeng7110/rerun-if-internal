import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createOctokitClient } from '../src/github-client.js';

function mockApi(respond: (url: URL) => unknown) {
  return createOctokitClient('test', 'acme', 'repo', {
    baseUrl: 'https://api.example.test',
    request: {
      fetch: async (input: string) => {
        const response = Response.json(respond(new URL(input)));
        // Octokit's pagination plugin reads the resolved URL from the response.
        return Object.defineProperty(response, 'url', { value: input });
      },
    },
  });
}

const since = '2026-12-22T12:00:00Z';
const until = Date.parse(since) + 2000;

function run(id: number, second: number, conclusion: string) {
  return {
    id,
    status: 'completed',
    conclusion,
    created_at: new Date(Date.parse(since) + second * 1000).toISOString(),
  };
}

function mockSearch(runs: ReturnType<typeof run>[]) {
  const queries: URL[] = [];
  const client = mockApi((url) => {
    queries.push(url);
    const query = url.searchParams;
    const [from, through] = query.get('created')!.split('..').map(Date.parse);
    const matches = runs.filter((r) => {
      const time = Date.parse(r.created_at);
      return time >= from! && time <= through! &&
        (query.get('status') === 'completed' || query.get('status') === r.conclusion);
    }).slice(0, 1000);
    const size = Number(query.get('per_page'));
    const offset = (Number(query.get('page')) - 1) * size;
    assert.ok(offset < 1000);
    return { total_count: matches.length, workflow_runs: matches.slice(offset, offset + size) };
  });
  return { client, queries };
}

describe('GitHub REST client', () => {
  it('extracts the associated check-run ID from job responses and rejects invalid URLs', async () => {
    const root = 'https://example.test/api/v3/repos/acme/repo/check-runs';
    const client = mockApi((url) => {
      assert.equal(url.pathname, '/repos/acme/repo/actions/runs/10/attempts/2/jobs');
      const jobs = [
        { id: 21, check_run_url: `${root}/4` },
        { id: 22, check_run_url: `${root}/5/?q=6` },
        { id: 23, check_run_url: 'https://example.test/jobs/7' },
        { id: 24, check_run_url: `${root}/9007199254740993` },
        { id: 25, check_run_url: 'invalid' },
        { id: 26 },
      ];
      return { total_count: jobs.length, jobs };
    });
    const jobs = await client.listJobsForAttempt(10, 2);
    assert.deepEqual(jobs.map((j) => j.id), [21, 22, 23, 24, 25, 26]);
    assert.deepEqual(jobs.map((j) => j.check_run_id), [4, 5, null, null, null, null]);
  });

  for (const scope of ['repo', 'workflow']) {
    const path = scope === 'repo' ? '/actions/runs' : '/actions/workflows/42/runs';
    const successes = Array.from({ length: 1000 }, (_, i) => run(i + 10, i < 500 ? 2 : 1, 'success'));

    it(`filters failures on the server before the ${scope} search limit`, async () => {
      const { client, queries } = mockSearch([...successes, run(1, 0, 'failure')]);
      const allowed = new Set(['failure']);
      const runs = scope === 'repo'
        ? await client.listCompletedRunsForRepo(since, 1, allowed, () => false, until)
        : await client.listCompletedRunsForWorkflow(42, since, 1, allowed, until);
      assert.deepEqual(runs.map((r) => r.id), [1]);
      assert.equal(queries.length, 1);
      assert.equal(queries[0]?.pathname, '/repos/acme/repo' + path);
      assert.equal(queries[0]?.searchParams.get('status'), 'failure');
    });

    it(`splits capped ${scope} searches, deduplicates runs and respects the candidate limit`, async () => {
      const { client, queries } = mockSearch([
        run(3, 2, 'failure'),
        ...successes,
        run(2, 1, 'startup_failure'),
        run(1, 0, 'failure'),
      ]);
      const allowed = new Set(['failure', 'startup_failure']);
      const runs = scope === 'repo'
        ? await client.listCompletedRunsForRepo(since, 2, allowed, () => false, until)
        : await client.listCompletedRunsForWorkflow(42, since, 2, allowed, until);
      assert.deepEqual(runs.map((r) => r.id), [3, 2]);
      assert.ok(queries.every((url) => url.searchParams.get('status') === 'completed'));
      assert.deepEqual(
        queries.filter((url) => url.searchParams.get('page') === '1')
          .map((url) => url.searchParams.get('created')),
        [
          '2026-12-22T12:00:00Z..2026-12-22T12:00:02Z',
          '2026-12-22T12:00:02Z..2026-12-22T12:00:02Z',
          '2026-12-22T12:00:00Z..2026-12-22T12:00:01Z',
        ],
      );
    });
  }

  it('continues past excluded watcher failures without counting them toward the limit', async () => {
    const { client } = mockSearch([
      ...Array.from({ length: 1000 }, (_, i) => run(i + 10, i < 500 ? 2 : 1, 'failure')),
      run(1, 0, 'failure'),
    ]);
    const runs = await client.listCompletedRunsForRepo(
      since, 1, new Set(['failure']), (r) => r.id >= 10, until,
    );
    assert.deepEqual(runs.map((r) => r.id), [1]);
  });
});

import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { guardNetwork, startServer, useTempDb } from './helpers/server.js';

// useTempDb() must run before anything imports src/db/index.js, which opens
// DB_PATH at import time. The app (via its routes) imports the db; espn.js and
// the metrics registry deliberately do not, so the ESPN tests below never touch
// a database.
const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { createMetricsApp } = await import('../src/metricsApp.js');
const { initDb, query } = await import('../src/db/index.js');
const { recordJobSuccess, resetJobHealth } = await import('../src/services/healthState.js');
const { getCurrentWeekGames, getEventById } = await import('../src/services/espn.js');
const { httpRequests, httpDuration, espnRequests, espnDuration } = await import('../src/services/metricsRegistry.js');

let server;
let metricsServer;
let network;

before(async () => {
  await initDb();
  network = await guardNetwork();
  server = await startServer(app);
  metricsServer = await startServer(createMetricsApp());
});

after(async () => {
  await server.close();
  await metricsServer.close();
  network.restore();
  assert.deepEqual(network.blocked, [], 'metrics collection must not make outbound requests');
  cleanupDb();
});

beforeEach(() => {
  resetJobHealth();
  query('DELETE FROM odds_quota');
  delete process.env.ODDS_API_KEY;
  // Start each test from empty counters so the exact-value assertions hold.
  httpRequests.reset();
  httpDuration.reset();
  espnRequests.reset();
  espnDuration.reset();
});

afterEach(() => mock.restoreAll());

async function scrape() {
  const res = await fetch(`${metricsServer.baseUrl}/metrics`);
  return { status: res.status, text: await res.text() };
}

describe('Odds API credit gauges', () => {
  test('are absent in mock mode', async () => {
    delete process.env.ODDS_API_KEY;
    const { text } = await scrape();
    assert.doesNotMatch(text, /^psuparlay_odds_api_credits_remaining/m);
    assert.doesNotMatch(text, /^psuparlay_odds_api_credits_used/m);
  });

  test('report the remaining and used credits from odds_quota', async () => {
    process.env.ODDS_API_KEY = 'test-key';
    query(`INSERT INTO odds_quota (id, remaining, used, updated_at) VALUES (1, 400, 100, CURRENT_TIMESTAMP)`);
    const { text } = await scrape();
    assert.match(text, /^psuparlay_odds_api_credits_remaining 400$/m);
    assert.match(text, /^psuparlay_odds_api_credits_used 100$/m);
  });

  test('are absent until the first successful call', async () => {
    process.env.ODDS_API_KEY = 'test-key';
    const { text } = await scrape();
    assert.doesNotMatch(text, /^psuparlay_odds_api_credits_remaining/m);
    assert.doesNotMatch(text, /^psuparlay_odds_api_credits_used/m);
  });

  test('omit the used gauge when used is NULL', async () => {
    process.env.ODDS_API_KEY = 'test-key';
    query(`INSERT INTO odds_quota (id, remaining, used, updated_at) VALUES (1, 400, NULL, CURRENT_TIMESTAMP)`);
    const { text } = await scrape();
    assert.match(text, /^psuparlay_odds_api_credits_remaining 400$/m);
    assert.doesNotMatch(text, /^psuparlay_odds_api_credits_used/m);
  });
});

describe('database_up', () => {
  test('is 1 when SQLite answers', async () => {
    const { text } = await scrape();
    assert.match(text, /^psuparlay_database_up 1$/m);
  });
});

describe('job gauges use the task label', () => {
  test('a successful job exports a task-labeled series, not job', async () => {
    recordJobSuccess('scores');
    const { text } = await scrape();
    assert.match(text, /^psuparlay_job_last_success_timestamp_seconds\{task="scores"\} \d+/m);
    assert.doesNotMatch(text, /job_last_success_timestamp_seconds\{job=/);
  });
});

describe('HTTP metrics', () => {
  test('health probes are not counted', async () => {
    for (const path of ['/healthz', '/readyz', '/api/health']) {
      const res = await fetch(`${server.baseUrl}${path}`);
      assert.equal(res.status, 200);
    }
    const { text } = await scrape();
    assert.doesNotMatch(text, /route="\/healthz"/);
    assert.doesNotMatch(text, /route="\/readyz"/);
    assert.doesNotMatch(text, /route="\/api\/health"/);
  });

  test('a real route is labeled by its pattern, not the raw URL', async () => {
    const res = await fetch(`${server.baseUrl}/api/seasons/2026/status`);
    assert.equal(res.status, 401);
    const { text } = await scrape();
    assert.match(text, /^psuparlay_http_requests_total\{method="GET",route="\/api\/seasons\/:season\/status",status="401"\} 1$/m);
    assert.doesNotMatch(text, /route="\/api\/seasons\/2026\/status"/);
  });

  test('unmatched API paths fold into a single unmatched label', async () => {
    const res = await fetch(`${server.baseUrl}/api/does-not-exist`);
    assert.equal(res.status, 404);
    const { text } = await scrape();
    assert.match(text, /^psuparlay_http_requests_total\{method="GET",route="unmatched",status="404"\} 1$/m);
  });

  test('the latency histogram observes request duration', async () => {
    const res = await fetch(`${server.baseUrl}/api/status`);
    assert.equal(res.status, 200);
    const { text } = await scrape();
    assert.match(text, /^psuparlay_http_request_duration_seconds_count\{method="GET",route="\/api\/status"\} 1$/m);
  });
});

describe('ESPN metrics', () => {
  test('a successful call records an ok request and a duration observation', async () => {
    mock.method(axios, 'get', async () => ({ data: { season: { year: 2026 }, week: { number: 1 }, events: [] } }));
    await getCurrentWeekGames();
    const { text } = await scrape();
    assert.match(text, /^psuparlay_espn_requests_total\{endpoint="scoreboard",outcome="ok"\} 1$/m);
    assert.match(text, /^psuparlay_espn_request_duration_seconds_count\{endpoint="scoreboard"\} 1$/m);
  });

  test('a failed call records an error outcome', async () => {
    mock.method(axios, 'get', async () => { throw new Error('ESPN 500'); });
    await assert.rejects(() => getCurrentWeekGames());
    const { text } = await scrape();
    assert.match(text, /^psuparlay_espn_requests_total\{endpoint="scoreboard",outcome="error"\} 1$/m);
  });

  test('the summary endpoint is labeled separately from the scoreboard', async () => {
    mock.method(axios, 'get', async () => ({ data: { header: { id: '1', competitions: [] } } }));
    await getEventById('1');
    const { text } = await scrape();
    assert.match(text, /^psuparlay_espn_requests_total\{endpoint="summary",outcome="ok"\} 1$/m);
  });
});
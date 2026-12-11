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
  query('DELETE FROM picks');
  query('DELETE FROM games');
  query('DELETE FROM users');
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

describe('Odds API credit gauges after a failed call', () => {
  test('keep the last known credits while the error gauges report the failure', async () => {
    process.env.ODDS_API_KEY = 'test-key';
    // recordOddsError keeps the previous remaining/used and only stamps the error.
    query(`INSERT INTO odds_quota (id, remaining, used, last_error_code, last_error_at, updated_at)
           VALUES (1, 400, 100, 'OUT_OF_USAGE_CREDITS', CURRENT_TIMESTAMP, '2026-01-01 00:00:00')`);
    const { text } = await scrape();
    assert.match(text, /^psuparlay_odds_api_credits_remaining 400$/m);
    assert.match(text, /^psuparlay_odds_api_credits_used 100$/m);
    assert.match(text, /^psuparlay_odds_api_credits_exhausted 1$/m);
    // The credits are as old as the last success, which alerts can compare against.
    assert.match(text, /^psuparlay_odds_api_last_success_timestamp_seconds 1767225600$/m);
  });
});

describe('pool and season gauges', () => {
  // The nearest ET date, going `step` days at a time from now, that falls on `weekday`.
  const etWeekday = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' });
  const nearest = (weekday, step) => {
    for (let d = 1; d <= 7; d++) {
      const t = new Date(Date.now() + step * d * 86400e3);
      if (etWeekday.format(t) === weekday) return t.toISOString();
    }
  };

  // Picks only open on Saturday games, so the open and locked kickoffs are Saturdays.
  const FUTURE = nearest('Sat', 1);
  const PAST = nearest('Sat', -1);
  const game = (id, week, season, kickoff) => query(
    `INSERT INTO games (espn_id, home_team, away_team, home_spread, commence_time, week_number, season, status)
     VALUES ($1, 'Ohio State Buckeyes', 'Michigan Wolverines', -3, $2, $3, $4, 'scheduled')`,
    [`m${id}`, kickoff, week, season]
  );
  const users = (n) => { for (let i = 1; i <= n; i++) query(`INSERT INTO users (id, username, password_hash) VALUES ($1, $2, 'x')`, [i, `u${i}`]); };

  test('an empty database reports zero users and no season or week', async () => {
    const { text } = await scrape();
    assert.match(text, /^psuparlay_users_registered 0$/m);
    assert.doesNotMatch(text, /^psuparlay_current_season/m);
    assert.doesNotMatch(text, /^psuparlay_current_week/m);
    assert.doesNotMatch(text, /^psuparlay_picks_missing_before_lock/m);
  });

  test('report the newest season and week, and picks made for it', async () => {
    users(3);
    game(1, 4, 2026, FUTURE);
    game(2, 5, 2026, FUTURE);
    const g = query('SELECT id FROM games WHERE espn_id = $1', ['m2']).rows[0].id;
    const old = query('SELECT id FROM games WHERE espn_id = $1', ['m1']).rows[0].id;
    query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team) VALUES (1, $1, 5, 2026, 'Ohio State Buckeyes')`, [g]);
    query(`INSERT INTO picks (user_id, game_id, week_number, season, picked_team) VALUES (1, $1, 4, 2026, 'Ohio State Buckeyes')`, [old]);
    const { text } = await scrape();
    assert.match(text, /^psuparlay_users_registered 3$/m);
    assert.match(text, /^psuparlay_current_season 2026$/m);
    assert.match(text, /^psuparlay_current_week 5$/m);
    assert.match(text, /^psuparlay_picks_current_week 1$/m);
    assert.match(text, /^psuparlay_picks_missing_before_lock 2$/m);
  });

  test('a past Thursday game does not hide the gauge while a Saturday game is still open', async () => {
    users(2);
    game(1, 5, 2026, nearest('Thu', -1));
    game(2, 5, 2026, nearest('Sat', 1));
    const { text } = await scrape();
    assert.match(text, /^psuparlay_picks_missing_before_lock 2$/m);
  });

  test('missing picks are absent when the week has no Saturday games', async () => {
    users(2);
    game(1, 5, 2026, nearest('Thu', 1));
    const { text } = await scrape();
    assert.doesNotMatch(text, /^psuparlay_picks_missing_before_lock/m);
  });

  test('missing picks are absent once the first deadline has passed', async () => {
    users(2);
    game(1, 5, 2026, PAST);
    const { text } = await scrape();
    assert.match(text, /^psuparlay_picks_current_week 0$/m);
    assert.doesNotMatch(text, /^psuparlay_picks_missing_before_lock/m);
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

  test('the SPA fallback is labeled spa, apart from unmatched', async () => {
    await fetch(`${server.baseUrl}/some/spa/route`);
    const { text } = await scrape();
    assert.match(text, /^psuparlay_http_requests_total\{method="GET",route="spa",status="\d+"\} 1$/m);
    assert.doesNotMatch(text, /route="unmatched"/);
  });

  test('a body the parser rejects is a 400 on unmatched, not on its route', async () => {
    const res = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad json',
    });
    assert.equal(res.status, 400);
    const { text } = await scrape();
    assert.match(text, /^psuparlay_http_requests_total\{method="POST",route="unmatched",status="400"\} 1$/m);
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

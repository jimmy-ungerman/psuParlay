import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { guardNetwork, startServer, useTempDb } from './helpers/server.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const cleanupDb = useTempDb();

const { default: app } = await import('../src/app.js');
const { createMetricsApp } = await import('../src/metricsApp.js');
const { initDb, query } = await import('../src/db/index.js');
const { recordJobFailure, resetJobHealth } = await import('../src/services/healthState.js');

let server;
let metricsServer;
let network;

async function get(path) {
  const res = await fetch(`${server.baseUrl}${path}`);
  return { status: res.status, body: await res.json() };
}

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
  assert.deepEqual(network.blocked, [], 'health endpoints must not make outbound requests');
  cleanupDb();
});

beforeEach(() => {
  resetJobHealth();
  query('DELETE FROM odds_quota');
  delete process.env.ODDS_API_KEY;
});

describe('liveness', () => {
  for (const path of ['/healthz', '/api/health']) {
    test(`GET ${path} returns 200 ok`, async () => {
      assert.deepEqual(await get(path), { status: 200, body: { status: 'ok' } });
    });
  }
});

describe('readiness', () => {
  test('GET /readyz returns 200 ok when the database answers', async () => {
    assert.deepEqual(await get('/readyz'), { status: 200, body: { status: 'ok' } });
  });
});

describe('GET /api/status', () => {
  afterEach(() => {
    delete process.env.ODDS_API_KEY;
  });

  test('reports a healthy pod', async () => {
    const { status, body } = await get('/api/status');
    assert.equal(status, 200);
    assert.equal(body.status, 'ok');
    assert.equal(body.version, pkg.version);
    assert.ok(Number.isInteger(body.uptimeSeconds) && body.uptimeSeconds >= 0);
    assert.deepEqual(body.checks.database, { ok: true });
    assert.deepEqual(Object.keys(body.checks.jobs).sort(), ['scores', 'seeding', 'spreads']);
  });

  test('does not expose odds mode, quota, or vendor errors', async () => {
    process.env.ODDS_API_KEY = 'test-key';
    query(
      `INSERT INTO odds_quota (id, remaining, used, last_cost, last_error_code, last_error_message, last_error_at)
       VALUES (1, 42, 458, 2, $1, $2, $3)`,
      ['OUT_OF_USAGE_CREDITS', 'Usage quota has been reached', '2026-10-17 15:00:00'],
    );
    const { status, body } = await get('/api/status');
    assert.equal(status, 200);
    assert.equal(body.checks.odds, undefined);
    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes('test-key'), false);
    assert.equal(serialized.includes('OUT_OF_USAGE_CREDITS'), false);
    assert.equal(serialized.includes('Usage quota has been reached'), false);
    assert.equal(serialized.includes('live'), false);
    assert.equal(serialized.includes('mock'), false);
  });

  test('stays 200 but reports degraded without the job exception text', async () => {
    recordJobFailure('spreads', new Error('quota exhausted'));
    const { status, body } = await get('/api/status');
    assert.equal(status, 200);
    assert.equal(body.status, 'degraded');
    assert.equal(body.checks.jobs.spreads.lastSuccessAt, null);
    assert.equal(typeof body.checks.jobs.spreads.lastErrorAt, 'string');
    assert.equal('lastError' in body.checks.jobs.spreads, false);
    assert.equal(JSON.stringify(body).includes('quota exhausted'), false);
  });
});

describe('GET /metrics', () => {
  async function metrics() {
    const res = await fetch(`${metricsServer.baseUrl}/metrics`);
    return { status: res.status, text: await res.text() };
  }

  test('is served on the metrics port only, not on the public app', async () => {
    const res = await fetch(`${server.baseUrl}/metrics`);
    assert.doesNotMatch(await res.text(), /^# TYPE /m);
    const { status, text } = await metrics();
    assert.equal(status, 200);
    assert.match(text, /^# TYPE /m);
  });

  afterEach(() => {
    delete process.env.ODDS_API_KEY;
  });

  test('reports mock mode without an Odds API key', async () => {
    const { status, text } = await metrics();
    assert.equal(status, 200);
    assert.match(text, /^psuparlay_odds_api_mock_mode 1$/m);
    assert.doesNotMatch(text, /^psuparlay_odds_api_last_call_ok\s/m);
  });

  test('reports a failing Odds API call with its error code', async () => {
    process.env.ODDS_API_KEY = 'bad';
    query(`INSERT INTO odds_quota (id, remaining, last_error_code, last_error_message, last_error_at)
           VALUES (1, 0, 'INVALID_KEY', 'secret detail', CURRENT_TIMESTAMP)`);
    const { text } = await metrics();
    assert.match(text, /^psuparlay_odds_api_last_call_ok 0$/m);
    assert.match(text, /^psuparlay_odds_api_credits_exhausted 0$/m);
    assert.match(text, /^psuparlay_odds_api_last_error_info\{error_code="INVALID_KEY"\} 1$/m);
    assert.doesNotMatch(text, /secret detail/);
  });

  test('reports exhausted credits separately from a failing call', async () => {
    process.env.ODDS_API_KEY = 'spent';
    query(`INSERT INTO odds_quota (id, remaining, last_error_code, last_error_message, last_error_at)
           VALUES (1, 12, 'OUT_OF_USAGE_CREDITS', 'Usage quota has been reached', CURRENT_TIMESTAMP)`);
    const { text } = await metrics();
    assert.match(text, /^psuparlay_odds_api_credits_exhausted 1$/m);
    assert.match(text, /^psuparlay_odds_api_last_call_ok 1$/m);
    assert.match(text, /^psuparlay_odds_api_last_error_info\{error_code="OUT_OF_USAGE_CREDITS"\} 1$/m);
  });

  test('reports ok after a successful call', async () => {
    process.env.ODDS_API_KEY = 'good';
    query(`INSERT INTO odds_quota (id, remaining, used, updated_at) VALUES (1, 400, 100, CURRENT_TIMESTAMP)`);
    const { text } = await metrics();
    assert.match(text, /^psuparlay_odds_api_last_call_ok 1$/m);
    assert.match(text, /^psuparlay_odds_api_last_success_timestamp_seconds \d/m);
    assert.doesNotMatch(text, /last_error_info\{/);
  });
});

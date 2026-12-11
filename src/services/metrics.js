import client from '@prometheus-io/client';
import { registry } from './metricsRegistry.js';
import pool from '../db/index.js';
import { getJobHealth } from './healthState.js';
import { isMockMode } from './odds.js';

export { registry };

// Scraped from /metrics. The registry and the app-incremented HTTP/ESPN metrics
// live in metricsRegistry.js (db-free); this module adds the gauges read from
// app state at scrape time. Odds API state comes from the odds_quota table, so
// it matches what the admin panel shows and survives restarts. Exception text
// stays off this unauthenticated endpoint; the error code (INVALID_KEY,
// OUT_OF_USAGE_CREDITS, ...) is enough to alert on. The credit counts
// (remaining/used) are not sensitive — they are the same numbers the admin
// panel shows — so they are exported to watch the burn rate.
//
// None of the collectors here may call ESPN or The Odds API — a scrape must
// never spend credits or hit an external feed.

// SQLite CURRENT_TIMESTAMP is UTC without a zone suffix.
function toSeconds(ts) {
  if (!ts) return null;
  const ms = new Date(`${String(ts).replace(' ', 'T')}Z`).getTime();
  return Number.isNaN(ms) ? null : ms / 1000;
}

async function readOddsRow() {
  try {
    const { rows } = await pool.query(`SELECT updated_at, last_error_code, last_error_at, remaining, used FROM odds_quota WHERE id = 1`);
    return rows[0] ?? null;
  } catch (err) {
    console.error('Metrics: odds_quota read failed:', err.message);
    return null;
  }
}

new client.Gauge({
  name: 'psuparlay_odds_api_mock_mode',
  help: '1 when ODDS_API_KEY is unset and spreads are simulated',
  registers: [registry],
  collect() { this.set(isMockMode() ? 1 : 0); },
});

// Exhausted credits get their own gauge below so the two alerts don't page
// for the same failure; last_call_ok covers everything else (bad key, outage).
const CREDITS_EXHAUSTED_CODE = 'OUT_OF_USAGE_CREDITS';

new client.Gauge({
  name: 'psuparlay_odds_api_last_call_ok',
  help: '0 when the most recent The Odds API call failed for a reason other than exhausted credits (bad key, outage, rate limit); 1 otherwise',
  registers: [registry],
  async collect() {
    this.remove();
    if (isMockMode()) return;
    const row = await readOddsRow();
    const failing = row?.last_error_at && row.last_error_code !== CREDITS_EXHAUSTED_CODE;
    this.set(failing ? 0 : 1);
  },
});

new client.Gauge({
  name: 'psuparlay_odds_api_credits_exhausted',
  help: `1 when the most recent The Odds API call was rejected with ${CREDITS_EXHAUSTED_CODE}; 0 otherwise`,
  registers: [registry],
  async collect() {
    this.remove();
    if (isMockMode()) return;
    const row = await readOddsRow();
    this.set(row?.last_error_at && row.last_error_code === CREDITS_EXHAUSTED_CODE ? 1 : 0);
  },
});

new client.Gauge({
  name: 'psuparlay_odds_api_last_error_info',
  help: 'Set to 1 with the Odds API error_code label while the last call is failing',
  labelNames: ['error_code'],
  registers: [registry],
  async collect() {
    this.reset();
    if (isMockMode()) return;
    const row = await readOddsRow();
    if (row?.last_error_at) this.set({ error_code: row.last_error_code ?? 'UNKNOWN' }, 1);
  },
});

new client.Gauge({
  name: 'psuparlay_odds_api_last_success_timestamp_seconds',
  help: 'Unix time of the last successful The Odds API call',
  registers: [registry],
  async collect() {
    this.remove();
    const seconds = toSeconds((await readOddsRow())?.updated_at);
    if (seconds != null) this.set(seconds);
  },
});

// Burn-rate visibility: the failure gauges above only say a call failed, not
// how much budget is left. These read the same odds_quota row the admin panel
// shows (the last successful call's x-requests-* headers), so we can graph the
// burn and warn before the monthly credits run out. Absent in mock mode and
// until the first successful call, like the other odds gauges.
new client.Gauge({
  name: 'psuparlay_odds_api_credits_remaining',
  help: 'The Odds API credits remaining in the current billing period, from the last successful call',
  registers: [registry],
  async collect() {
    this.remove();
    if (isMockMode()) return;
    const remaining = (await readOddsRow())?.remaining;
    if (remaining != null) this.set(remaining);
  },
});

new client.Gauge({
  name: 'psuparlay_odds_api_credits_used',
  help: 'The Odds API credits used in the current billing period, from the last successful call',
  registers: [registry],
  async collect() {
    this.remove();
    if (isMockMode()) return;
    // `used` is nullable: a call that predates the column, or a failure that
    // kept the previous value, can leave it unset.
    const used = (await readOddsRow())?.used;
    if (used != null) this.set(used);
  },
});

new client.Gauge({
  name: 'psuparlay_database_up',
  help: '1 when SQLite answers a SELECT 1, 0 when it does not',
  registers: [registry],
  collect() {
    try {
      pool.query('SELECT 1');
      this.set(1);
    } catch {
      this.set(0);
    }
  },
});

// The label is `task`, not `job`: Prometheus stamps the scrape target's own
// `job` label on everything it scrapes, so an app-emitted `job` label would
// arrive renamed to `exported_job`. `task` keeps the app's label intact.
const jobTimestamp = (name, help, field) => new client.Gauge({
  name,
  help,
  labelNames: ['task'],
  registers: [registry],
  collect() {
    this.reset();
    for (const [task, state] of Object.entries(getJobHealth())) {
      if (state[field]) this.set({ task }, new Date(state[field]).getTime() / 1000);
    }
  },
});

jobTimestamp('psuparlay_job_last_success_timestamp_seconds', 'Unix time of the last successful run of a background job (per pod)', 'lastSuccessAt');
jobTimestamp('psuparlay_job_last_error_timestamp_seconds', 'Unix time of the last failed run of a background job (per pod)', 'lastErrorAt');

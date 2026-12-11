import 'dotenv/config';
import app from './app.js';
import { createMetricsApp } from './metricsApp.js';
import { initDb } from './db/index.js';
import { startScoreUpdater } from './jobs/scoreUpdater.js';
import { ensureGamesSeeded } from './services/schedule.js';
import { recordJobFailure, recordJobSuccess } from './services/healthState.js';
import { backfillClosedChampions } from './services/seasonRecap.js';

const PORT = process.env.PORT || 3001;
// Prometheus scrapes this port; it is not exposed through the public route.
const METRICS_PORT = process.env.METRICS_PORT || 9090;

async function start() {
  try {
    await initDb();
    await backfillClosedChampions();
    startScoreUpdater();
    app.listen(PORT, () => console.log(`App running on port ${PORT}`));
    createMetricsApp().listen(METRICS_PORT, () => console.log(`Metrics on port ${METRICS_PORT}`));
    // Seed the active week on boot so a fresh deploy is immediately current.
    ensureGamesSeeded()
      .then(() => recordJobSuccess('seeding'))
      .catch(err => {
        recordJobFailure('seeding', err);
        console.error('Startup week-seed error:', err.message);
      });
  } catch (err) {
    console.error('Failed to start:', err);
    process.exit(1);
  }
}

start();

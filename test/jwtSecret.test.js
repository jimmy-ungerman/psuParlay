import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolveJwtSecret } from '../src/middleware/auth.js';

describe('JWT secret resolution', () => {
  test('production uses the configured secret', () => {
    assert.equal(resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET: 'a-real-long-random-secret' }), 'a-real-long-random-secret');
  });

  test('production refuses to start without one', () => {
    assert.throws(() => resolveJwtSecret({ NODE_ENV: 'production' }), /JWT_SECRET is not set/);
    assert.throws(() => resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET: '' }), /JWT_SECRET is not set/);
    assert.throws(() => resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET: '  \t\n' }), /JWT_SECRET is not set/);
  });

  test('production refuses the placeholder values shipped in the repo', () => {
    for (const JWT_SECRET of ['dev-secret-change-in-prod', 'dev-secret-change']) {
      assert.throws(() => resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET }), /placeholder dev value/);
      assert.throws(() => resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET: ` ${JWT_SECRET}\n` }), /placeholder dev value/);
    }
  });

  test('outside production the dev fallback still works', () => {
    assert.equal(resolveJwtSecret({}), 'dev-secret-change-in-prod');
    assert.equal(resolveJwtSecret({ NODE_ENV: 'test' }), 'dev-secret-change-in-prod');
    assert.equal(resolveJwtSecret({ NODE_ENV: 'development', JWT_SECRET: 'mine' }), 'mine');
  });

  test('loading the module under NODE_ENV=production without a secret exits with a clear error', () => {
    const run = (env) => spawnSync(process.execPath, ['-e', "import('./src/middleware/auth.js')"], {
      cwd: new URL('../', import.meta.url), // resolve the relative import from the repo root, wherever the test runs
      env: { PATH: process.env.PATH, ...env }, encoding: 'utf8',
    });
    const bad = run({ NODE_ENV: 'production' });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /JWT_SECRET is not set but NODE_ENV=production/);
    assert.equal(run({ NODE_ENV: 'production', JWT_SECRET: 'a-real-long-random-secret' }).status, 0);
  });
});

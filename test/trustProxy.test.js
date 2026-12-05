import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { parseTrustProxy } from '../src/middleware/trustProxy.js';

test('unset or blank falls back to the private ranges', () => {
  for (const raw of [undefined, '', '   ']) assert.equal(parseTrustProxy(raw), 'loopback, linklocal, uniquelocal');
});

test('a hop count becomes a number and true/false become booleans', () => {
  assert.equal(parseTrustProxy('1'), 1);
  assert.equal(parseTrustProxy(' 2 '), 2);
  assert.equal(parseTrustProxy('true'), true);
  assert.equal(parseTrustProxy('false'), false);
});

test('address lists pass through unchanged', () => {
  assert.equal(parseTrustProxy('loopback, 10.42.0.0/16'), 'loopback, 10.42.0.0/16');
});

test('every accepted form is something Express can compile (no crash at startup)', () => {
  for (const raw of [undefined, '1', '2', 'true', 'false', 'loopback', '10.42.0.0/16, loopback']) {
    assert.doesNotThrow(() => express().set('trust proxy', parseTrustProxy(raw)), String(raw));
  }
});

test('the raw env strings are what the parser protects against', () => {
  // "true"/"false" crash Express's address parser at startup...
  assert.throws(() => express().set('trust proxy', 'true'), /invalid IP address/);
  // ...and "1" is read as an address, not a hop count, so it quietly trusts no proxy at all.
  const trusts = (v, hop) => { const a = express(); a.set('trust proxy', v); return a.get('trust proxy fn')('10.42.1.7', hop); };
  assert.equal(trusts('1', 0), false);
  assert.equal(trusts(parseTrustProxy('1'), 0), true);
});

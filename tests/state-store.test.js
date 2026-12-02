'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { StateStore } = require('../src/state-store');

test('deduplicates active and recently completed fingerprints across store instances', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'triage-state-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json');
  const first = new StateStore(file, 1);
  const second = new StateStore(file, 1);
  const fingerprint = 'a'.repeat(40);

  assert.equal(await first.claim(fingerprint, { now: 1_000 }), true);
  assert.equal(await second.claim(fingerprint, { now: 1_001 }), false);
  await first.finish(fingerprint, { success: true, now: 1_002 });
  assert.equal(await second.claim(fingerprint, { now: 2_000 }), false);
});

test('reserves and settles a durable daily budget, failing closed at the cap', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'triage-budget-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json');
  const store = new StateStore(file, 0.1);
  const reservation = await store.reserveCost(0.08);

  await assert.rejects(() => store.reserveCost(0.03), /limit reached/);
  await store.settleCost(reservation, 0.07);
  await assert.rejects(() => new StateStore(file, 0.1).reserveCost(0.04), /limit reached/);
});

test('refuses corrupt budget state instead of resetting the daily cap', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'triage-corrupt-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json');
  await fs.writeFile(file, 'not json');
  await assert.rejects(() => new StateStore(file, 1).reserveCost(0.01), /refusing investigation/);
});

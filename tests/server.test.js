'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('../src/server');

async function startServer(options) {
  const server = createServer({ port: 0, audit: () => {}, ...options });
  await once(server, 'listening');
  return {
    server,
    url: `http://127.0.0.1:${server.address().port}`,
  };
}

test('requires bearer authentication before processing Alertmanager payloads', async (t) => {
  let processed = 0;
  const { server, url } = await startServer({
    enabled: true,
    webhookToken: 'test-secret',
    processor: async () => { processed += 1; },
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const response = await fetch(`${url}/alerts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ alerts: [] }),
  });
  assert.equal(response.status, 401);
  assert.equal(processed, 0);
});

test('accepts validated firing alerts and rejects unknown namespaces', async (t) => {
  const accepted = [];
  const { server, url } = await startServer({
    enabled: true,
    webhookToken: 'test-secret',
    processor: async (alert) => { accepted.push(alert); },
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const headers = {
    authorization: 'Bearer test-secret',
    'content-type': 'application/json',
  };
  const payload = (namespace) => ({
    alerts: [{
      status: 'firing',
      fingerprint: 'b'.repeat(40),
      labels: { alertname: 'GadaTargetDown', namespace, severity: 'critical' },
      annotations: { summary: 'target down' },
    }],
  });

  const good = await fetch(`${url}/alerts`, { method: 'POST', headers, body: JSON.stringify(payload('gada-stage')) });
  assert.equal(good.status, 202);
  assert.equal(accepted.length, 1);

  const bad = await fetch(`${url}/alerts`, { method: 'POST', headers, body: JSON.stringify(payload('default')) });
  assert.equal(bad.status, 202);
  assert.equal(accepted.length, 1);
});

test('keeps the readiness endpoint unavailable while disabled', async (t) => {
  const { server, url } = await startServer({
    enabled: false,
    processor: async () => {},
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  assert.equal((await fetch(`${url}/healthz`)).status, 200);
  assert.equal((await fetch(`${url}/readyz`)).status, 503);
  const response = await fetch(`${url}/alerts`, { method: 'POST' });
  assert.equal(response.status, 503);
});

test('limits concurrent investigations to one', async (t) => {
  let release;
  const blocker = new Promise((resolve) => { release = resolve; });
  const { server, url } = await startServer({
    enabled: true,
    webhookToken: 'test-secret',
    processor: async () => blocker,
  });
  t.after(() => new Promise((resolve) => {
    release();
    server.close(resolve);
  }));
  const payload = JSON.stringify({
    alerts: [{
      status: 'firing',
      fingerprint: 'd'.repeat(40),
      labels: { alertname: 'GadaTargetDown', namespace: 'gada-stage', severity: 'critical' },
      annotations: {},
    }],
  });
  const options = {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-secret',
      'content-type': 'application/json',
    },
    body: payload,
  };
  const first = fetch(`${url}/alerts`, options);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = await fetch(`${url}/alerts`, options);
  assert.equal(second.status, 429);
  release();
  assert.equal((await first).status, 202);
});

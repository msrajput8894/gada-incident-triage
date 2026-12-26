'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSlackClient, SLACK_POST_URL } = require('../src/slack');

test('posts the diagnosis as a plain-text Slack thread reply', async () => {
  const calls = [];
  const audits = [];
  const slack = createSlackClient({
    token: 'xoxb-secret-token-value',
    channel: 'C12345678',
    audit: (event, fields) => audits.push({ event, ...fields }),
    fetchImpl: async (url, options) => {
      calls.push({ url, options, body: JSON.parse(options.body) });
      return Response.json({ ok: true, ts: calls.length === 1 ? '123.456' : '123.789' });
    },
  });
  await slack.postTriage({
    fingerprint: 'f'.repeat(40),
    name: 'GadaTargetDown',
    namespace: 'gada-stage',
    severity: 'critical',
    summary: '<@U123> alert',
  }, {
    likelyCause: 'No app pods are ready.',
    evidence: 'Prometheus has no targets.',
    uncertainty: 'The exact cause is unknown.',
    nextCommand: 'kubectl -n gada-stage get pods',
  });

  assert.equal(calls.length, 2);
  assert.equal(calls.every((call) => call.url === SLACK_POST_URL), true);
  assert.equal(calls[0].body.mrkdwn, false);
  assert.equal(calls[0].body.text.includes('<@U123>'), false);
  assert.equal(calls[1].body.thread_ts, '123.456');
  assert.equal(calls[1].body.mrkdwn, false);
  assert.equal(audits.length, 2);
  assert.equal(JSON.stringify(audits).includes('xoxb-secret'), false);
});

test('preserves the suggested command in a long diagnosis reply', async () => {
  const calls = [];
  const slack = createSlackClient({
    token: 'token',
    channel: 'C12345678',
    audit: () => {},
    fetchImpl: async (url, options) => {
      calls.push(JSON.parse(options.body));
      return Response.json({ ok: true, ts: `123.${calls.length}` });
    },
  });
  await slack.postTriage({
    fingerprint: 'f'.repeat(40),
    name: 'GadaTargetDown',
    namespace: 'gada-stage',
    severity: 'critical',
    summary: '',
  }, {
    likelyCause: 'a'.repeat(1_000),
    evidence: 'b'.repeat(1_000),
    uncertainty: 'c'.repeat(1_000),
    nextCommand: 'kubectl -n gada-stage get pods',
  });

  assert.ok(calls[1].text.length > 1_000);
  assert.match(calls[1].text, /Suggested read-only command: kubectl -n gada-stage get pods/);
});

test('audits Slack failures without logging the response body', async () => {
  const audits = [];
  const slack = createSlackClient({
    token: 'token',
    channel: 'C12345678',
    audit: (event, fields) => audits.push({ event, ...fields }),
    fetchImpl: async () => Response.json({ ok: false, error: 'invalid_auth' }),
  });
  await assert.rejects(() => slack.postTriage({
    fingerprint: 'f'.repeat(40),
    name: 'GadaTargetDown',
    namespace: 'gada-stage',
    severity: 'critical',
    summary: '',
  }, {
    likelyCause: '',
    evidence: '',
    uncertainty: '',
    nextCommand: 'kubectl -n gada-stage get pods',
  }), /rejected/);
  assert.equal(audits[0].status, 'error');
  assert.equal(JSON.stringify(audits).includes('invalid_auth'), false);
});

test('routes Slack API requests through the configured egress proxy', async (t) => {
  let dispatcher;
  const slack = createSlackClient({
    token: 'token',
    channel: 'C12345678',
    egressProxyUrl: 'http://triage-egress-proxy.egress-system.svc.cluster.local:3128',
    audit: () => {},
    fetchImpl: async (_url, options) => {
      dispatcher = options.dispatcher;
      return Response.json({ ok: true, ts: '123.456' });
    },
  });
  t.after(() => slack.close());

  await slack.postTriage({
    fingerprint: 'f'.repeat(40),
    name: 'GadaTargetDown',
    namespace: 'gada-stage',
    severity: 'critical',
    summary: '',
  }, {
    likelyCause: '',
    evidence: '',
    uncertainty: '',
    nextCommand: 'kubectl -n gada-stage get pods',
  });

  assert.equal(dispatcher.constructor.name, 'ProxyAgent');
});

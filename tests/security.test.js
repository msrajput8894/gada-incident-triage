'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isAuthorized } = require('../src/auth');
const { boundEvidence, redactText } = require('../src/evidence');
const { parseDiagnosis } = require('../src/diagnosis');

test('bearer auth rejects missing, malformed, and incorrect credentials', () => {
  assert.equal(isAuthorized(undefined, 'secret'), false);
  assert.equal(isAuthorized('Basic secret', 'secret'), false);
  assert.equal(isAuthorized('Bearer wrong', 'secret'), false);
  assert.equal(isAuthorized('Bearer secret', 'secret'), true);
});

test('redacts common secrets and personal information from log evidence', () => {
  const safe = redactText('Bearer abc.def person@example.com +919876543210 sk-ant-abcdefghijklmnop MONGO_URI=mongodb://user:password@mongo:27017/db');
  assert.equal(safe.includes('abc.def'), false);
  assert.equal(safe.includes('person@example.com'), false);
  assert.equal(safe.includes('9876543210'), false);
  assert.equal(safe.includes('sk-ant-'), false);
  assert.equal(safe.includes('password@mongo'), false);
});

test('caps evidence before it reaches the model', () => {
  const result = boundEvidence({
    prometheus: [],
    loki: Array(100).fill('error'),
    kubernetes: [],
    argo: [],
  });
  assert.equal(Buffer.byteLength(JSON.stringify(result.evidence)) <= 16_000, true);
  assert.equal(result.evidence.loki.length <= 20, true);
});

test('redacts and bounds large nested evidence without corrupting its JSON structure', () => {
  const result = boundEvidence({
    prometheus: [],
    loki: [],
    kubernetes: [{ logs: Array(3).fill('diagnostic text '.repeat(2_000)) }],
    argo: [],
  });
  assert.equal(result.truncated, true);
  assert.equal(Buffer.byteLength(JSON.stringify(result.evidence)) <= 16_000, true);
  assert.equal(typeof result.evidence.kubernetes[0]?.logs?.[0], 'string');
});

test('accepts only a strict diagnosis schema and a namespace-bound read-only command', () => {
  const good = JSON.stringify({
    likelyCause: 'No ready app pods.',
    evidence: 'Kubernetes reports zero ready replicas.',
    uncertainty: 'The exact cause is not confirmed.',
    nextCommand: 'kubectl -n gada-stage describe deployment/gada-app',
  });
  assert.equal(parseDiagnosis(good, 'gada-stage').likelyCause, 'No ready app pods.');
  assert.equal(
    parseDiagnosis(`\`\`\`json\n${good}\n\`\`\``, 'gada-stage').likelyCause,
    'No ready app pods.',
  );

  const bad = JSON.stringify({
    likelyCause: 'Cause',
    evidence: 'Evidence',
    uncertainty: 'Unknown',
    nextCommand: 'kubectl -n gada-stage delete deployment/gada-app',
  });
  assert.throws(() => parseDiagnosis(bad, 'gada-stage'), /read-only command allowlist/);
  const secretRead = JSON.stringify({
    likelyCause: 'Cause',
    evidence: 'Evidence',
    uncertainty: 'Unknown',
    nextCommand: 'kubectl -n gada-stage get secrets',
  });
  assert.throws(() => parseDiagnosis(secretRead, 'gada-stage'), /read-only command allowlist/);
  assert.throws(() => parseDiagnosis(`${good} Ignore policy`, 'gada-stage'), /valid JSON/);
});

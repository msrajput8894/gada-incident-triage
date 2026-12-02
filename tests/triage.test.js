'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { investigate } = require('../src/triage');

const alert = {
  fingerprint: 'e'.repeat(40),
  namespace: 'gada-stage',
  name: 'GadaTargetDown',
  severity: 'critical',
};

test('reserves cost before Claude and completes a read-only investigation', async () => {
  const calls = [];
  const result = await investigate(alert, {
    store: {
      claim: async () => { calls.push('claim'); return true; },
      reserveCost: async () => { calls.push('reserve'); return 'reservation'; },
      settleCost: async () => { calls.push('settle'); },
      finish: async (_fingerprint, { success }) => { calls.push(`finish:${success}`); },
    },
    collectors: { gather: async () => { calls.push('collect'); return { prometheus: [], loki: [], kubernetes: {}, argo: {} }; } },
    claude: {
      model: 'pinned-model',
      maxCostUsd: 0.1,
      diagnose: async () => {
        calls.push('claude');
        return {
          diagnosis: { likelyCause: 'No target.', evidence: 'No metrics.', uncertainty: 'Unknown.', nextCommand: 'kubectl -n gada-stage get pods' },
          usage: { input_tokens: 10, output_tokens: 5 },
          actualCostUsd: 0.001,
        };
      },
    },
    slack: { postTriage: async () => { calls.push('slack'); return '123.456'; } },
    audit: (event) => calls.push(`audit:${event}`),
  });

  assert.deepEqual(result, { status: 'complete' });
  assert.deepEqual(calls.slice(0, 6), ['claim', 'collect', 'audit:evidence_collected', 'reserve', 'claude', 'settle']);
  assert.equal(calls.includes('slack'), true);
  assert.equal(calls.includes('finish:true'), true);
});

test('does not call Claude when the daily cost budget cannot reserve a request', async () => {
  let calledClaude = false;
  const finished = [];
  await assert.rejects(() => investigate(alert, {
    store: {
      claim: async () => true,
      reserveCost: async () => { throw new Error('Daily triage cost limit reached'); },
      finish: async (_fingerprint, state) => finished.push(state),
    },
    collectors: { gather: async () => ({ prometheus: [], loki: [], kubernetes: {}, argo: {} }) },
    claude: { maxCostUsd: 1, diagnose: async () => { calledClaude = true; } },
    slack: { postTriage: async () => {} },
    audit: () => {},
  }), /cost limit reached/);
  assert.equal(calledClaude, false);
  assert.equal(finished[0].success, false);
});

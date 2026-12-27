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

test('reserves a Copilot request before inference and completes a read-only investigation', async () => {
  const calls = [];
  const result = await investigate(alert, {
    store: {
      claim: async () => { calls.push('claim'); return true; },
      reserveModelRequest: async () => { calls.push('reserve'); return 1; },
      finish: async (_fingerprint, { success }) => { calls.push(`finish:${success}`); },
    },
    collectors: { gather: async () => { calls.push('collect'); return { prometheus: [], loki: [], kubernetes: {}, argo: {} }; } },
    copilot: {
      model: 'copilot-auto',
      diagnose: async () => {
        calls.push('copilot');
        return {
          diagnosis: { likelyCause: 'No target.', evidence: 'No metrics.', uncertainty: 'Unknown.', nextCommand: 'kubectl -n gada-stage get pods' },
        };
      },
    },
    slack: { postTriage: async () => { calls.push('slack'); return '123.456'; } },
    audit: (event) => calls.push(`audit:${event}`),
  });

  assert.deepEqual(result, { status: 'complete' });
  assert.deepEqual(calls.slice(0, 5), ['claim', 'collect', 'audit:evidence_collected', 'reserve', 'copilot']);
  assert.equal(calls.includes('slack'), true);
  assert.equal(calls.includes('finish:true'), true);
});

test('does not call Copilot when the daily request limit refuses a request', async () => {
  let calledCopilot = false;
  const finished = [];
  await assert.rejects(() => investigate(alert, {
    store: {
      claim: async () => true,
      reserveModelRequest: async () => { throw new Error('Daily Copilot request limit reached'); },
      finish: async (_fingerprint, state) => finished.push(state),
    },
    collectors: { gather: async () => ({ prometheus: [], loki: [], kubernetes: {}, argo: {} }) },
    copilot: { diagnose: async () => { calledCopilot = true; } },
    slack: { postTriage: async () => {} },
    audit: () => {},
  }), /request limit reached/);
  assert.equal(calledCopilot, false);
  assert.equal(finished[0].success, false);
});

test('audits the failure stage without exposing error details', async () => {
  let failureRecord;
  const internalError = new Error('sensitive provider response');
  internalError.triageStage = 'copilot_model_request';
  internalError.triageErrorType = 'rate_limit';
  internalError.triageHttpStatus = 429;
  internalError.triageErrorCode = 'user_model_rate_limited';
  internalError.triageProviderErrorCode = 'invalid_request_error';
  internalError.triageProviderErrorType = 'invalid_request_error';
  internalError.triageErrorHint = 'rate_limit';
  internalError.triageRetryAfterSeconds = 30;

  await assert.rejects(() => investigate(alert, {
    store: {
      claim: async () => true,
      reserveModelRequest: async () => 1,
      finish: async () => {},
    },
    collectors: { gather: async () => ({ prometheus: [], loki: [], kubernetes: {}, argo: {} }) },
    copilot: { diagnose: async () => { throw internalError; } },
    slack: { postTriage: async () => {} },
    audit: (event, fields) => {
      if (event === 'investigation_failed') failureRecord = fields;
    },
  }), /sensitive provider response/);

  assert.equal(failureRecord.stage, 'copilot_model_request');
  assert.equal(failureRecord.error, 'Error');
  assert.equal(failureRecord.copilotErrorType, 'rate_limit');
  assert.equal(failureRecord.copilotHttpStatus, 429);
  assert.equal(failureRecord.copilotErrorCode, 'user_model_rate_limited');
  assert.equal(failureRecord.copilotProviderErrorCode, 'invalid_request_error');
  assert.equal(failureRecord.copilotProviderErrorType, 'invalid_request_error');
  assert.equal(failureRecord.copilotErrorHint, 'rate_limit');
  assert.equal(failureRecord.copilotRetryAfterSeconds, 30);
  assert.equal(JSON.stringify(failureRecord).includes('sensitive provider response'), false);
});

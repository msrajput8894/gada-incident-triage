'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertIncludedQuota, createCopilotClient } = require('../src/copilot');

const availableQuota = {
  quotaSnapshots: {
    premium_interactions: {
      isUnlimitedEntitlement: false,
      remainingPercentage: 80,
      overage: 0,
      overageAllowedWithExhaustedQuota: false,
      usageAllowedWithExhaustedQuota: false,
    },
  },
};

test('only accepts known, remaining included quota with overage disabled', () => {
  assert.doesNotThrow(() => assertIncludedQuota(availableQuota));
  assert.throws(() => assertIncludedQuota({ quotaSnapshots: {} }), /unavailable/);
  assert.throws(() => assertIncludedQuota({
    quotaSnapshots: {
      chat: { ...availableQuota.quotaSnapshots.premium_interactions, overageAllowedWithExhaustedQuota: true },
    },
  }), /overage/);
  assert.throws(() => assertIncludedQuota({
    quotaSnapshots: {
      chat: { ...availableQuota.quotaSnapshots.premium_interactions, remainingPercentage: 0 },
    },
  }), /exhausted/);
});

test('uses Copilot Auto with an empty tool set and deletes the session after diagnosis', async () => {
  const calls = [];
  const client = {
    rpc: { account: { getQuota: async (request) => {
      calls.push(['quota', request]);
      return availableQuota;
    } } },
    start: async () => calls.push('start'),
    stop: async () => [],
    createSession: async (options) => {
      calls.push(['session', options]);
      return {
        sessionId: 'session-id',
        sendAndWait: async (message, timeout) => {
          calls.push(['prompt', message, timeout]);
          return {
            data: {
              content: JSON.stringify({
                likelyCause: 'No target.',
                evidence: 'No metrics.',
                uncertainty: 'Unknown.',
                nextCommand: 'kubectl -n gada-stage get pods',
              }),
            },
          };
        },
      };
    },
    deleteSession: async (id) => calls.push(['delete', id]),
  };
  let clientOptions;
  const copilot = createCopilotClient({
    copilotGithubToken: 'credential',
    copilotHome: '/tmp/test-copilot',
    clientFactory: (options) => {
      clientOptions = options;
      return client;
    },
  });

  await copilot.start();
  const result = await copilot.diagnose(
    { namespace: 'gada-stage', name: 'GadaTargetDown' },
    '{"sources":[]}',
  );
  assert.equal(result.diagnosis.likelyCause, 'No target.');
  assert.equal(copilot.model, 'copilot-auto');
  assert.equal(clientOptions.mode, 'empty');
  assert.equal(clientOptions.github.token, 'credential');
  assert.equal(clientOptions.github.useLoggedInUser, false);
  const sessionOptions = calls.find((call) => Array.isArray(call) && call[0] === 'session')[1];
  assert.equal(sessionOptions.model, 'auto');
  assert.deepEqual(sessionOptions.tools.availableTools, []);
  assert.equal(calls.some((call) => Array.isArray(call) && call[0] === 'delete' && call[1] === 'session-id'), true);
});

test('does not create a session when quota is exhausted', async () => {
  let sessions = 0;
  const client = {
    rpc: { account: { getQuota: async () => ({
      quotaSnapshots: {
        chat: {
          isUnlimitedEntitlement: false,
          remainingPercentage: 0,
          overage: 0,
          overageAllowedWithExhaustedQuota: false,
          usageAllowedWithExhaustedQuota: false,
        },
      },
    }) } },
    start: async () => {},
    stop: async () => [],
    createSession: async () => { sessions += 1; },
  };
  const copilot = createCopilotClient({
    copilotGithubToken: 'credential',
    copilotHome: '/tmp/test-copilot',
    clientFactory: () => client,
  });
  await copilot.start();
  await assert.rejects(() => copilot.diagnose(
    { namespace: 'gada-stage' },
    'evidence',
  ), /exhausted/);
  assert.equal(sessions, 0);
});

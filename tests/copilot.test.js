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
    egressProxyUrl: 'http://test-egress-proxy.egress-system.svc.cluster.local:3128',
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
  assert.equal(clientOptions.network.scope, 'runtime');
  assert.equal(await clientOptions.network.resolveProxy({ url: 'https://copilot.test' }),
    'PROXY test-egress-proxy.egress-system.svc.cluster.local:3128');
  await assert.rejects(() => clientOptions.network.resolveProxy({ url: 'http://copilot.example' }), /non-TLS/);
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
    egressProxyUrl: 'http://test-egress-proxy.egress-system.svc.cluster.local:3128',
    clientFactory: () => client,
  });
  await copilot.start();
  await assert.rejects(
    () => copilot.diagnose({ namespace: 'gada-stage' }, 'evidence'),
    (error) => error.message === 'Copilot operation failed'
      && error.triageStage === 'copilot_quota_validation',
  );
  assert.equal(sessions, 0);
});

test('reports only a safe stage when the Copilot model request fails', async () => {
  const client = {
    rpc: { account: { getQuota: async () => availableQuota } },
    start: async () => {},
    stop: async () => [],
    createSession: async () => ({
      sessionId: 'session-id',
      sendAndWait: async () => {
        const error = new Error('sensitive provider response');
        error.data = {
          errorType: 'rate_limit',
          errorCode: 'User_Model_Rate_Limited',
          providerErrorCode: 'invalid_request_error',
          providerErrorType: 'Invalid_Request_Error',
          statusCode: 429,
          retryAfterSeconds: 30,
          message: 'sensitive provider response: too many requests',
        };
        throw error;
      },
    }),
    deleteSession: async () => {},
  };
  const copilot = createCopilotClient({
    copilotGithubToken: 'credential',
    copilotHome: '/tmp/test-copilot',
    egressProxyUrl: 'http://test-egress-proxy.egress-system.svc.cluster.local:3128',
    clientFactory: () => client,
  });
  await copilot.start();

  await assert.rejects(
    () => copilot.diagnose({ namespace: 'gada-stage' }, 'evidence'),
    (error) => error.triageStage === 'copilot_model_request'
      && error.triageErrorType === 'rate_limit'
      && error.triageHttpStatus === 429
      && error.triageErrorCode === 'user_model_rate_limited'
      && error.triageProviderErrorCode === 'invalid_request_error'
      && error.triageProviderErrorType === 'invalid_request_error'
      && error.triageErrorHint === 'rate_limit'
      && error.triageRetryAfterSeconds === 30
      && error.message === 'Copilot operation failed',
  );
});

test('omits malformed Copilot error codes from diagnostics', async () => {
  const client = {
    rpc: { account: { getQuota: async () => availableQuota } },
    start: async () => {},
    stop: async () => [],
    createSession: async () => ({
      sessionId: 'session-id',
      sendAndWait: async () => {
        const error = new Error('sensitive provider response');
        error.data = {
          errorType: 'query',
          errorCode: 'Bearer sensitive provider response',
          providerErrorCode: 'api key=sensitive',
          message: 'sensitive provider response',
        };
        throw error;
      },
    }),
    deleteSession: async () => {},
  };
  const copilot = createCopilotClient({
    copilotGithubToken: 'credential',
    copilotHome: '/tmp/test-copilot',
    egressProxyUrl: 'http://test-egress-proxy.egress-system.svc.cluster.local:3128',
    clientFactory: () => client,
  });
  await copilot.start();

  await assert.rejects(
    () => copilot.diagnose({ namespace: 'gada-stage' }, 'evidence'),
    (error) => error.triageErrorType === 'query'
      && error.triageErrorCode === undefined
      && error.triageProviderErrorCode === undefined
      && error.triageErrorHint === undefined,
  );
});

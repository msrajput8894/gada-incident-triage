'use strict';

const { CopilotClient, RuntimeConnection } = require('@microsoft/copilot-sdk');
const { SYSTEM_PROMPT, parseDiagnosis } = require('./diagnosis');

const MAX_PROMPT_BYTES = 32_000;
const MAX_RESPONSE_BYTES = 16_000;
const RESPONSE_TIMEOUT_MS = 60_000;
const QUOTA_NAMES = /chat|completion|premium|credit|agent/i;
const COPILOT_ERROR_TYPES = new Set([
  'authentication',
  'authorization',
  'capacity',
  'context_limit',
  'policy',
  'query',
  'quota',
  'rate_limit',
  'session_limits',
]);

function assertIncludedQuota(result) {
  const snapshots = Object.entries(result?.quotaSnapshots || {})
    .filter(([name]) => QUOTA_NAMES.test(name));
  if (snapshots.length === 0) {
    throw new Error('Copilot included quota is unavailable; refusing model request');
  }

  const paidOrUnclear = snapshots.some(([, snapshot]) => (
    !snapshot
    || snapshot.overage !== 0
    || snapshot.overageAllowedWithExhaustedQuota !== false
    || snapshot.usageAllowedWithExhaustedQuota !== false
  ));
  if (paidOrUnclear) {
    throw new Error('Copilot quota permits or reports overage; refusing model request');
  }

  const hasRemainingQuota = snapshots.some(([, snapshot]) => (
    snapshot.isUnlimitedEntitlement === true
    || (Number.isFinite(snapshot.remainingPercentage) && snapshot.remainingPercentage > 0)
  ));
  if (!hasRemainingQuota) throw new Error('Copilot included quota is exhausted');
}

function safeErrorCode(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.toLowerCase();
  return /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(normalized) ? normalized : undefined;
}

function safeErrorHint(value) {
  if (typeof value !== 'string') return undefined;
  const message = value.slice(0, 2_000).toLowerCase();
  if (/rate.?limit|too many requests/.test(message)) return 'rate_limit';
  if (/quota|usage limit|credits? exhausted/.test(message)) return 'quota';
  if (/unauthori[sz]ed|authentication|credential/.test(message)) return 'authentication';
  if (/forbidden|not authorized|permission denied/.test(message)) return 'authorization';
  if (/model.{0,50}(unavailable|unsupported|not found)|(?:unavailable|unsupported).{0,50}model/.test(message)) {
    return 'model_unavailable';
  }
  if (/invalid.{0,30}(request|prompt|parameter)|bad request/.test(message)) return 'invalid_request';
  if (/policy|blocked/.test(message)) return 'policy';
  if (/capacity|overloaded|temporarily unavailable/.test(message)) return 'capacity';
  if (/timed out|timeout/.test(message)) return 'timeout';
  return undefined;
}

async function copilotStep(stage, operation) {
  try {
    return await operation();
  } catch (error) {
    const failure = new Error('Copilot operation failed');
    failure.name = error instanceof Error ? error.name : 'Error';
    failure.triageStage = `copilot_${stage}`;
    const data = error instanceof Error && error.data && typeof error.data === 'object'
      ? error.data
      : {};
    failure.triageErrorType = COPILOT_ERROR_TYPES.has(data.errorType) ? data.errorType : 'unknown';
    const statusCode = data.statusCode ?? (error instanceof Error ? error.statusCode : undefined);
    if (Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599) {
      failure.triageHttpStatus = statusCode;
    }
    const errorCode = safeErrorCode(data.errorCode);
    if (errorCode) failure.triageErrorCode = errorCode;
    const providerErrorCode = safeErrorCode(data.providerErrorCode);
    if (providerErrorCode) failure.triageProviderErrorCode = providerErrorCode;
    const providerErrorType = safeErrorCode(data.providerErrorType);
    if (providerErrorType) failure.triageProviderErrorType = providerErrorType;
    const errorHint = safeErrorHint(data.message);
    if (errorHint) failure.triageErrorHint = errorHint;
    if (Number.isInteger(data.retryAfterSeconds) && data.retryAfterSeconds >= 0 && data.retryAfterSeconds <= 3_600) {
      failure.triageRetryAfterSeconds = data.retryAfterSeconds;
    }
    throw failure;
  }
}

function createCopilotClient({
  copilotGithubToken,
  copilotHome,
  egressProxyUrl,
  clientFactory = (options) => new CopilotClient(options),
}) {
  const proxy = new URL(egressProxyUrl);
  if (proxy.protocol !== 'http:' || !proxy.port || !proxy.hostname.endsWith('.svc.cluster.local')) {
    throw new Error('Copilot egress proxy must be an internal HTTP service');
  }
  const client = clientFactory({
    mode: 'empty',
    runtime: RuntimeConnection.forDefault({ baseDirectory: copilotHome }),
    network: {
      scope: 'runtime',
      resolveProxy: async (request) => {
        const target = new URL(request.url);
        if (target.protocol !== 'https:' && target.protocol !== 'wss:') {
          throw new Error('Copilot runtime attempted a non-TLS network request');
        }
        return `PROXY ${proxy.host}`;
      },
    },
    github: {
      token: copilotGithubToken,
      useLoggedInUser: false,
    },
    observability: { logLevel: 'none' },
  });
  let started = false;

  return {
    model: 'copilot-auto',
    async start() {
      await client.start();
      started = true;
    },
    async stop() {
      if (!started) return [];
      started = false;
      return client.stop();
    },
    async diagnose(alert, evidence) {
      if (!started) throw new Error('Copilot client is not started');
      const quota = await copilotStep(
        'quota_request',
        () => client.rpc.account.getQuota({ gitHubToken: copilotGithubToken }),
      );
      await copilotStep('quota_validation', () => assertIncludedQuota(quota));

      const prompt = JSON.stringify({ alert, evidence });
      await copilotStep('prompt_validation', async () => {
        if (Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
          throw new Error('Copilot prompt exceeds size limit');
        }
      });

      const session = await copilotStep('session_creation', () => client.createSession({
        model: 'auto',
        systemMessage: { mode: 'replace', content: SYSTEM_PROMPT },
        tools: { availableTools: [] },
        github: { telemetryEnabled: false },
      }));
      try {
        const response = await copilotStep(
          'model_request',
          () => session.sendAndWait({ prompt }, RESPONSE_TIMEOUT_MS),
        );
        const content = await copilotStep('response_validation', async () => {
          const value = response?.data?.content;
          if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_RESPONSE_BYTES) {
            throw new Error('Copilot response is missing or exceeds size limit');
          }
          return value;
        });
        const diagnosis = await copilotStep(
          'diagnosis_validation',
          async () => parseDiagnosis(content, alert.namespace),
        );
        return { diagnosis };
      } finally {
        await copilotStep('session_cleanup', () => client.deleteSession(session.sessionId));
      }
    },
  };
}

module.exports = {
  MAX_PROMPT_BYTES,
  MAX_RESPONSE_BYTES,
  QUOTA_NAMES,
  assertIncludedQuota,
  createCopilotClient,
};

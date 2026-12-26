'use strict';

const { CopilotClient, RuntimeConnection } = require('@microsoft/copilot-sdk');
const { SYSTEM_PROMPT, parseDiagnosis } = require('./diagnosis');

const MAX_PROMPT_BYTES = 32_000;
const MAX_RESPONSE_BYTES = 16_000;
const RESPONSE_TIMEOUT_MS = 60_000;
const QUOTA_NAMES = /chat|completion|premium|credit|agent/i;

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
      assertIncludedQuota(await client.rpc.account.getQuota({ gitHubToken: copilotGithubToken }));

      const prompt = JSON.stringify({ alert, evidence });
      if (Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
        throw new Error('Copilot prompt exceeds size limit');
      }

      const session = await client.createSession({
        model: 'auto',
        systemMessage: { mode: 'replace', content: SYSTEM_PROMPT },
        tools: { availableTools: [] },
        github: { telemetryEnabled: false },
      });
      try {
        const response = await session.sendAndWait({ prompt }, RESPONSE_TIMEOUT_MS);
        const content = response?.data?.content;
        if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_RESPONSE_BYTES) {
          throw new Error('Copilot response is missing or exceeds size limit');
        }
        return { diagnosis: parseDiagnosis(content, alert.namespace) };
      } finally {
        await client.deleteSession(session.sessionId);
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

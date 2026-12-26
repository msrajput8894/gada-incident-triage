'use strict';

const fs = require('node:fs/promises');
const { ALLOWED_NAMESPACES, DEFAULT_ALLOWED_NAMESPACES } = require('./alerts');

const MAX_DAILY_COPILOT_REQUESTS = 5;

async function secret(path) {
  if (!path) throw new Error('Required secret file path is not configured');
  const value = (await fs.readFile(path, 'utf8')).trim();
  if (!value) throw new Error('Required secret file is empty');
  return value;
}

function configuredNamespaces(value) {
  if (value === undefined) return new Set(DEFAULT_ALLOWED_NAMESPACES);
  const names = value.split(',').map((name) => name.trim());
  const namespaces = new Set(names);
  if (names.some((name) => !name || !ALLOWED_NAMESPACES.has(name)) || namespaces.size !== names.length) {
    throw new Error('TRIAGE_ALLOWED_NAMESPACES must contain unique allowlisted namespace names');
  }
  return namespaces;
}

function configuredEgressProxy(value) {
  if (!value) throw new Error('TRIAGE_EGRESS_PROXY_URL is required when triage is enabled');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('TRIAGE_EGRESS_PROXY_URL must be a valid cluster service URL');
  }
  if (url.protocol !== 'http:'
    || !url.hostname.endsWith('.svc.cluster.local')
    || url.port !== '3128'
    || url.username
    || url.password
    || url.pathname !== '/'
    || url.search
    || url.hash) {
    throw new Error('TRIAGE_EGRESS_PROXY_URL must be an internal HTTP service on port 3128');
  }
  return url.origin;
}

async function loadConfig(env = process.env) {
  if (env.TRIAGE_ENABLED !== 'true') return { enabled: false, port: Number(env.PORT || 8080) };
  const port = Number(env.PORT || 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('PORT must be a valid TCP port');
  const allowedNamespaces = configuredNamespaces(env.TRIAGE_ALLOWED_NAMESPACES);
  const egressProxyUrl = configuredEgressProxy(env.TRIAGE_EGRESS_PROXY_URL);
  const slackChannel = env.SLACK_CHANNEL_ID;
  if (!slackChannel || !/^[A-Z0-9]{8,32}$/.test(slackChannel)) {
    throw new Error('SLACK_CHANNEL_ID must be a Slack channel ID');
  }
  return {
    enabled: true,
    port,
    maxDailyCopilotRequests: MAX_DAILY_COPILOT_REQUESTS,
    allowedNamespaces,
    egressProxyUrl,
    slackChannel,
    prometheusUrl: 'http://prometheus-operated.monitoring.svc:9090',
    lokiUrl: 'http://loki.monitoring.svc.cluster.local:3100',
    kubernetesUrl: 'https://kubernetes.default.svc',
    statePath: env.TRIAGE_STATE_PATH || '/var/lib/triage/state.json',
    auditPath: env.TRIAGE_AUDIT_PATH || '/var/lib/triage/audit.jsonl',
    copilotHome: '/tmp/triage-copilot',
    webhookToken: await secret(env.WEBHOOK_TOKEN_FILE),
    copilotGithubToken: await secret(env.COPILOT_GITHUB_TOKEN_FILE),
    slackBotToken: await secret(env.SLACK_BOT_TOKEN_FILE),
  };
}

module.exports = {
  MAX_DAILY_COPILOT_REQUESTS,
  configuredEgressProxy,
  configuredNamespaces,
  loadConfig,
  secret,
};

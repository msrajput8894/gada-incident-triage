'use strict';

const fs = require('node:fs/promises');

const MAX_DAILY_COST_CAP_USD = 5;
const MAX_MODEL_INPUT_TOKENS = 20_000;
const MAX_MODEL_OUTPUT_TOKENS = 2_000;

function isPinnedClaudeModel(model) {
  if (typeof model !== 'string') return false;
  if (/^claude-[a-z0-9]+(?:-[a-z0-9]+)*-\d{8}$/.test(model)) return true;
  const version = /^claude-[a-z0-9]+(?:-[a-z0-9]+)*-(\d+)-(\d+)$/.exec(model);
  if (!version) return false;
  const major = Number(version[1]);
  const minor = Number(version[2]);
  return major > 4 || (major === 4 && minor >= 6);
}

async function secret(path) {
  if (!path) throw new Error('Required secret file path is not configured');
  const value = (await fs.readFile(path, 'utf8')).trim();
  if (!value) throw new Error('Required secret file is empty');
  return value;
}

function positiveNumber(env, name) {
  const value = Number(env[name]);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return value;
}

async function loadConfig(env = process.env) {
  if (env.TRIAGE_ENABLED !== 'true') return { enabled: false, port: Number(env.PORT || 8080) };
  const port = Number(env.PORT || 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('PORT must be a valid TCP port');
  const maxInputTokens = positiveNumber(env, 'MODEL_MAX_INPUT_TOKENS');
  const maxOutputTokens = positiveNumber(env, 'MODEL_MAX_OUTPUT_TOKENS');
  const inputUsdPerMillion = positiveNumber(env, 'MODEL_INPUT_USD_PER_MILLION');
  const outputUsdPerMillion = positiveNumber(env, 'MODEL_OUTPUT_USD_PER_MILLION');
  const dailyCostCapUsd = positiveNumber(env, 'DAILY_COST_CAP_USD');
  if (maxInputTokens > MAX_MODEL_INPUT_TOKENS) throw new Error('MODEL_MAX_INPUT_TOKENS exceeds the hard limit');
  if (maxOutputTokens > MAX_MODEL_OUTPUT_TOKENS) throw new Error('MODEL_MAX_OUTPUT_TOKENS exceeds the hard limit');
  if (dailyCostCapUsd > MAX_DAILY_COST_CAP_USD) throw new Error('DAILY_COST_CAP_USD exceeds the hard limit');
  const model = env.ANTHROPIC_MODEL;
  if (!isPinnedClaudeModel(model)) {
    throw new Error('ANTHROPIC_MODEL must be a pinned Claude model version');
  }
  const slackChannel = env.SLACK_CHANNEL_ID;
  if (!slackChannel || !/^[A-Z0-9]{8,32}$/.test(slackChannel)) {
    throw new Error('SLACK_CHANNEL_ID must be a Slack channel ID');
  }
  return {
    enabled: true,
    port,
    dailyCostCapUsd,
    maxInputTokens,
    maxOutputTokens,
    inputUsdPerMillion,
    outputUsdPerMillion,
    model,
    slackChannel,
    prometheusUrl: 'http://prometheus-operated.monitoring.svc:9090',
    lokiUrl: 'http://loki.monitoring.svc.cluster.local:3100',
    kubernetesUrl: 'https://kubernetes.default.svc',
    statePath: env.TRIAGE_STATE_PATH || '/var/lib/triage/state.json',
    auditPath: env.TRIAGE_AUDIT_PATH || '/var/lib/triage/audit.jsonl',
    webhookToken: await secret(env.WEBHOOK_TOKEN_FILE),
    anthropicApiKey: await secret(env.ANTHROPIC_API_KEY_FILE),
    slackBotToken: await secret(env.SLACK_BOT_TOKEN_FILE),
  };
}

module.exports = {
  MAX_DAILY_COST_CAP_USD,
  MAX_MODEL_INPUT_TOKENS,
  MAX_MODEL_OUTPUT_TOKENS,
  loadConfig,
  positiveNumber,
  secret,
};

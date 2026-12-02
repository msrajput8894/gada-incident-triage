'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadConfig } = require('../src/config');

test('defaults to disabled without loading model or Slack secrets', async () => {
  const config = await loadConfig({ PORT: '8081' });
  assert.deepEqual(config, { enabled: false, port: 8081 });
});

test('requires a pinned model, explicit cost limits, and non-empty secret files when enabled', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'triage-config-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const webhook = path.join(directory, 'webhook');
  const anthropic = path.join(directory, 'anthropic');
  const slack = path.join(directory, 'slack');
  await Promise.all([
    fs.writeFile(webhook, 'webhook-secret'),
    fs.writeFile(anthropic, 'anthropic-secret'),
    fs.writeFile(slack, 'slack-secret'),
  ]);
  const validEnv = {
    TRIAGE_ENABLED: 'true',
    PORT: '8080',
    MODEL_MAX_INPUT_TOKENS: '16000',
    MODEL_MAX_OUTPUT_TOKENS: '500',
    MODEL_INPUT_USD_PER_MILLION: '3',
    MODEL_OUTPUT_USD_PER_MILLION: '15',
    DAILY_COST_CAP_USD: '2',
    ANTHROPIC_MODEL: 'claude-sonnet-4-5-20250929',
    SLACK_CHANNEL_ID: 'C12345678',
    WEBHOOK_TOKEN_FILE: webhook,
    ANTHROPIC_API_KEY_FILE: anthropic,
    SLACK_BOT_TOKEN_FILE: slack,
  };
  const config = await loadConfig(validEnv);
  assert.equal(config.enabled, true);
  assert.equal(config.webhookToken, 'webhook-secret');
  assert.equal(config.anthropicApiKey, 'anthropic-secret');
  assert.equal(config.slackBotToken, 'slack-secret');
  assert.equal((await loadConfig({
    ...validEnv,
    ANTHROPIC_MODEL: 'claude-sonnet-5-5',
  })).model, 'claude-sonnet-5-5');
  await assert.rejects(() => loadConfig({
    ...validEnv,
    ANTHROPIC_MODEL: 'claude-sonnet-4-5',
  }), /pinned Claude model/);

  const invalidModel = {
    TRIAGE_ENABLED: 'true',
    MODEL_MAX_INPUT_TOKENS: '16000',
    MODEL_MAX_OUTPUT_TOKENS: '500',
    MODEL_INPUT_USD_PER_MILLION: '3',
    MODEL_OUTPUT_USD_PER_MILLION: '15',
    DAILY_COST_CAP_USD: '2',
    SLACK_CHANNEL_ID: 'C12345678',
    ANTHROPIC_MODEL: 'latest',
  };
  await assert.rejects(() => loadConfig(invalidModel), /pinned Claude model/);
  await assert.rejects(() => loadConfig({ TRIAGE_ENABLED: 'true' }), /positive number/);
  await assert.rejects(() => loadConfig({
    ...invalidModel,
    ANTHROPIC_MODEL: 'claude-sonnet-4-5-20250929',
    DAILY_COST_CAP_USD: '5.01',
  }), /hard limit/);
});

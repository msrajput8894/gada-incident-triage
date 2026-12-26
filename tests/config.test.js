'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { MAX_DAILY_COPILOT_REQUESTS, loadConfig } = require('../src/config');

test('defaults to disabled without loading model or Slack secrets', async () => {
  const config = await loadConfig({ PORT: '8081' });
  assert.deepEqual(config, { enabled: false, port: 8081 });
});

test('requires Copilot, webhook, and Slack secrets when enabled', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'triage-config-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const webhook = path.join(directory, 'webhook');
  const copilot = path.join(directory, 'copilot');
  const slack = path.join(directory, 'slack');
  await Promise.all([
    fs.writeFile(webhook, 'webhook-secret'),
    fs.writeFile(copilot, 'copilot-secret'),
    fs.writeFile(slack, 'slack-secret'),
  ]);
  const validEnv = {
    TRIAGE_ENABLED: 'true',
    PORT: '8080',
    TRIAGE_EGRESS_PROXY_URL: 'http://triage-egress-proxy.egress-system.svc.cluster.local:3128',
    SLACK_CHANNEL_ID: 'C12345678',
    WEBHOOK_TOKEN_FILE: webhook,
    COPILOT_GITHUB_TOKEN_FILE: copilot,
    SLACK_BOT_TOKEN_FILE: slack,
  };
  const config = await loadConfig(validEnv);
  assert.equal(config.enabled, true);
  assert.equal(config.webhookToken, 'webhook-secret');
  assert.equal(config.copilotGithubToken, 'copilot-secret');
  assert.equal(config.slackBotToken, 'slack-secret');
  assert.equal(config.maxDailyCopilotRequests, MAX_DAILY_COPILOT_REQUESTS);
  assert.deepEqual([...config.allowedNamespaces], ['gada-stage']);
  assert.equal(config.egressProxyUrl, 'http://triage-egress-proxy.egress-system.svc.cluster.local:3128');
  assert.equal(config.copilotHome, '/tmp/triage-copilot');
  assert.deepEqual([...((await loadConfig({
    ...validEnv,
    TRIAGE_ALLOWED_NAMESPACES: 'gada-stage,gada-preprod',
  })).allowedNamespaces)], ['gada-stage', 'gada-preprod']);
  await assert.rejects(() => loadConfig({
    ...validEnv,
    TRIAGE_ALLOWED_NAMESPACES: 'gada-stage,kube-system',
  }), /TRIAGE_ALLOWED_NAMESPACES/);
  await assert.rejects(() => loadConfig({
    ...validEnv,
    TRIAGE_EGRESS_PROXY_URL: 'https://proxy.example:3128',
  }), /internal HTTP service/);
  await assert.rejects(() => loadConfig({ ...validEnv, COPILOT_GITHUB_TOKEN_FILE: undefined }), /secret file path/);
  await assert.rejects(() => loadConfig({
    TRIAGE_ENABLED: 'true',
    TRIAGE_EGRESS_PROXY_URL: 'http://triage-egress-proxy.egress-system.svc.cluster.local:3128',
    SLACK_CHANNEL_ID: 'C12345678',
  }), /secret file path/);
});

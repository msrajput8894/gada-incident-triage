'use strict';

process.env.COPILOT_TELEMETRY_DISABLED = 'true';

const http = require('node:http');
const { DEFAULT_ALLOWED_NAMESPACES } = require('./alerts');
const { isAuthorized } = require('./auth');
const { parseWebhook } = require('./alerts');
const { loadConfig } = require('./config');
const { createCollectors } = require('./collectors');
const { createCopilotClient } = require('./copilot');
const { createSlackClient } = require('./slack');
const { StateStore } = require('./state-store');
const { investigate } = require('./triage');
const { createAudit, recordAudit } = require('./audit');

const MAX_REQUEST_BYTES = 64_000;

async function readRequestBody(request) {
  const contentLength = Number(request.headers['content-length'] || 0);
  if (contentLength > MAX_REQUEST_BYTES) throw Object.assign(new Error('Request too large'), { statusCode: 413 });
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_REQUEST_BYTES) throw Object.assign(new Error('Request too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 });
  }
}

function respond(response, status, body) {
  const serialized = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(serialized),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(serialized);
}

function createServer({
  enabled,
  webhookToken,
  processor,
  port = 8080,
  audit = recordAudit,
  allowedNamespaces = DEFAULT_ALLOWED_NAMESPACES,
}) {
  let activeInvestigations = 0;
  const maxConcurrentInvestigations = 1;
  const server = http.createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/healthz') {
      return respond(response, 200, { status: 'ok' });
    }
    if (request.method === 'GET' && request.url === '/readyz') {
      return respond(response, enabled ? 200 : 503, { status: enabled ? 'ready' : 'disabled' });
    }
    if (request.method !== 'POST' || request.url !== '/alerts') {
      return respond(response, 404, { error: 'not found' });
    }
    if (!enabled) return respond(response, 503, { error: 'triage is disabled' });
    if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      return respond(response, 415, { error: 'content type must be application/json' });
    }
    if (!isAuthorized(request.headers.authorization, webhookToken)) {
      audit('webhook_rejected', { reason: 'unauthorized' });
      return respond(response, 401, { error: 'unauthorized' });
    }
    if (activeInvestigations >= maxConcurrentInvestigations) {
      response.setHeader('retry-after', '30');
      return respond(response, 429, { error: 'investigation capacity reached' });
    }

    try {
      const body = await readRequestBody(request);
      const alerts = parseWebhook(body, allowedNamespaces);
      if (alerts.length > 0 && activeInvestigations >= maxConcurrentInvestigations) {
        response.setHeader('retry-after', '30');
        return respond(response, 429, { error: 'investigation capacity reached' });
      }
      activeInvestigations += alerts.length > 0 ? 1 : 0;
      try {
        for (const alert of alerts) await processor(alert);
      } finally {
        activeInvestigations = Math.max(0, activeInvestigations - (alerts.length > 0 ? 1 : 0));
      }
      return respond(response, 202, { accepted: alerts.length });
    } catch (error) {
      const status = error.statusCode || 503;
      audit('webhook_failed', { status, error: error.name });
      return respond(response, status, { error: status === 400 ? 'invalid alert payload' : 'investigation failed' });
    }
  });
  server.listen(port);
  return server;
}

async function main() {
  const config = await loadConfig();
  const audit = createAudit(config.auditPath || '/var/lib/triage/audit.jsonl');
  const copilot = config.enabled
    ? createCopilotClient({
      copilotGithubToken: config.copilotGithubToken,
      copilotHome: config.copilotHome,
      egressProxyUrl: config.egressProxyUrl,
    })
    : undefined;
  if (copilot) await copilot.start();
  const dependencies = config.enabled
    ? {
      store: new StateStore(config.statePath, config.maxDailyCopilotRequests),
      collectors: createCollectors({ ...config, audit }),
      copilot,
      slack: createSlackClient({
        token: config.slackBotToken,
        channel: config.slackChannel,
        egressProxyUrl: config.egressProxyUrl,
        audit,
      }),
    }
    : undefined;
  const server = createServer({
    enabled: config.enabled,
    webhookToken: config.webhookToken,
    port: config.port,
    allowedNamespaces: config.allowedNamespaces,
    audit,
    processor: async (alert) => {
      if (!dependencies) throw new Error('Triage is disabled');
      await investigate(alert, { ...dependencies, audit });
    },
  });
  server.on('listening', () => audit('service_started', { port: config.port, enabled: config.enabled }));
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(async (error) => {
      if (error) {
        process.stderr.write(`${JSON.stringify({ event: 'server_shutdown_failed', error: error.name })}\n`);
        process.exitCode = 1;
      }
      try {
        const errors = await copilot?.stop();
        if (errors?.length) {
          process.stderr.write(`${JSON.stringify({ event: 'copilot_shutdown_failed', count: errors.length })}\n`);
          process.exitCode = 1;
        }
      } catch (shutdownError) {
        const errorName = shutdownError instanceof Error ? shutdownError.name : 'UnknownError';
        process.stderr.write(`${JSON.stringify({ event: 'copilot_shutdown_failed', error: errorName })}\n`);
        process.exitCode = 1;
      }
      try {
        await dependencies?.slack.close();
      } catch (shutdownError) {
        const errorName = shutdownError instanceof Error ? shutdownError.name : 'UnknownError';
        process.stderr.write(`${JSON.stringify({ event: 'slack_proxy_shutdown_failed', error: errorName })}\n`);
        process.exitCode = 1;
      }
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${JSON.stringify({ event: 'startup_failed', error: error.name })}\n`);
    process.exitCode = 1;
  });
}

module.exports = { MAX_REQUEST_BYTES, createServer, readRequestBody };

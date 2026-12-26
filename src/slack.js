'use strict';

const { redactText } = require('./evidence');
const { recordAudit } = require('./audit');
const { fetch: undiciFetch, ProxyAgent } = require('undici');

const SLACK_POST_URL = 'https://slack.com/api/chat.postMessage';
const MAX_SLACK_RESPONSE_BYTES = 16_000;
const MAX_SLACK_MESSAGE_LENGTH = 4_500;

async function readJsonLimited(response) {
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_SLACK_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error('Slack response exceeded size limit');
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Slack response was invalid JSON');
  }
}

async function postMessage({ token, channel, text, threadTs, fetchImpl = undiciFetch, dispatcher }) {
  const requestOptions = {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({
      channel,
      text: redactText(text, MAX_SLACK_MESSAGE_LENGTH),
      mrkdwn: false,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      unfurl_links: false,
      unfurl_media: false,
    }),
    signal: AbortSignal.timeout(10_000),
  };
  if (dispatcher) requestOptions.dispatcher = dispatcher;
  const response = await fetchImpl(SLACK_POST_URL, {
    ...requestOptions,
  });
  if (!response.ok) throw new Error(`Slack API returned HTTP ${response.status}`);
  const result = await readJsonLimited(response);
  if (!result.ok || typeof result.ts !== 'string') throw new Error('Slack rejected the triage message');
  return result.ts;
}

function createSlackClient({
  token,
  channel,
  egressProxyUrl,
  fetchImpl = undiciFetch,
  audit = recordAudit,
}) {
  const dispatcher = egressProxyUrl ? new ProxyAgent(egressProxyUrl) : undefined;

  async function auditedPost(alert, messageType, text, threadTs) {
    const started = Date.now();
    try {
      const ts = await postMessage({ token, channel, text, threadTs, fetchImpl, dispatcher });
      audit('slack_post', {
        fingerprint: alert.fingerprint,
        namespace: alert.namespace,
        channel,
        messageType,
        status: 'success',
        durationMs: Date.now() - started,
        threadTs: threadTs || ts,
      });
      return ts;
    } catch (error) {
      audit('slack_post', {
        fingerprint: alert.fingerprint,
        namespace: alert.namespace,
        channel,
        messageType,
        status: 'error',
        durationMs: Date.now() - started,
        error: error.name,
      });
      throw error;
    }
  }

  return {
    async postTriage(alert, diagnosis) {
      const root = [
        `[${alert.severity.toUpperCase()}] ${alert.name} in ${alert.namespace}`,
        alert.summary || 'Alert received; investigating.',
        `Fingerprint: ${alert.fingerprint}`,
      ].join('\n');
      const threadTs = await auditedPost(alert, 'root', root);
      const reply = [
        `Likely cause: ${diagnosis.likelyCause}`,
        `Evidence: ${diagnosis.evidence}`,
        `Uncertainty: ${diagnosis.uncertainty}`,
        `Suggested read-only command: ${diagnosis.nextCommand}`,
      ].join('\n');
      await auditedPost(alert, 'diagnosis_thread', reply, threadTs);
      return threadTs;
    },
    async close() {
      await dispatcher?.close();
    },
  };
}

module.exports = { SLACK_POST_URL, createSlackClient, postMessage };

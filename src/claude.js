'use strict';

const { SYSTEM_PROMPT, parseDiagnosis } = require('./diagnosis');
const { recordAudit } = require('./audit');

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const MAX_MODEL_RESPONSE_BYTES = 64_000;

async function readJsonLimited(response) {
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_MODEL_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error('Claude response exceeded size limit');
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Claude response was invalid JSON');
  }
}

function costForTokens(usage, config) {
  const input = Number(usage?.input_tokens);
  const output = Number(usage?.output_tokens);
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 0 || output < 0) {
    throw new Error('Model response did not contain valid token usage');
  }
  return (input * config.inputUsdPerMillion + output * config.outputUsdPerMillion) / 1_000_000;
}

function maximumCost(config) {
  return (
    config.maxInputTokens * config.inputUsdPerMillion
    + config.maxOutputTokens * config.outputUsdPerMillion
  ) / 1_000_000;
}

function createClaudeClient({
  apiKey,
  model,
  inputUsdPerMillion,
  outputUsdPerMillion,
  maxInputTokens,
  maxOutputTokens,
  fetchImpl = fetch,
  audit = recordAudit,
}) {
  const costConfig = {
    inputUsdPerMillion,
    outputUsdPerMillion,
    maxInputTokens,
    maxOutputTokens,
  };

  return {
    maxCostUsd: maximumCost(costConfig),
    model,
    async diagnose(alert, evidence) {
      const userContent = JSON.stringify({
        alert: {
          name: alert.name,
          namespace: alert.namespace,
          severity: alert.severity,
          summary: alert.summary,
          description: alert.description,
        },
        evidence,
      });
      if (Buffer.byteLength(SYSTEM_PROMPT, 'utf8') + Buffer.byteLength(userContent, 'utf8') > maxInputTokens) {
        throw new Error('Evidence exceeds configured model input budget');
      }
      const started = Date.now();
      audit('model_request_started', {
        fingerprint: alert.fingerprint,
        namespace: alert.namespace,
        model,
        inputBytes: Buffer.byteLength(userContent, 'utf8'),
        maxOutputTokens,
      });
      try {
        const response = await fetchImpl(ANTHROPIC_URL, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model,
            max_tokens: maxOutputTokens,
            system: SYSTEM_PROMPT,
            messages: [{ role: 'user', content: userContent }],
          }),
          signal: AbortSignal.timeout(20_000),
        });
        if (!response.ok) throw new Error(`Claude API returned HTTP ${response.status}`);
        const body = await readJsonLimited(response);
        const text = body.content?.filter((item) => item.type === 'text').map((item) => item.text).join('');
        const diagnosis = parseDiagnosis(text, alert.namespace);
        const result = {
          diagnosis,
          usage: body.usage,
          actualCostUsd: costForTokens(body.usage, costConfig),
        };
        audit('model_request_complete', {
          fingerprint: alert.fingerprint,
          namespace: alert.namespace,
          model,
          inputTokens: result.usage.input_tokens,
          outputTokens: result.usage.output_tokens,
          durationMs: Date.now() - started,
          costUsd: result.actualCostUsd,
        });
        return result;
      } catch (error) {
        audit('model_request_failed', {
          fingerprint: alert.fingerprint,
          namespace: alert.namespace,
          model,
          durationMs: Date.now() - started,
          error: error.name,
        });
        throw error;
      }
    },
  };
}

module.exports = { ANTHROPIC_URL, costForTokens, createClaudeClient, maximumCost };

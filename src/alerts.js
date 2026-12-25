'use strict';

const ALLOWED_NAMESPACES = new Set(['gada-stage', 'gada-preprod', 'gada-prod']);
const DEFAULT_ALLOWED_NAMESPACES = new Set(['gada-stage']);
const ALLOWED_ALERTS = new Set([
  'GadaTargetDown',
  'GadaHighErrorRate',
  'GadaSlowRequests',
  'GadaCheckoutFailuresHigh',
  'PodRestartingOften',
  'PodOOMKilled',
  'MemoryNearLimit',
  'PodNotReady',
  'GadaAppUnavailable',
  'GadaBackupStaleProd',
  'GadaBackupStaleNonProd',
  'GadaSLOFastBurn',
  'GadaSLOSlowBurn',
  'GadaSyntheticJourneyFailing',
  'GadaSyntheticJourneyFailingNonProd',
  'GadaSyntheticStepSlow',
]);
const MAX_ALERTS = 10;
const MAX_TEXT_LENGTH = 500;
const SAFE_FINGERPRINT = /^[a-f0-9]{16,128}$/i;
const ENVIRONMENTS = Object.freeze({
  stage: 'gada-stage',
  preprod: 'gada-preprod',
  prod: 'gada-prod',
});
const PRODUCTION_ONLY_ALERTS = new Set(['GadaSLOFastBurn', 'GadaSLOSlowBurn']);

function safeText(value) {
  if (typeof value !== 'string') return '';
  return value
    // Control characters are removed so alert text cannot forge structured log entries.
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[EMAIL]')
    .replace(/\b(?:\+?91[- ]?)?[6-9]\d{9}\b/g, '[PHONE]')
    .replace(/\b(?:sk-ant-|xox[baprs]-)[A-Za-z0-9_-]{12,}\b/g, '[TOKEN]')
    .replace(/\bmongodb(?:\+srv)?:\/\/[^\s/:]+:[^\s/@]+@[^\s]+/gi, '[MONGODB_URI]')
    .replace(/\b(password|secret|token|api[_-]?key)\b\s*[:=]\s*['"]?[^\s,;'" ]+/gi, '$1=[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[AWS_ACCESS_KEY]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_LENGTH);
}

function validateAlert(alert, allowedNamespaces) {
  if (!alert || typeof alert !== 'object' || Array.isArray(alert)) return null;
  const { labels, annotations } = alert;
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return null;
  if (alert.status !== 'firing' || !SAFE_FINGERPRINT.test(alert.fingerprint || '')) return null;

  const name = labels.alertname;
  const namespace = labels.namespace
    || ENVIRONMENTS[labels.env]
    || (PRODUCTION_ONLY_ALERTS.has(name) ? 'gada-prod' : undefined);
  if (!ALLOWED_ALERTS.has(name) || !allowedNamespaces.has(namespace)) return null;

  const severity = labels.severity;
  if (severity !== 'critical' && severity !== 'warning') return null;

  return Object.freeze({
    fingerprint: alert.fingerprint.toLowerCase(),
    name,
    namespace,
    severity,
    startsAt: safeText(alert.startsAt),
    summary: safeText(annotations?.summary),
    description: safeText(annotations?.description),
  });
}

function parseWebhook(body, allowedNamespaces = DEFAULT_ALLOWED_NAMESPACES) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw Object.assign(new TypeError('Webhook body must be an object'), { statusCode: 400 });
  }
  if (!Array.isArray(body.alerts) || body.alerts.length > MAX_ALERTS) {
    throw Object.assign(new TypeError(`Webhook must contain at most ${MAX_ALERTS} alerts`), { statusCode: 400 });
  }
  return body.alerts.map((alert) => validateAlert(alert, allowedNamespaces)).filter(Boolean);
}

module.exports = {
  ALLOWED_ALERTS,
  ALLOWED_NAMESPACES,
  DEFAULT_ALLOWED_NAMESPACES,
  MAX_ALERTS,
  parseWebhook,
  safeText,
};

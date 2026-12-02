'use strict';

const MAX_EVIDENCE_BYTES = 16_000;
const MAX_ITEMS_PER_SOURCE = 20;
const MAX_OBJECT_FIELDS = 30;

function redactText(value, maxLength = 1_000) {
  return String(value ?? '')
    // Log and alert text can contain terminal controls or forged log delimiters.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[EMAIL]')
    .replace(/\b(?:\+?91[- ]?)?[6-9]\d{9}\b/g, '[PHONE]')
    .replace(/\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[TOKEN]')
    .replace(/\b(?:sk-ant-|xox[baprs]-)[A-Za-z0-9_-]{12,}\b/g, '[TOKEN]')
    .replace(/\bmongodb(?:\+srv)?:\/\/[^\s/:]+:[^\s/@]+@[^\s]+/gi, '[MONGODB_URI]')
    .replace(/\b(password|secret|token|api[_-]?key)\b\s*[:=]\s*['"]?[^\s,;'" ]+/gi, '$1=[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[AWS_ACCESS_KEY]')
    .replace(/<[@#!][^>]{1,100}>/g, '[SLACK_REFERENCE]')
    .slice(0, maxLength);
}

function sanitizeValue(value, stringLimit, depth = 0) {
  if (depth > 6) return '[depth limit]';
  if (typeof value === 'string') return redactText(value).slice(0, stringLimit);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ITEMS_PER_SOURCE).map((item) => sanitizeValue(item, stringLimit, depth + 1));
  }
  if (!value || typeof value !== 'object') return '[unsupported value]';
  return Object.fromEntries(Object.entries(value).slice(0, MAX_OBJECT_FIELDS).map(([key, item]) => [
    key.slice(0, 80),
    sanitizeValue(item, stringLimit, depth + 1),
  ]));
}

function boundEvidence({ prometheus, loki, kubernetes, argo }) {
  const raw = {
    prometheus: (prometheus || []).slice(0, MAX_ITEMS_PER_SOURCE),
    loki: (loki || []).slice(0, MAX_ITEMS_PER_SOURCE),
    kubernetes: (kubernetes || []).slice(0, MAX_ITEMS_PER_SOURCE),
    argo: (argo || []).slice(0, MAX_ITEMS_PER_SOURCE),
  };
  let stringLimit = 1_000;
  let evidence;
  let serialized;
  do {
    evidence = Object.fromEntries(Object.entries(raw).map(([key, rows]) => [
      key,
      rows.map((row) => sanitizeValue(row, stringLimit)),
    ]));
    serialized = JSON.stringify(evidence);
    if (Buffer.byteLength(serialized, 'utf8') <= MAX_EVIDENCE_BYTES) break;
    stringLimit = Math.floor(stringLimit / 2);
  } while (stringLimit >= 32);

  while (Buffer.byteLength(serialized, 'utf8') > MAX_EVIDENCE_BYTES) {
    const source = ['loki', 'kubernetes', 'argo', 'prometheus']
      .find((key) => evidence[key].length > 0);
    if (!source) break;
    evidence[source].pop();
    serialized = JSON.stringify(evidence);
  }
  return { evidence, truncated: serialized !== JSON.stringify(raw) };
}

module.exports = { MAX_EVIDENCE_BYTES, boundEvidence, redactText };

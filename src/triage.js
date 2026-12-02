'use strict';

const { hash, recordAudit } = require('./audit');
const { boundEvidence } = require('./evidence');

async function investigate(alert, { store, collectors, claude, slack, audit = recordAudit }) {
  const claimed = await store.claim(alert.fingerprint);
  if (!claimed) {
    audit('alert_skipped', { fingerprint: alert.fingerprint, reason: 'duplicate_or_cooldown' });
    return { status: 'skipped' };
  }

  let reservation;
  try {
    const collected = await collectors.gather(alert);
    const bounded = boundEvidence({
      prometheus: collected.prometheus,
      loki: collected.loki,
      kubernetes: [collected.kubernetes],
      argo: [collected.argo],
    });
    audit('evidence_collected', {
      fingerprint: alert.fingerprint,
      namespace: alert.namespace,
      sha256: hash(bounded.evidence),
      truncated: bounded.truncated,
    });

    reservation = await store.reserveCost(claude.maxCostUsd);
    const result = await claude.diagnose(alert, bounded.evidence);
    await store.settleCost(reservation, result.actualCostUsd);
    reservation = undefined;
    const slackTs = await slack.postTriage(alert, result.diagnosis);
    await store.finish(alert.fingerprint, { success: true });
    audit('investigation_complete', {
      fingerprint: alert.fingerprint,
      namespace: alert.namespace,
      model: claude.model,
      inputTokens: result.usage.input_tokens,
      outputTokens: result.usage.output_tokens,
      costUsd: result.actualCostUsd,
      slackThreadTs: slackTs,
    });
    return { status: 'complete' };
  } catch (error) {
    if (reservation) await store.releaseCost(reservation);
    await store.finish(alert.fingerprint, { success: false });
    audit('investigation_failed', {
      fingerprint: alert.fingerprint,
      namespace: alert.namespace,
      error: error.name,
    });
    throw error;
  }
}

module.exports = { investigate };

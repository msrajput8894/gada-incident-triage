'use strict';

const { hash, recordAudit } = require('./audit');
const { boundEvidence } = require('./evidence');

async function investigate(alert, { store, collectors, copilot, slack, audit = recordAudit }) {
  const claimed = await store.claim(alert.fingerprint);
  if (!claimed) {
    audit('alert_skipped', { fingerprint: alert.fingerprint, reason: 'duplicate_or_cooldown' });
    return { status: 'skipped' };
  }

  let stage = 'evidence_collection';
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

    stage = 'request_reservation';
    const dailyRequestNumber = await store.reserveModelRequest();
    stage = 'copilot_diagnosis';
    const result = await copilot.diagnose(alert, bounded.evidence);
    stage = 'slack_post';
    const slackTs = await slack.postTriage(alert, result.diagnosis);
    await store.finish(alert.fingerprint, { success: true });
    audit('investigation_complete', {
      fingerprint: alert.fingerprint,
      namespace: alert.namespace,
      model: copilot.model,
      dailyRequestNumber,
      slackThreadTs: slackTs,
    });
    return { status: 'complete' };
  } catch (error) {
    await store.finish(alert.fingerprint, { success: false });
    const failure = {
      fingerprint: alert.fingerprint,
      namespace: alert.namespace,
      stage: typeof error?.triageStage === 'string' ? error.triageStage : stage,
      error: error.name,
    };
    if (typeof error?.triageErrorType === 'string') {
      failure.copilotErrorType = error.triageErrorType;
    }
    if (Number.isInteger(error?.triageHttpStatus)) {
      failure.copilotHttpStatus = error.triageHttpStatus;
    }
    if (typeof error?.triageErrorCode === 'string') {
      failure.copilotErrorCode = error.triageErrorCode;
    }
    if (typeof error?.triageProviderErrorCode === 'string') {
      failure.copilotProviderErrorCode = error.triageProviderErrorCode;
    }
    if (typeof error?.triageProviderErrorType === 'string') {
      failure.copilotProviderErrorType = error.triageProviderErrorType;
    }
    if (typeof error?.triageErrorHint === 'string') {
      failure.copilotErrorHint = error.triageErrorHint;
    }
    if (Number.isInteger(error?.triageRetryAfterSeconds)) {
      failure.copilotRetryAfterSeconds = error.triageRetryAfterSeconds;
    }
    audit('investigation_failed', failure);
    throw error;
  }
}

module.exports = { investigate };

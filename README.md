# Gada incident triage

Read-only incident investigation service for Gada Electronics. It accepts Alertmanager firing alerts, gathers a bounded evidence snapshot using fixed read-only collectors, asks Claude to synthesize that evidence, and posts a Slack triage card and threaded diagnosis.

The model does not receive tool credentials or invoke tools. The service runs the fixed collectors itself, validates every target and query, sanitizes output, and sends only bounded evidence to the model. This intentionally limits prompt-injection impact.

## Status

This repository is an isolated local MVP branch. It is not deployed or connected to alerting. Claude and Slack integration require explicit credentials and an operator-approved network path. The current service and any GitOps manifests must remain disabled until the security checklist in [`docs/security-design.md`](docs/security-design.md) is satisfied.

## Planned request flow

1. Alertmanager sends a bounded webhook over the in-cluster network with a dedicated bearer credential.
2. The service validates the payload, accepts firing alerts from an allowlist, and deduplicates on the Alertmanager fingerprint.
3. Fixed collectors query Prometheus, Loki, the Kubernetes API and Argo CD through read-only endpoints. There is no shell, arbitrary query, or model-callable tool.
4. The service redacts and bounds evidence, reserves the maximum configured cost against a durable daily budget, and asks the configured Claude model for a constrained JSON diagnosis.
5. A Slack bot posts a triage card and a threaded evidence report. The service never changes cluster state or Git.

## Safety defaults

The service is disabled unless `TRIAGE_ENABLED=true`. When enabled, it requires mounted webhook/Claude/Slack credentials, a pinned Claude model version, explicit current token prices and token limits. The hard daily budget ceiling is $5; requests reserve their maximum configured cost before contacting Claude. Budget state and the audit journal use the same persistent state volume.

Collectors use fixed PromQL/LogQL and Kubernetes/Argo API paths; Claude receives no callable tools. The only model operation is evidence synthesis. The generated `nextCommand` is validated against a read-only Kubernetes command allowlist and is never executed by the service.

Alert text and diagnostic output are treated as untrusted. Credentials, common PII and Slack mentions are redacted; evidence and upstream responses are bounded. The service is not safe to deploy with unrestricted internet egress: restrict Anthropic and Slack traffic through a domain-aware egress proxy first. See [`docs/security-design.md`](docs/security-design.md).

The alert allowlist intentionally excludes `GadaMemoryTrendHigh`, `GadaSyntheticMonitorSilent`, `PrometheusVolumeLowSpace`, `HostRootDiskLowSpace`, and `HostRootDiskCritical`. These require dedicated memory-trend, synthetic-monitor, or node/storage evidence collectors; the current app-focused collectors cannot support reliable diagnoses for them.

## Local checks

```powershell
npm test
npm run lint
```

No live credentials or cluster access are needed for unit tests.

## Not included in Level 1

- Kubernetes writes, shell access, `kubectl exec`, secret reads, or automatic remediation.
- GitHub credentials or pull-request creation. A later PR-only integration must use a separate identity and remain unable to merge.
- A production deployment. Alertmanager routing stays disabled until authenticated delivery, egress restrictions, audit retention, budget persistence and the evaluation drills are reviewed.

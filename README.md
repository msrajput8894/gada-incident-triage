# Gada incident triage

Read-only incident investigation service for Gada Electronics. It accepts Alertmanager firing alerts, gathers a bounded evidence snapshot using fixed read-only collectors, asks GitHub Copilot to synthesize that evidence, and posts a Slack triage card and threaded diagnosis.

The model does not receive tool credentials or invoke tools. The service runs the fixed collectors itself, validates every target and query, sanitizes output, and sends only bounded evidence to the model. This intentionally limits prompt-injection impact.

## Status

This repository is an isolated local MVP branch. It is not deployed or connected to alerting. Copilot and Slack integration require explicit credentials and an operator-approved network path. The current service and any GitOps manifests must remain disabled until the security checklist in [`docs/security-design.md`](docs/security-design.md) is satisfied.

## Planned request flow

1. Alertmanager sends a bounded webhook over the in-cluster network with a dedicated bearer credential.
2. The service validates the payload, accepts firing alerts from an allowlist, and deduplicates on the Alertmanager fingerprint.
3. Fixed collectors query Prometheus, Loki, the Kubernetes API and Argo CD through read-only endpoints. There is no shell, arbitrary query, or model-callable tool.
4. The service redacts and bounds evidence, checks Copilot's included quota, reserves one of five daily requests in durable state, and asks Copilot Auto for a constrained JSON diagnosis. It refuses to call Copilot if quota status is unknown, exhausted, or permits overage.
5. A Slack bot posts a triage card and a threaded evidence report. The service never changes cluster state or Git.

## Safety defaults

The service is disabled unless `TRIAGE_ENABLED=true`. When enabled, it requires mounted webhook/Copilot/Slack credentials and an internal `TRIAGE_EGRESS_PROXY_URL`. The Copilot runtime and Slack API client are both forced through that proxy with no direct fallback. The proxy accepts CONNECT only for `api.githubcopilot.com`, `api.individual.githubcopilot.com`, `api.github.com`, and `slack.com`, resolves each destination itself, and rejects private or reserved IP addresses. An unexpected SDK endpoint fails closed and must be reviewed before its host is added. `TRIAGE_ALLOWED_NAMESPACES` defaults to `gada-stage`; widening it requires an explicit allowlist and matching RBAC. Copilot runs with `mode: "empty"`, no tools, and no ambient logged-in identity. The durable UTC daily limit is five model requests; failed attempts count because the provider may already have processed them. Keep Copilot additional paid usage disabled in GitHub settings as a second billing guard. Budget state and the audit journal use the same persistent state volume.

Collectors use fixed PromQL/LogQL and Kubernetes/Argo API paths; Copilot receives no callable tools. The only model operation is evidence synthesis. The generated `nextCommand` is validated against a read-only Kubernetes command allowlist and is never executed by the service.

Alert text and diagnostic output are treated as untrusted. Credentials, common PII and Slack mentions are redacted; evidence and upstream responses are bounded. The service is not safe to deploy without an allowlisting egress proxy: the proxy must allow only verified Copilot SDK hosts and Slack's API host. Copilot runtime data must use ephemeral storage. See [`docs/security-design.md`](docs/security-design.md).

The alert allowlist intentionally excludes `GadaMemoryTrendHigh`, `GadaSyntheticMonitorSilent`, `PrometheusVolumeLowSpace`, `HostRootDiskLowSpace`, and `HostRootDiskCritical`. These require dedicated memory-trend, synthetic-monitor, or node/storage evidence collectors; the current app-focused collectors cannot support reliable diagnoses for them.

## Local checks

```powershell
npm test
npm run lint
```

No live credentials or cluster access are needed for unit tests.

## Not included in Level 1

- Kubernetes writes, shell access, `kubectl exec`, secret reads, or automatic remediation.
- Repository access, GitHub tools, or pull-request creation. The Copilot credential is used only for model authentication and must not have repository access.
- A production deployment. Alertmanager routing stays disabled until authenticated delivery, domain-restricted egress, audit retention, quota guards and the evaluation drills are reviewed.

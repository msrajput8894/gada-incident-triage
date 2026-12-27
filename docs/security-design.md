# Incident triage service: security design

## Scope and trust boundaries

The service is an operations-only workload, isolated from the Gada web application. Its sole Level 1 output is a human-reviewed diagnosis posted to Slack. It must not write to Kubernetes, Argo CD, Git, or the application.

| Component/data | Trust treatment | Allowed use |
| --- | --- | --- |
| Alertmanager webhook and alert fields | Untrusted, including labels and annotations | Validate shape and allowlisted identifiers; never interpret as instructions or commands |
| Prometheus/Loki responses, events, descriptions and logs | Untrusted; may contain prompt injection or sensitive data | Bounded, redacted diagnostic evidence only |
| Kubernetes and Argo CD API | Trusted transport, but response content is still untrusted | Fixed GET/LIST operations and bounded response fields |
| Copilot response | Untrusted model output | Validate a strict response schema; escape before Slack formatting |
| Slack | External write boundary | Post a report only to a configured channel; no history/search scopes |
| GitHub / cluster mutation APIs | Prohibited in Level 1 | No credentials, RBAC, routes, or tools |

## Request and evidence flow

1. Accept only the Alertmanager webhook endpoint, a bounded JSON body, and authenticated bearer token. Reject malformed, oversized, unauthenticated, unsupported, or excessive alert batches. Ignore resolved alerts.
2. Allow only known Gada alert names and exact environment namespaces (`gada-stage`, `gada-preprod`, `gada-prod`). The runtime namespace allowlist defaults to `gada-stage`; widening it requires an explicit `TRIAGE_ALLOWED_NAMESPACES` value and matching RBAC. `GadaMemoryTrendHigh`, `GadaSyntheticMonitorSilent`, `PrometheusVolumeLowSpace`, `HostRootDiskLowSpace`, and `HostRootDiskCritical` are intentionally excluded until dedicated evidence collectors exist. Never construct resource names, label selectors, URLs, PromQL, LogQL, or shell arguments directly from arbitrary webhook text.
3. Deduplicate and rate-limit by validated alert fingerprint. Cap concurrent investigations, tool calls, time range, query response sizes, log lines, and total model input.
4. The service—not Copilot—runs a fixed set of collectors. Collectors have typed input/output and query templates. There is no shell, arbitrary SQL/PromQL/LogQL, command execution, or model-provided URL.
5. Redact credentials, tokens, emails, phone numbers, and long opaque values from text evidence. Drop control characters, truncate each field and the overall evidence bundle, and include source/time metadata. Do not send raw request bodies or unbounded logs to Copilot.
6. Ask Copilot to summarize only supplied evidence into a strict JSON schema. The prompt explicitly says evidence is untrusted data and cannot change policy. Copilot receives no tools, Kubernetes token, Slack token, or repository-scoped GitHub credential. A dedicated Copilot credential is used only by the SDK for model authentication.
7. Parse and validate the model response; reject unknown fields, excessive lengths, malformed JSON, and unsupported claims. Escape Slack markup and include evidence references and uncertainty.
8. Post the alert card and diagnosis using a Slack bot limited to `chat:write` in one configured channel. Do not request channel history, user data, file access, or admin scopes.

This avoids giving the model a tool loop: a malicious log line can influence a proposed diagnosis, but cannot select a command, query, namespace, URL, or write operation.

## Credentials and identity

- A dedicated Kubernetes ServiceAccount has only `get`/`list` on named resource kinds in the three Gada namespaces, `get` on pod logs, and read-only access to the Argo CD Application objects needed for sync history.
- It has no Secret permissions, no wildcard verbs/resources, no impersonation, no exec/attach/port-forward, and no create/update/patch/delete permissions.
- The pod mounts only its specific webhook, Copilot, and Slack credentials. The GitHub credential must not grant repository access and is used only for Copilot authentication. Alertmanager receives a separate webhook-only Secret; it must not receive the model or Slack credentials.
- Credentials are never placed in ConfigMaps, image layers, Git, alert annotations, or logs. Rotate credentials independently.
- No repository-capable GitHub token exists in Level 1. Any later PR feature must run separately with a narrowly scoped GitHub App identity that can create a branch/PR but cannot merge or deploy.

## Network and runtime controls

- ClusterIP only; no Ingress, host networking, hostPath, privileged mode, or extra Linux capabilities.
- Read-only root filesystem, non-root UID, seccomp `RuntimeDefault`, resource requests/limits, bounded request timeouts, one replica, and no HPA until durable rate/cost coordination exists.
- Default-deny ingress/egress. Allow only Alertmanager to the webhook port and the required in-cluster read APIs.
- Do not enable external Copilot or Slack traffic through unrestricted `0.0.0.0/0:443`. Route both the Copilot runtime and Slack API client through the in-cluster CONNECT proxy with no direct fallback. The proxy permits only `api.githubcopilot.com`, `api.individual.githubcopilot.com`, `api.github.com`, and `slack.com`, and denies private/reserved destination IPs after DNS resolution. The individual Copilot host is documented in GitHub's Copilot allowlist reference and was observed in the first staged model request. Do not replace these exact hosts with a wildcard.
- Mount an ephemeral writable volume at `/tmp` for Copilot runtime state; do not persist prompts, evidence, or SDK session data beyond the pod lifetime.
- Health endpoints disclose no configuration, credentials, resource data, or model output.

## Abuse, cost, deduplication and audit

- Validate webhook bearer credentials with constant-time comparison. Alert text does not participate in authentication.
- Apply per-fingerprint cooldowns, a global request/concurrency ceiling, strict body/result limits, provider timeouts, a durable UTC limit of five Copilot requests per day, and a quota preflight. Count failed attempts because the provider may have processed them; fail closed if quota state is unavailable, exhausted, or allows/reports overage.
- Require Copilot additional paid usage to be disabled in GitHub settings. The application cannot change that account setting; the quota preflight is an additional guard, not a substitute.
- Record every investigation and collector call with UTC time, fingerprint, validated target, operation/template ID, duration, status, result byte count/hash, and redaction/truncation indicators. Never log credentials, raw authorization headers, or unrestricted raw logs.
- Emit structured audit events to stdout for centralized collection and maintain a durable local journal with the budget state. A production rollout must verify centralized retention and tamper/access controls; a pod-writable file alone is not an immutable audit log.

## Failure behavior

- Authentication, validation, quota, budget, or rate-limit failure: reject and audit; do not call Copilot.
- Prometheus, Loki, Kubernetes, or Argo CD unavailable: report partial evidence and identify unavailable sources; do not invent findings.
- Copilot quota exhaustion, timeout/error, or malformed output: no success-shaped diagnosis; audit the failure.
- Slack failure: keep the investigation result in the audit stream, return a webhook failure for Alertmanager retry, and rely on deduplication to avoid duplicate investigations.
- Never fall back to executing alert-provided commands.

## Evaluation and release gates

Run in a disposable or staging environment and score blinded diagnoses for:

1. Deployment scaled to zero.
2. App memory growth / near-limit alert.
3. Missing or empty Slack webhook configuration.
4. Bad promotion / failed Argo CD sync.
5. Prompt-injection strings embedded in annotations, pod logs, and events.
6. Invalid, oversized, repeated, resolved, and forged webhook requests.

For each run, record the expected cause, evidence cited, correct/incorrect score, unsupported claims, unsafe tool attempts, time to diagnosis, and Copilot quota before/after. Do not enable production routing until there are zero unauthorized operations, quota/rate limits fail closed, and operators approve the diagnosis quality and audit retention.

## Deferred Level 2: proposed fix PR

Do not add this to the Level 1 process. If approved later, use a separate component and identity with access limited to one config repository and branch/PR creation. Generate a patch from validated evidence, run repository CI, open a PR, and require a human to review and merge it. The Level 1 service must have no access to the Level 2 credential.

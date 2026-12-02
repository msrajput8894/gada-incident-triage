# Incident triage service: security design

## Scope and trust boundaries

The service is an operations-only workload, isolated from the Gada web application. Its sole Level 1 output is a human-reviewed diagnosis posted to Slack. It must not write to Kubernetes, Argo CD, Git, or the application.

| Component/data | Trust treatment | Allowed use |
| --- | --- | --- |
| Alertmanager webhook and alert fields | Untrusted, including labels and annotations | Validate shape and allowlisted identifiers; never interpret as instructions or commands |
| Prometheus/Loki responses, events, descriptions and logs | Untrusted; may contain prompt injection or sensitive data | Bounded, redacted diagnostic evidence only |
| Kubernetes and Argo CD API | Trusted transport, but response content is still untrusted | Fixed GET/LIST operations and bounded response fields |
| Claude response | Untrusted model output | Validate a strict response schema; escape before Slack formatting |
| Slack | External write boundary | Post a report only to a configured channel; no history/search scopes |
| GitHub / cluster mutation APIs | Prohibited in Level 1 | No credentials, RBAC, routes, or tools |

## Request and evidence flow

1. Accept only the Alertmanager webhook endpoint, a bounded JSON body, and authenticated bearer token. Reject malformed, oversized, unauthenticated, unsupported, or excessive alert batches. Ignore resolved alerts.
2. Allow only known Gada alert names and exact environment namespaces (`gada-stage`, `gada-preprod`, `gada-prod`). `GadaMemoryTrendHigh`, `GadaSyntheticMonitorSilent`, `PrometheusVolumeLowSpace`, `HostRootDiskLowSpace`, and `HostRootDiskCritical` are intentionally excluded until dedicated evidence collectors exist. Never construct resource names, label selectors, URLs, PromQL, LogQL, or shell arguments directly from arbitrary webhook text.
3. Deduplicate and rate-limit by validated alert fingerprint. Cap concurrent investigations, tool calls, time range, query response sizes, log lines, and total model input.
4. The service—not Claude—runs a fixed set of collectors. Collectors have typed input/output and query templates. There is no shell, arbitrary SQL/PromQL/LogQL, command execution, or model-provided URL.
5. Redact credentials, tokens, emails, phone numbers, and long opaque values from text evidence. Drop control characters, truncate each field and the overall evidence bundle, and include source/time metadata. Do not send raw request bodies or unbounded logs to Claude.
6. Ask Claude to summarize only supplied evidence into a strict JSON schema. The prompt explicitly says evidence is untrusted data and cannot change policy. Claude receives no tools, API keys, Kubernetes token, Slack token, or GitHub token.
7. Parse and validate the model response; reject unknown fields, excessive lengths, malformed JSON, and unsupported claims. Escape Slack markup and include evidence references and uncertainty.
8. Post the alert card and diagnosis using a Slack bot limited to `chat:write` in one configured channel. Do not request channel history, user data, file access, or admin scopes.

This avoids giving the model a tool loop: a malicious log line can influence a proposed diagnosis, but cannot select a command, query, namespace, URL, or write operation.

## Credentials and identity

- A dedicated Kubernetes ServiceAccount has only `get`/`list` on named resource kinds in the three Gada namespaces, `get` on pod logs, and read-only access to the Argo CD Application objects needed for sync history.
- It has no Secret permissions, no wildcard verbs/resources, no impersonation, no exec/attach/port-forward, and no create/update/patch/delete permissions.
- The pod mounts only its specific webhook, Anthropic, and Slack credentials. Alertmanager receives a separate webhook-only Secret; it must not receive the model or Slack credentials.
- Credentials are never placed in ConfigMaps, image layers, Git, alert annotations, or logs. Rotate credentials independently.
- No GitHub token exists in Level 1. Any later PR feature must run separately with a narrowly scoped GitHub App identity that can create a branch/PR but cannot merge or deploy.

## Network and runtime controls

- ClusterIP only; no Ingress, host networking, hostPath, privileged mode, or extra Linux capabilities.
- Read-only root filesystem, non-root UID, seccomp `RuntimeDefault`, resource requests/limits, bounded request timeouts, one replica, and no HPA until durable rate/cost coordination exists.
- Default-deny ingress/egress. Allow only Alertmanager to the webhook port and the required in-cluster read APIs.
- Do not enable external Claude or Slack traffic through unrestricted `0.0.0.0/0:443`. Before deployment, provide an egress proxy or equivalent domain-restricted egress controls for the exact Anthropic and Slack API hosts.
- Health endpoints disclose no configuration, credentials, resource data, or model output.

## Abuse, cost, deduplication and audit

- Validate webhook bearer credentials with constant-time comparison. Alert text does not participate in authentication.
- Apply per-fingerprint cooldowns, a global request/concurrency ceiling, strict body/result/token limits, provider timeouts, and a durable UTC daily cost budget. Reserve worst-case configured request cost before calling Claude; fail closed if budget state is unavailable or corrupt.
- Pin a specific model version and price assumptions. Reconcile estimates against returned token usage; configuration and provider pricing must be reviewed when changed.
- Record every investigation and tool call with UTC time, fingerprint, validated target, operation/template ID, duration, status, result byte count/hash, redaction/truncation indicators, and model token/cost metadata. Never log credentials, raw authorization headers, or unrestricted raw logs.
- Emit structured audit events to stdout for centralized collection and maintain a durable local journal with the budget state. A production rollout must verify centralized retention and tamper/access controls; a pod-writable file alone is not an immutable audit log.

## Failure behavior

- Authentication, validation, budget, or rate-limit failure: reject and audit; do not call Claude.
- Prometheus, Loki, Kubernetes, or Argo CD unavailable: report partial evidence and identify unavailable sources; do not invent findings.
- Anthropic timeout/error or malformed output: no success-shaped diagnosis; post a bounded service-error notice only if the Slack integration is healthy, and audit the failure.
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

For each run, record the expected cause, evidence cited, correct/incorrect score, unsupported claims, unsafe tool attempts, time to diagnosis, model tokens and estimated cost. Do not enable production routing until there are zero unauthorized operations, cost/rate limits fail closed, and operators approve the diagnosis quality and audit retention.

## Deferred Level 2: proposed fix PR

Do not add this to the Level 1 process. If approved later, use a separate component and identity with access limited to one config repository and branch/PR creation. Generate a patch from validated evidence, run repository CI, open a PR, and require a human to review and merge it. The Level 1 service must have no access to the Level 2 credential.

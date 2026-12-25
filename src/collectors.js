'use strict';

const fs = require('node:fs/promises');
const { hash, recordAudit } = require('./audit');
const { DEFAULT_ALLOWED_NAMESPACES } = require('./alerts');

const MAX_RESPONSE_BYTES = 64_000;
const MAX_LOG_PODS = 3;
const PROM_QUERIES = Object.freeze({
  appHealth: (namespace) => `up{namespace="${namespace}",pod=~"gada-app.*"}`,
  appReadiness: (namespace) => `kube_pod_status_ready{namespace="${namespace}",pod=~"gada-app.*",condition="true"}`,
  httpErrors: (namespace) => `sum(rate(http_request_duration_seconds_count{namespace="${namespace}",status_code=~"5.."}[5m]))`,
  requestLatency: (namespace) => `histogram_quantile(0.95,sum by (le)(rate(http_request_duration_seconds_bucket{namespace="${namespace}"}[5m])))`,
});

async function readJson(response, maxBytes = MAX_RESPONSE_BYTES) {
  if (!response.ok) throw new Error(`Upstream returned HTTP ${response.status}`);
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new Error('Upstream response exceeded size limit');
    }
    chunks.push(value);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Upstream response was invalid JSON');
  }
}

async function readText(response, maxBytes = 16_000) {
  if (!response.ok) throw new Error(`Upstream returned HTTP ${response.status}`);
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new Error('Upstream response exceeded size limit');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function createCollectors({
  prometheusUrl,
  lokiUrl,
  allowedNamespaces = DEFAULT_ALLOWED_NAMESPACES,
  kubernetesUrl = 'https://kubernetes.default.svc',
  serviceAccountTokenPath = '/var/run/secrets/kubernetes.io/serviceaccount/token',
  fetchImpl = fetch,
  audit = recordAudit,
  now = () => Date.now(),
}) {
  function assertNamespace(namespace) {
    if (!allowedNamespaces.has(namespace)) throw new TypeError('Namespace is not allowed');
  }

  async function tool(alert, toolName, target, operation) {
    const started = now();
    try {
      const result = await operation();
      audit('tool_call', {
        fingerprint: alert.fingerprint,
        namespace: alert.namespace,
        tool: toolName,
        target,
        status: 'success',
        durationMs: now() - started,
        resultBytes: Buffer.byteLength(JSON.stringify(result)),
        resultSha256: hash(result),
      });
      return result;
    } catch (error) {
      audit('tool_call', {
        fingerprint: alert.fingerprint,
        namespace: alert.namespace,
        tool: toolName,
        target,
        status: 'error',
        durationMs: now() - started,
        error: error.name,
      });
      return { unavailable: true };
    }
  }

  async function prometheus(alert, queryId) {
    assertNamespace(alert.namespace);
    const queryFactory = PROM_QUERIES[queryId];
    if (!queryFactory) throw new TypeError('Prometheus query is not allowlisted');
    const query = queryFactory(alert.namespace);
    const url = new URL('/api/v1/query', prometheusUrl);
    url.searchParams.set('query', query);
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(5_000) });
    const body = await readJson(response);
    if (body.status !== 'success') throw new Error('Prometheus query failed');
    return (body.data?.result || []).slice(0, 20).map((row) => ({
      metric: row.metric,
      value: row.value,
    }));
  }

  async function loki(alert) {
    assertNamespace(alert.namespace);
    const url = new URL('/loki/api/v1/query_range', lokiUrl);
    url.searchParams.set('query', `{namespace="${alert.namespace}",app="gada-app"} |= "error"`);
    url.searchParams.set('start', String(Math.floor((now() - 10 * 60_000) / 1000) * 1_000_000_000));
    url.searchParams.set('end', String(now() * 1_000_000));
    url.searchParams.set('limit', '20');
    url.searchParams.set('direction', 'backward');
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(5_000) });
    const body = await readJson(response);
    if (body.status !== 'success') throw new Error('Loki query failed');
    return (body.data?.result || []).flatMap((stream) => stream.values || [])
      .slice(0, 20).map(([timestamp, line]) => `${timestamp} ${line}`);
  }

  async function kubernetes(alert) {
    assertNamespace(alert.namespace);
    const token = (await fs.readFile(serviceAccountTokenPath, 'utf8')).trim();
    if (!token) throw new Error('Kubernetes service account token is empty');
    const headers = { authorization: `Bearer ${token}` };
    const fetchResource = async (target, resourcePath) => tool(alert, 'kubernetes', target, async () => {
      const response = await fetchImpl(
        new URL(resourcePath, kubernetesUrl),
        { headers, signal: AbortSignal.timeout(5_000) },
      );
      return readJson(response);
    });
    const namespacePath = `/api/v1/namespaces/${alert.namespace}`;
    const [podList, eventList] = await Promise.all([
      fetchResource('listAppPods', `${namespacePath}/pods?labelSelector=app%3Dgada-app&limit=50`),
      fetchResource('listNamespaceEvents', `${namespacePath}/events?limit=50`),
    ]);
    const pods = (podList.items || []).slice(0, 20).map((pod) => ({
      name: pod.metadata?.name,
      phase: pod.status?.phase,
      conditions: (pod.status?.conditions || []).map(({ type, status, reason }) => ({ type, status, reason })),
      containers: (pod.status?.containerStatuses || []).map(({ name, restartCount, state, lastState }) => ({
        name,
        restartCount,
        state: state?.waiting ? { waiting: state.waiting.reason } : state?.terminated ? { terminated: state.terminated.reason } : 'running',
        lastState: lastState?.terminated ? { terminated: lastState.terminated.reason } : undefined,
      })),
    }));
    const appPodNames = new Set(pods.map((pod) => pod.name));
    const events = (eventList.items || [])
      .filter((event) => event.involvedObject?.kind === 'Pod' && appPodNames.has(event.involvedObject.name))
      .slice(-20)
      .map((event) => ({
      reason: event.reason,
      type: event.type,
      message: event.message,
      involvedObject: event.involvedObject?.name,
      lastTimestamp: event.lastTimestamp || event.eventTime,
      }));
    const logs = await Promise.all(pods.slice(0, MAX_LOG_PODS).map(async (pod) => {
      if (!/^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(pod.name || '')) return [];
      const readPodLogs = async (previous = false) => {
        const query = new URLSearchParams({ tailLines: '60', timestamps: 'true' });
        if (previous) query.set('previous', 'true');
        const target = `${previous ? 'readPreviousPodLogs' : 'readPodLogs'}:${pod.name}`;
        const text = await tool(alert, 'kubernetes', target, async () => {
          const path = `${namespacePath}/pods/${encodeURIComponent(pod.name)}/log?${query}`;
          const response = await fetchImpl(new URL(path, kubernetesUrl), {
            headers,
            signal: AbortSignal.timeout(5_000),
          });
          return readText(response);
        });
        if (typeof text !== 'string') return undefined;
        const label = previous ? ' (previous container)' : '';
        return `${pod.name}${label}\n${text.split(/\r?\n/).slice(-60).join('\n')}`;
      };
      const requests = [readPodLogs()];
      if (pod.containers.some((container) => container.restartCount > 0)) {
        requests.push(readPodLogs(true));
      }
      return Promise.all(requests);
    }));
    return {
      pods: podList.unavailable ? [] : pods,
      events: eventList.unavailable ? [] : events,
      logs: logs.flat().filter((log) => typeof log === 'string'),
    };
  }

  async function argo(alert) {
    assertNamespace(alert.namespace);
    const token = (await fs.readFile(serviceAccountTokenPath, 'utf8')).trim();
    if (!token) throw new Error('Kubernetes service account token is empty');
    const url = new URL(`/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/${alert.namespace}`, kubernetesUrl);
    const body = await readJson(await fetchImpl(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    }));
    return {
      application: body.metadata?.name,
      sync: body.status?.sync,
      health: body.status?.health,
      history: (body.status?.history || []).slice(-5).map((item) => ({
        revision: item.revision,
        deployedAt: item.deployedAt,
        id: item.id,
      })),
    };
  }

  async function gather(alert) {
    const [health, readiness, errors, latency, logs, cluster, deployment] = await Promise.all([
      tool(alert, 'prometheus', 'appHealth', () => prometheus(alert, 'appHealth')),
      tool(alert, 'prometheus', 'appReadiness', () => prometheus(alert, 'appReadiness')),
      tool(alert, 'prometheus', 'httpErrors', () => prometheus(alert, 'httpErrors')),
      tool(alert, 'prometheus', 'requestLatency', () => prometheus(alert, 'requestLatency')),
      tool(alert, 'loki', 'recentAppErrors', () => loki(alert)),
      kubernetes(alert),
      tool(alert, 'argocd', 'applicationHistory', () => argo(alert)),
    ]);
    const clusterData = cluster.unavailable ? { unavailable: true } : cluster;
    return {
      prometheus: [
        { query: 'appHealth', result: health },
        { query: 'appReadiness', result: readiness },
        { query: 'httpErrors', result: errors },
        { query: 'requestLatency', result: latency },
      ],
      loki: logs.unavailable ? [{ unavailable: true }] : logs,
      kubernetes: clusterData,
      argo: deployment,
    };
  }

  return { gather };
}

module.exports = { MAX_RESPONSE_BYTES, PROM_QUERIES, createCollectors, readJson, readText };

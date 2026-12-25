'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

class StateStore {
  constructor(filePath, maxDailyRequests) {
    this.filePath = filePath;
    this.maxDailyRequests = maxDailyRequests;
    this.queue = Promise.resolve();
  }

  exclusive(operation) {
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => {});
    return result;
  }

  async read() {
    try {
      const state = JSON.parse(await fs.readFile(this.filePath, 'utf8'));
      if (!state || typeof state !== 'object'
        || typeof state.day !== 'string'
        || !Number.isInteger(state.requestsToday)
        || state.requestsToday < 0
        || !state.alerts || typeof state.alerts !== 'object' || Array.isArray(state.alerts)
      ) {
        throw new Error('state schema is invalid');
      }
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') {
        return {
          day: new Date().toISOString().slice(0, 10),
          requestsToday: 0,
          alerts: {},
        };
      }
      throw new Error('Triage state unavailable or invalid; refusing investigation');
    }
  }

  async write(state) {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tempPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const handle = await fs.open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(state));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tempPath, this.filePath);
  }

  async updateDay(state, now) {
    const day = new Date(now).toISOString().slice(0, 10);
    if (state.day !== day) {
      state.day = day;
      state.requestsToday = 0;
    }
  }

  claim(fingerprint, { now = Date.now(), cooldownMs = 15 * 60_000, leaseMs = 10 * 60_000 } = {}) {
    return this.exclusive(async () => {
      const state = await this.read();
      await this.updateDay(state, now);
      const previous = state.alerts[fingerprint];
      if (previous?.status === 'processing' && previous.leaseUntil > now) return false;
      if (previous?.status === 'complete' && now - previous.lastStarted < cooldownMs) return false;
      if (previous?.status === 'failed' && previous.retryAfter > now) return false;
      for (const [key, value] of Object.entries(state.alerts)) {
        if (now - value.lastStarted > 24 * 60 * 60_000) delete state.alerts[key];
      }
      if (Object.keys(state.alerts).length >= 1_000 && !state.alerts[fingerprint]) {
        throw new Error('Alert deduplication state limit reached');
      }
      state.alerts[fingerprint] = {
        status: 'processing',
        lastStarted: now,
        leaseUntil: now + leaseMs,
        retryAfter: 0,
      };
      await this.write(state);
      return true;
    });
  }

  finish(fingerprint, { success, now = Date.now(), retryDelayMs = 30_000 }) {
    return this.exclusive(async () => {
      const state = await this.read();
      const alert = state.alerts[fingerprint];
      if (!alert || alert.status !== 'processing') throw new Error('No active investigation claim');
      alert.status = success ? 'complete' : 'failed';
      alert.leaseUntil = 0;
      alert.retryAfter = success ? 0 : now + retryDelayMs;
      await this.write(state);
    });
  }

  reserveModelRequest(now = Date.now()) {
    return this.exclusive(async () => {
      const state = await this.read();
      await this.updateDay(state, now);
      if (!Number.isInteger(this.maxDailyRequests) || this.maxDailyRequests < 1) {
        throw new Error('Invalid daily Copilot request limit');
      }
      if (state.requestsToday >= this.maxDailyRequests) {
        throw new Error('Daily Copilot request limit reached');
      }
      state.requestsToday += 1;
      await this.write(state);
      return state.requestsToday;
    });
  }
}

module.exports = { StateStore };

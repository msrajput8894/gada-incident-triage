'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

class StateStore {
  constructor(filePath, dailyCostCapUsd) {
    this.filePath = filePath;
    this.dailyCostCapUsd = dailyCostCapUsd;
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
        || !Number.isFinite(state.spentUsd)
        || state.spentUsd < 0
        || !Number.isFinite(state.reservedUsd)
        || state.reservedUsd < 0
        || !state.alerts || typeof state.alerts !== 'object' || Array.isArray(state.alerts)
        || !state.reservations || typeof state.reservations !== 'object' || Array.isArray(state.reservations)) {
        throw new Error('state schema is invalid');
      }
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') {
        return {
          day: new Date().toISOString().slice(0, 10),
          spentUsd: 0,
          reservedUsd: 0,
          alerts: {},
          reservations: {},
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
      state.spentUsd = 0;
      state.reservedUsd = 0;
      state.reservations = {};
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

  reserveCost(maxCostUsd, now = Date.now()) {
    return this.exclusive(async () => {
      const state = await this.read();
      await this.updateDay(state, now);
      const amount = Number(maxCostUsd);
      if (!Number.isFinite(amount) || amount <= 0) throw new Error('Invalid cost reservation');
      if (state.spentUsd + state.reservedUsd + amount > this.dailyCostCapUsd) {
        throw new Error('Daily triage cost limit reached');
      }
      const id = randomUUID();
      state.reservations[id] = amount;
      state.reservedUsd += amount;
      await this.write(state);
      return id;
    });
  }

  settleCost(id, actualCostUsd, now = Date.now()) {
    return this.exclusive(async () => {
      const state = await this.read();
      await this.updateDay(state, now);
      const reserved = state.reservations[id];
      if (!Number.isFinite(reserved)) throw new Error('Cost reservation not found');
      const actual = Number(actualCostUsd);
      if (!Number.isFinite(actual) || actual < 0) throw new Error('Invalid actual model cost');
      state.reservedUsd = Math.max(0, state.reservedUsd - reserved);
      state.spentUsd += actual;
      delete state.reservations[id];
      await this.write(state);
    });
  }

  releaseCost(id, now = Date.now()) {
    return this.exclusive(async () => {
      const state = await this.read();
      await this.updateDay(state, now);
      const reserved = state.reservations[id];
      if (!Number.isFinite(reserved)) return;
      state.reservedUsd = Math.max(0, state.reservedUsd - reserved);
      delete state.reservations[id];
      await this.write(state);
    });
  }
}

module.exports = { StateStore };

import { open, readFile, rename, unlink, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicJSON } from './settings.mjs';
import { attemptHistoryLimit } from './attempt-history.mjs';

const transactions = new Map();
const waiting = new Map();
const unchanged = Symbol('unchanged');
const empty = () => ({ active: [], queue: [], cooldownUntil: 0, attempts: 0 });

function alive(pid) {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function wakeHead(state) {
  if (Date.now() < state.cooldownUntil) return;
  const waiter = waiting.get(state.queue[0]?.token);
  if (waiter) {
    waiter.notified = true;
    waiter.wake?.();
  }
}

async function waitForSlot(waiter, timeout, signal) {
  const { promise, resolve } = Promise.withResolvers();
  const timer = setTimeout(resolve, timeout);
  waiter.wake = resolve;
  signal.addEventListener('abort', resolve);
  try { await promise; }
  finally {
    clearTimeout(timer);
    waiter.wake = undefined;
    signal.removeEventListener('abort', resolve);
  }
}

// Retiring hosts share scheduling state and bounded response-structure records.
export class Scheduler {
  constructor(settings) {
    this.settings = settings;
    this.file = join(settings.directory, 'scheduler.json');
    this.lock = join(settings.directory, 'scheduler.lock');
  }

  async readState() {
    let state;
    try { state = JSON.parse(await readFile(this.file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return empty(); }
    state.active = state.active.filter(entry => alive(entry.pid));
    state.queue = state.queue.filter(entry => entry.deadline > Date.now() && alive(entry.pid));
    return state;
  }

  async transaction(fn, signal) {
    signal?.throwIfAborted();
    const queue = transactions.get(this.lock) ?? new Set();
    if (transactions.has(this.lock)) {
      const { promise, resolve, reject } = Promise.withResolvers();
      const cancel = () => { queue.delete(resolve); reject(signal.reason); };
      queue.add(resolve);
      signal?.addEventListener('abort', cancel);
      try { await promise; }
      finally { signal?.removeEventListener('abort', cancel); }
    } else transactions.set(this.lock, queue);
    try {
      return await this.fileTransaction(fn, signal);
    } finally {
      const next = queue.values().next().value;
      if (next) { queue.delete(next); next(); }
      else transactions.delete(this.lock);
    }
  }

  async fileTransaction(fn, signal) {
    for (;;) {
      signal?.throwIfAborted();
      let handle;
      try { handle = await open(this.lock, 'wx', 0o600); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        try {
          const owner = Number(await readFile(this.lock, 'utf8'));
          const age = Date.now() - (await stat(this.lock)).mtimeMs;
          if ((owner && !alive(owner)) || (!owner && age > 10000)) await unlink(this.lock);
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
        await delay(20, undefined, { signal });
        continue;
      }
      try {
        const [state] = await Promise.all([this.readState(), handle.writeFile(String(process.pid))]);
        const result = await fn(state);
        if (result === unchanged) return;
        try { await atomicJSON(this.file, state); }
        catch (error) {
          if (process.platform !== 'win32' || error.code !== 'EPERM' || error.syscall !== 'rename' || error.dest !== this.file) throw error;
          await delay(10);
          await rename(error.path, this.file);
        }
        return result;
      } finally {
        await handle.close();
        await unlink(this.lock);
      }
    }
  }

  async acquire(signal, deadline) {
    const token = randomUUID();
    let granted = false;
    let waiter;
    let nextCheck = 0;
    const isHeadAndCooledDown = state => {
      const now = Date.now();
      nextCheck = state.cooldownUntil > now ? state.cooldownUntil : now + 75;
      return state.queue[0]?.token === token && now >= state.cooldownUntil;
    };
    try {
      for (;;) {
        signal.throwIfAborted();
        const now = Date.now();
        if (now >= deadline) return null;
        if (waiter) {
          const timeout = Math.min(deadline, nextCheck) - now;
          if (!waiter.notified && timeout > 0) await waitForSlot(waiter, timeout, signal);
          signal.throwIfAborted();
          if (Date.now() >= deadline) return null;
          if (!waiter.notified) {
            const state = await this.readState();
            if (!isHeadAndCooledDown(state) || state.active.length >= (await this.settings.read()).maxConcurrency) continue;
          }
          waiter.notified = false;
        }
        granted = await this.transaction(async state => {
          signal.throwIfAborted();
          if (Date.now() >= deadline) return unchanged;
          const pending = waiter ? unchanged : false;
          if (!waiter) state.queue.push({ token, pid: process.pid, deadline });
          if (!isHeadAndCooledDown(state)) return pending;
          const limit = (await this.settings.read()).maxConcurrency;
          signal.throwIfAborted();
          if (Date.now() >= deadline || state.active.length >= limit) return pending;
          state.queue.shift();
          state.active.push({ token, pid: process.pid });
          state.attempts++;
          if (state.active.length < limit) wakeHead(state);
          return true;
        }, signal);
        if (granted) return async record => this.transaction(state => {
          state.active = state.active.filter(x => x.token !== token);
          if (record) state.recent = [record, ...(state.recent || [])].slice(0, attemptHistoryLimit);
          wakeHead(state);
        });
        if (!waiter) {
          waiter = { notified: false };
          waiting.set(token, waiter);
        }
      }
    } finally {
      waiting.delete(token);
      if (waiter && !granted) await this.transaction(state => {
        state.queue = state.queue.filter(x => x.token !== token);
        wakeHead(state);
      });
    }
  }

  cooldown(until) {
    return this.transaction(state => {
      state.cooldownUntil = Math.max(state.cooldownUntil, until);
      return state.cooldownUntil;
    });
  }
  finishRetry(requestId, { attempt, startedAt }) {
    return this.transaction(state => {
      const previous = state.recent?.find(record => record.requestId === requestId && record.attempt === attempt);
      if (!previous) return;
      if (startedAt === undefined) previous.retrySkipped = true;
      else previous.retryStartedAt = startedAt;
    });
  }
  async snapshot() {
    const state = await this.readState();
    return { active: state.active.length, queued: state.queue.length, cooldownUntil: state.cooldownUntil, attempts: state.attempts, recentAttempts: state.recent ?? [] };
  }
}

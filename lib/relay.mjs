import { classify, retryAfter } from './classify.mjs';
import { knownReason } from './attempt-history.mjs';
import { policy as defaults } from './settings.mjs';
import { openStream, readStream, streamFailure } from './stream.mjs';
import manifest from '../package.json' with { type: 'json' };

function capture(response, body, attempts) {
  const headers = new Headers(response.headers);
  for (const name of ['content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive']) headers.delete(name);
  headers.set('x-qiandao-attempts', String(attempts));
  return { status: response.status, headers: [...headers], body };
}
const restore = result => new Response([204, 205, 304].includes(result.status) ? null : result.body, { status: result.status, headers: result.headers });
const localError = (status, code, message) => ({ status, headers: [['content-type', 'application/json']], body: Buffer.from(JSON.stringify({ error: { type: code, code, message } })) });
const alreadyDelivered = () => localError(409, 'qiandao_request_delivered', '此请求已交付，未再次发送到千刀。');

export class Relay {
  constructor(scheduler, { fetchUpstream = fetch, policy = {} } = {}) {
    this.scheduler = scheduler;
    this.fetch = fetchUpstream;
    this.policy = { ...defaults, ...policy };
    this.turns = new Map();
    this.recent = [];
  }

  async send(request, tag) {
    const now = Date.now();
    const existing = tag && this.turns.get(tag.id);
    if (existing && existing.expires > now) {
      const result = await existing.result;
      return restore(!result || result.singleDelivery ? alreadyDelivered() : result);
    }
    if (tag && tag.attempt !== 1) return restore(localError(409, 'qiandao_request_closed', '此请求的插件上下文已结束，未再次发送到千刀。'));
    const state = { id: tag?.id, started: now, deadline: now + this.policy.budgetMs, used: 0, reason: '' };
    const delivery = Promise.withResolvers();
    if (tag) this.turns.set(tag.id, { expires: Infinity, result: delivery.promise });
    if (request.stream) {
      const consumer = new AbortController();
      request = { ...request, signal: AbortSignal.any([request.signal, consumer.signal]) };
      state.open = (response, summary) => {
        const { readable, writer } = openStream(request.signal, consumer);
        const meta = capture(response, null, state.used);
        state.live = { writer, summary, meta };
        delivery.resolve({ ...meta, body: readable, singleDelivery: true });
        return writer;
      };
    }
    this.run(request, state, tag ? this.policy.maxAttempts : 1).finally(async () => {
      if (state.pendingRetry) await this.scheduler.finishRetry(state.id, state.pendingRetry);
    }).catch(error => {
      if (request.signal.aborted) return localError(499, 'request_cancelled', '客户端已取消请求。');
      if (state.live) return streamFailure(state.live, { reason: '网关处理失败' });
      return localError(502, 'qiandao_gateway_error', error.message);
    }).then(result => {
      this.finish(state, request.signal, result);
      delivery.resolve(result);
    }, delivery.reject);
    return restore(await delivery.promise);
  }

  expireTurns() {
    const now = Date.now();
    let next = Infinity;
    for (const [id, turn] of this.turns) {
      if (turn.expires <= now) this.turns.delete(id);
      else next = Math.min(next, turn.expires);
    }
    this.cleanup = Number.isFinite(next) ? setTimeout(() => this.expireTurns(), next - now).unref() : undefined;
  }

  finish(state, signal, result) {
    const time = Date.now();
    const phase = signal.aborted ? '已取消' : result.incomplete ? '未完成' : (result.status >= 300 || result.terminal ? '已失败' : '已完成');
    this.recent.unshift({ time, attempts: state.used, phase, reason: knownReason(state.reason), ms: time - state.started });
    this.recent.length = Math.min(this.recent.length, 20);
    const writer = state.live?.writer;
    if (state.id !== undefined) {
      // Successful deliveries need only a tombstone. Keep terminal errors for repeated host calls.
      const replay = result.terminal || (!writer && result.status >= 400);
      this.turns.set(state.id, { expires: time + 600000, result: replay ? result : undefined });
      this.cleanup ??= setTimeout(() => this.expireTurns(), 600000).unref();
    }
    if (writer && !signal.aborted) writer.write(result.body).then(() => writer.close()).catch(() => {});
  }

  async run(request, state, maxAttempts) {
    const bytes = request.body instanceof ReadableStream ? await request.arrayBuffer() : request.body;
    const expectsAnswer = new URL(request.url).pathname.endsWith('/responses');
    let lastWas429 = false;
    let earlyRetryAfterUsed = false;
    while (state.used < maxAttempts && Date.now() < state.deadline) {
      request.signal.throwIfAborted();
      const release = await this.scheduler.acquire(request.signal, state.deadline);
      if (!release) break;
      if (Date.now() >= state.deadline) { await release(); break; }
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(), this.policy.upstreamTimeoutMs);
      let assessment, status, startedAt, after = 0;
      try {
        request.signal.throwIfAborted();
        state.used++;
        const signal = AbortSignal.any([request.signal, timeout.signal]);
        startedAt = Date.now();
        if (state.pendingRetry) state.pendingRetry.startedAt = startedAt;
        const response = await this.fetch(new Request(request.url, { method: request.method, headers: request.headers, body: bytes, signal, redirect: 'manual' }));
        status = response.status;
        const contentType = response.headers.get('content-type') || '';
        const streaming = state.open && expectsAnswer && response.ok && response.body && /text\/event-stream/i.test(contentType);
        const { body, events } = streaming ? await readStream(response, signal, state.open) : { body: Buffer.from(await response.arrayBuffer()) };
        assessment = classify(status, contentType, body, expectsAnswer, events);
        state.reason = assessment.reason;
        if (state.live && assessment.retry) return streamFailure(state.live, assessment);
        if (!assessment.retry) {
          const output = assessment.deliveryBody ?? body;
          const result = capture(response, typeof output === 'string' ? Buffer.from(output) : output, state.used);
          result.terminal = assessment.terminal;
          result.incomplete = assessment.incomplete;
          result.singleDelivery = assessment.singleDelivery;
          return result;
        }
        lastWas429 = status === 429 || assessment.errorCode === '429';
        after = retryAfter(response.headers.get('retry-after'));
      } catch (error) {
        request.signal.throwIfAborted();
        const timedOut = timeout.signal.aborted || error.name === 'TimeoutError';
        state.reason = timedOut ? '上游超时' : '连接或响应读取中断';
        lastWas429 = false;
        assessment = { retry: true, rate: false, reason: !timedOut && status === undefined ? '连接失败' : state.reason };
        if (state.live) return streamFailure(state.live, assessment);
      } finally {
        clearTimeout(timer);
        const record = assessment && {
          time: Date.now(), startedAt, version: manifest.version, pid: process.pid, requestId: state.id,
          attempt: state.used, status, errorCode: assessment.errorCode, retry: assessment.retry,
          terminal: assessment.terminal, reason: knownReason(assessment.reason), response: assessment.response, retryDelayMs: null,
        };
        if (record) state.pendingRetry = null;
        try {
          if (assessment && !request.signal.aborted && assessment.retry !== false) {
            const delays = assessment.rate ? this.policy.rateDelays : this.policy.errorDelays;
            let wait = Math.max(delays[Math.min(state.used - 1, delays.length - 1)], after);
            if (after > 30000 && !earlyRetryAfterUsed && state.used < maxAttempts && Date.now() + 30000 < state.deadline) {
              wait = 30000;
              earlyRetryAfterUsed = true;
            }
            const decisionAt = Date.now();
            const sharedUntil = await this.scheduler.cooldown(decisionAt + wait);
            if (state.used < maxAttempts && sharedUntil < state.deadline && !request.signal.aborted) {
              record.retryDelayMs = Math.max(0, sharedUntil - decisionAt);
              state.pendingRetry = { attempt: state.used };
            }
          }
        } finally { await release(record); }
      }
    }
    const status = lastWas429 ? 429 : Date.now() >= state.deadline ? 504 : 502;
    const out = localError(status, 'upstream_unavailable', `千刀请求在 ${state.used} 次尝试后未恢复：${state.reason || '等待名额超过期限'}。`);
    out.headers.push(['x-qiandao-attempts', String(state.used)]);
    out.headers.push(['x-magpie-sign-in', 'kept']);
    const remaining = (await this.scheduler.snapshot()).cooldownUntil - Date.now();
    if (remaining > 0) out.headers.push(['retry-after', String(Math.ceil(remaining / 1000))]);
    return out;
  }
}

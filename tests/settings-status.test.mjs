import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';

test('the open error tab keeps old rows, marks a disconnected service and resumes live updates', async () => {
  const html = await readFile(new URL('../ui/settings.html', import.meta.url), 'utf8');
  const nodes = new Map(), timers = new Map();
  function element() {
    return { children: [], textContent: '', hidden: false, queries: new Map(),
      append(...children) { this.children.push(...children); }, replaceChildren(...children) { this.children = children; },
      querySelector(selector) { if (!this.queries.has(selector)) this.queries.set(selector, element()); return this.queries.get(selector); },
      querySelectorAll() { return []; },
    };
  }
  for (const match of html.matchAll(/<[^<>]*\bid="([\w-]+)"[^<>]*>/g)) nodes.set(match[1], { ...element(), hidden: /\bhidden\b/.test(match[0]) });
  const get = id => nodes.get(id);
  const tabs = ['connectionTab', 'errorsTab'].map((id, index) => Object.assign(get(id), {
    setAttribute() {}, getAttribute: () => index ? 'errorsPanel' : 'connectionPanel',
  }));
  get('viewTabs').querySelectorAll = () => tabs;
  const row = { time: 1000, status: 429, attempt: 1, category: 'rate', message: '限流', retryDelayMs: 3000, retrySkipped: true };
  let online = false, fetches = 0, visibilityChanged;
  const state = { settings: { baseURL: 'https://example.invalid/v1', models: [], maxConcurrency: 1 }, scheduler: { active: 1, queued: 0, cooldownUntil: Date.now() + 90000 }, recent: [],
    upstreamHistory: { attempts: 0, errors: [], limit: 100 }, retryPolicy: { maxAttempts: 7, rateDelays: [3000], errorDelays: [750] } };
  const document = { getElementById: get, createElement: element, hidden: false,
    addEventListener(type, handler) { if (type === 'visibilitychange') visibilityChanged = handler; },
  };
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], { document,
    URL, location: { href: 'http://127.0.0.1/' }, AbortSignal,
    setInterval(fn, ms) { timers.set(ms, fn); return ms; }, clearInterval(ms) { timers.delete(ms); },
    fetch: async () => { fetches++; if (!online) throw new Error('offline'); return { ok: true, json: async () => state }; },
  });
  await tick();
  assert.match(get('logEmpty').textContent, /读不到/);
  assert.match(get('sampleSize').textContent, /未读取/);
  online = true; await timers.get(2000)();
  assert.equal(get('errorRate').textContent, '—');
  assert.equal(get('logEmpty').hidden, false);
  assert.match(get('logEmpty').textContent, /还没有上游尝试/);
  state.upstreamHistory.attempts = 3;
  state.recent = [{ time: 500, phase: '已完成', attempts: 1, ms: 18 }];
  await timers.get(2000)();
  assert.equal(get('errorRate').textContent, '0%');
  const history = get('history').querySelector('tbody');
  const firstRow = history.children[0];
  assert.equal(firstRow.children.at(-1).textContent, '18 毫秒');
  get('maxConcurrency').value = 5;
  state.settings.maxConcurrency = 2;
  state.upstreamHistory.errors = [row];
  await timers.get(2000)();
  assert.equal(get('errorRate').textContent, '33.3%');
  assert.equal(get('savedLimit').textContent, 2);
  assert.equal(get('occupancy').max, 2);
  assert.equal(get('maxConcurrency').value, 5);
  assert.equal(history.children[0], firstRow);
  assert.equal(get('upstreamErrors').querySelector('tbody').children.length, 0);
  get('errorsTab').onclick();
  assert.equal(get('errorsPanel').hidden, false);
  const timing = get('upstreamErrors').querySelector('tbody').children[0].children.at(-1);
  assert.match(timing.textContent, /实际未重试/);
  assert.match(timing.children[0].textContent, /最早 3 秒/);
  const previous = get('upstreamSummary').textContent;
  online = false; await timers.get(2000)();
  assert.equal(get('upstreamSummary').textContent, previous);
  assert.equal(get('connectionWarning').hidden, false);
  assert.match(get('connectionWarning').textContent, /上次/);
  timers.get(1000)(); assert.equal(get('cooldown').textContent, '未知');
  assert.match(get('connectionState').textContent, /连接中断/);
  online = true; await timers.get(2000)();
  assert.equal(get('connectionWarning').hidden, true);
  assert.match(get('cooldown').textContent, /秒/);
  assert.match(get('connectionState').textContent, /本机面板已连接/);
  const beforeHide = fetches;
  document.hidden = true;
  await visibilityChanged();
  assert.equal(timers.size, 0);
  state.recent[0].ms = 1500;
  assert.equal(fetches, beforeHide);
  document.hidden = false;
  await visibilityChanged();
  assert.equal(timers.size, 2);
  assert.equal(fetches, beforeHide + 1);
  assert.equal(history.children[0], firstRow);
  get('connectionTab').onclick();
  assert.equal(history.children[0].children.at(-1).textContent, '1.5 秒');
});

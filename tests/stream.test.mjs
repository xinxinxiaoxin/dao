import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createProvider, createRuntime } from '../lib/provider.mjs';
import { onProvider, onRequest } from '../qiandao.middleware.mjs';

const event = value => 'event: ' + value.type + '\ndata: ' + JSON.stringify(value) + '\n\n';
const answer = { id: 'msg_ok', type: 'message', phase: 'final_answer', role: 'assistant', content: [{ type: 'output_text', text: '首段结尾' }] };
const added = item => event({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } });
const delta = text => event({ type: 'response.output_text.delta', item_id: 'msg_ok', output_index: 0, content_index: 0, delta: text });
const done = item => event({ type: 'response.output_item.done', item });
const complete = output => event({ type: 'response.completed', response: { id: 'resp_ok', status: 'completed', output } });
const head = added(answer) + delta('首段');
const tail = delta('结尾') + done(answer) + complete([answer]);
const sse = body => new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'content-encoding': 'gzip', 'content-length': '999' } });
const tool = { type: 'function_call', call_id: 'first', name: 'collaboration__spawn_agent', arguments: '{"message":"fixture"}' };
const patch = { type: 'custom_tool_call', call_id: 'second', name: 'apply_patch', input: 'fixture' };

async function fixture(context, fetchUpstream, policy = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dao-stream-'));
  context.after(async () => {
    assert.equal(dirname(await realpath(directory)), await realpath(tmpdir()));
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const { settings, scheduler } = await createRuntime(directory);
  const options = { baseURL: 'https://example.invalid', maxConcurrency: 1, models: [] };
  await settings.save({ ...options, deliveryMode: 'stream' });
  const hooks = await createProvider({ noPage: true, policy: { rateDelays: [0], errorDelays: [0], ...policy }, fetchUpstream })({ directory });
  const loader = await hooks.auth.loader(async () => ({ type: 'api', key: 'fixture-only' }));
  const send = ({ state = {}, signal, stream = true, path = 'responses' } = {}) => {
    const ctx = { state, protocol: 'responses', provider: { id: hooks.provider.id } };
    const body = { stream, model: 'fixture', input: 'unchanged', service_tier: 'priority' };
    onRequest(body, ctx);
    return loader.fetch(loader.baseURL + '/' + path, { method: 'POST', body: JSON.stringify(onProvider(body, ctx)), signal });
  };
  return { send, scheduler, settings, options };
}

function controlled() {
  let source;
  const response = sse(new ReadableStream({ start(controller) { source = controller; } }));
  return { response, write: data => source.enqueue(Buffer.from(data)), end() { source.close(); } };
}

async function readThrough(reader, marker) {
  let text = '';
  const decoder = new TextDecoder();
  for (;;) {
    const chunk = await reader.read();
    text += decoder.decode(chunk.value, { stream: !chunk.done });
    if (chunk.done || (marker && text.includes(marker))) return text;
  }
}

test('流模式逐段交付正文，保留中文、事件顺序和并发名额，同一请求只交付一次', { timeout: 4000 }, async context => {
  const upstream = controlled();
  let calls = 0;
  const { send, scheduler, settings, options } = await fixture(context, async () => { calls++; return upstream.response; });
  const state = {};
  const first = send({ state });
  const prefix = (': hello\n\n' + head).replaceAll('\n', '\r\n');
  for (const byte of Buffer.from(prefix)) upstream.write([byte]);
  const response = await first;
  assert.equal(response.headers.get('content-encoding'), null);
  assert.equal(response.headers.get('content-length'), null);
  assert.equal(response.headers.get('x-qiandao-attempts'), '1');
  const reader = response.body.getReader();
  assert.equal(await readThrough(reader, '首段'), prefix);
  assert.equal((await scheduler.snapshot()).active, 1);
  assert.equal((await send({ state })).status, 409);
  await settings.save({ ...options, deliveryMode: 'stable' });
  upstream.write(delta('结尾'));
  assert.equal(await readThrough(reader, '结尾'), delta('结尾'));
  upstream.write(done(answer) + complete([answer])); upstream.end();
  assert.equal(await readThrough(reader), done(answer) + complete([answer]));
  assert.equal((await scheduler.snapshot()).active, 0);
  assert.equal((await send({ state })).status, 409);
  assert.equal(calls, 1);
});

test('旧设置保持稳定模式，切换只影响新的流式 Responses 请求', { timeout: 4000 }, async context => {
  let upstream;
  const { settings, options, send } = await fixture(context, async () => upstream.response);
  await writeFile(settings.file, JSON.stringify(options));
  assert.equal((await settings.read()).deliveryMode, 'stable');
  for (const args of [{}, { stream: false }, { path: 'responses/compact' }, { path: 'responses/input_tokens' }]) {
    upstream = controlled();
    let opened = false;
    const pending = send(args).then(response => { opened = true; return response.text(); });
    upstream.write(head);
    await delay(40);
    assert.equal(opened, false);
    upstream.write(tail); upstream.end();
    assert.equal(await pending, head + tail);
    await settings.save({ ...options, deliveryMode: 'stream' });
  }
});

test('流模式在首段前恢复 429、空完成、只有进度、缺少工具及子代理交接，不交付废弃片段', async context => {
  const progress = { ...answer, phase: 'commentary' };
  const retry = [Response.json({ error: { code: 429 } }, { status: 429 }),
    sse(done({ type: 'reasoning' }) + complete()),
    sse(added(progress) + delta('废弃') + done(progress) + complete([progress])),
    sse(complete([tool])),
    sse(done(tool) + complete([tool, patch])),
    sse(event({ type: 'error', code: 'server_error' }) + head + tail)];
  const batch = done(tool) + done(patch) + complete([tool, patch]);
  const bodies = [];
  const { send, scheduler } = await fixture(context, async request => { bodies.push(await request.text()); return retry.shift() ?? sse(batch); });
  const response = await send();
  assert.equal(await response.text(), batch);
  assert.equal(response.headers.get('x-qiandao-attempts'), '7');
  assert.equal(bodies.length, 7);
  assert.equal(new Set(bodies).size, 1);
  assert.equal(JSON.parse(bodies[0]).service_tier, 'priority');
  assert.equal((await scheduler.snapshot()).recentAttempts[0].retry, false);
});

test('正文已送达后，缺终态或工具缺项明确报错，不静默结束或再发一遍', { timeout: 4000 }, async context => {
  let upstream, calls = 0;
  const { send, scheduler } = await fixture(context, async () => { calls++; return upstream.response; });
  for (const ending of ['', done(answer) + done(tool) + complete([answer, tool, patch]), 'data: [DONE]\n\n']) {
    upstream = controlled();
    const pending = send(); upstream.write(head);
    const reader = (await pending).body.getReader();
    assert.equal(await readThrough(reader, '首段'), head);
    upstream.write(ending); upstream.end();
    const result = await readThrough(reader);
    assert.match(result, /response.failed/);
    assert.doesNotMatch(result, /response.completed|spawn_agent|首段/);
    const snapshot = await scheduler.snapshot();
    assert.equal(snapshot.recentAttempts[0].terminal, true);
    assert.equal(snapshot.recentAttempts[0].retry, false);
    assert.equal(snapshot.active, 0);
  }
  assert.equal(calls, 3);
});

test('请求取消、读者退出和未读正文取消都及时释放并发，不重试，不计入报错', { timeout: 5000 }, async context => {
  let upstream, pendingSignal, calls = 0;
  const { send, scheduler } = await fixture(context, async request => {
    calls++; pendingSignal = request.signal;
    return upstream.response;
  });
  for (const action of ['cancel', 'abort', 'unread']) {
    upstream = controlled();
    const controller = new AbortController();
    const pending = send({ signal: controller.signal });
    upstream.write(head);
    const reader = (await pending).body.getReader();
    if (action !== 'unread') assert.equal(await readThrough(reader, '首段'), head);
    if (action === 'cancel') await reader.cancel();
    else controller.abort();
    for (let tick = 0; tick < 50 && (await scheduler.snapshot()).active; tick++) await delay(10);
    assert.equal(pendingSignal.aborted, true);
    const snapshot = await scheduler.snapshot();
    assert.equal(snapshot.active, 0, action);
    assert.equal(snapshot.recentAttempts.length, 0);
  }
  assert.equal(calls, 3);
});

test('推理后流出正文，不等连接关闭就交付终态，日志只记结构', { timeout: 4000 }, async context => {
  const upstream = controlled();
  const { send, scheduler } = await fixture(context, async () => upstream.response);
  const reasoning = { type: 'reasoning', id: 'rs_only', encrypted_content: 'private reasoning' };
  const prefix = event({ type: 'response.created', response: { id: 'resp_ok' } }) + added(reasoning) + done(reasoning) + head;
  const pending = send();
  upstream.write(prefix);
  const reader = (await pending).body.getReader();
  assert.equal(await readThrough(reader, '首段'), prefix);
  upstream.write(tail);
  assert.equal(await readThrough(reader), tail);
  const snapshot = await scheduler.snapshot();
  assert.deepEqual(snapshot.recentAttempts[0].response.itemTypes.map(item => item.type), ['reasoning', 'message']);
  assert.doesNotMatch(JSON.stringify(snapshot), /private reasoning|首段|结尾/);
});

test('流模式保留明确的上下文超限和未完成事件，丢弃终态错误前的工具', { timeout: 4000 }, async context => {
  let upstream, calls = 0;
  const { send } = await fixture(context, async () => { calls++; return upstream.response; });
  for (const ending of [event({ type: 'response.failed', response: { status: 'failed', error: { code: 'context_length_exceeded' } } }),
    event({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } })]) {
    upstream = controlled();
    const state = {};
    const pending = send({ state }); upstream.write(head);
    const reader = (await pending).body.getReader();
    assert.equal(await readThrough(reader, '首段'), head);
    if (ending.includes('response.failed')) upstream.write(done(tool));
    upstream.write(ending);
    assert.equal(await readThrough(reader), ending);
    const repeated = await send({ state });
    if (ending.includes('response.failed')) assert.equal(await repeated.text(), ending);
    else assert.equal(repeated.status, 409);
  }
  assert.equal(calls, 2);
});

test('正文和文本结束同一块到达时立即送出正文，保留其余事件的原始顺序', { timeout: 3000 }, async context => {
  const upstream = controlled();
  const { send } = await fixture(context, async () => upstream.response);
  const ending = event({ type: 'response.output_text.done', item_id: answer.id, text: '首段结尾' });
  const pending = send();
  upstream.write(head + delta('结尾') + ending);
  const reader = (await pending).body.getReader();
  const first = await readThrough(reader, '结尾');
  assert.ok(first.startsWith(head + delta('结尾')));
  upstream.write(done(answer) + complete([answer]));
  assert.equal(first + await readThrough(reader), head + delta('结尾') + ending + done(answer) + complete([answer]));
});

test('陌生推理事件、无从匹配的消息或下标冲突不提前提交', { timeout: 4000 }, async context => {
  const invalid = [event({ type: 'response.reasoning.future_event' }) + head,
    event({ type: 'response.output_item.added', item: { type: 'message' } }) + delta('废弃'),
    head + event({ type: 'response.output_text.done' }) + added(tool),
    added(answer) + event({ type: 'response.output_text.delta', item_id: answer.id, output_index: 12, delta: '废弃' })];
  let upstream, calls;
  const { send } = await fixture(context, async () => ++calls === 1 ? upstream.response : sse(head + tail));
  for (const prefix of invalid) {
    calls = 0;
    upstream = controlled();
    const pending = send();
    upstream.write(prefix); upstream.write(complete([]));
    assert.equal(await (await pending).text(), head + tail);
    assert.equal(calls, 2);
  }
});

test('进度消息和两个工具分段到达，整批确认后只交付一次', { timeout: 4000 }, async context => {
  const upstream = controlled();
  const { send, scheduler } = await fixture(context, async () => upstream.response);
  const progress = { ...answer, phase: 'commentary' };
  const prefix = added(progress) + delta('首段') + delta('结尾') + done(progress) + done(tool);
  const state = {};
  let opened = false;
  const pending = send({ state }).then(response => { opened = true; return response.text(); });
  upstream.write(prefix);
  while (!(await scheduler.snapshot()).active) await delay(5);
  upstream.write(done(patch));
  await delay(30);
  assert.equal(opened, false);
  const ending = complete([progress, tool, patch]);
  upstream.write(ending);
  assert.equal(await pending, prefix + done(patch) + ending);
  assert.equal((await send({ state })).status, 409);
  assert.equal((await scheduler.snapshot()).attempts, 1);
});

test('首段后无尾包、超时和未读超时均保留响应 ID、明确失败和单次发送', { timeout: 5000 }, async context => {
  let upstream, calls = 0;
  const { send, scheduler } = await fixture(context, async () => { calls++; return upstream.response; }, { upstreamTimeoutMs: 220 });
  const prefix = event({ type: 'response.created', response: { id: 'resp_early' } }) + head;
  for (const action of ['eof', 'timeout', 'unread']) {
    upstream = controlled();
    const state = {};
    const pending = send({ state }); upstream.write(prefix);
    const reader = (await pending).body.getReader();
    if (action === 'unread') {
      await delay(360);
      assert.equal((await scheduler.snapshot()).active, 0);
    }
    assert.equal(await readThrough(reader, '首段'), prefix);
    if (action === 'eof') upstream.end();
    const reason = action === 'eof' ? '流未完整结束' : '上游超时';
    const result = await readThrough(reader);
    assert.match(result, /response.failed/);
    assert.match(result, /resp_early/);
    assert.ok(result.includes(reason));
    const snapshot = await scheduler.snapshot();
    assert.equal(snapshot.active, 0);
    assert.equal(snapshot.recentAttempts[0].response.id, 'resp_early');
    assert.equal(snapshot.recentAttempts[0].reason, reason);
    assert.equal(await (await send({ state })).text(), result);
  }
  assert.equal(calls, 3);
});

import { parseEvent } from './classify.mjs';

const terminal = new Set(['response.completed', 'response.incomplete', 'response.failed', 'error', '[DONE]']);
const preamble = new Set([
  'response.created', 'response.in_progress', 'response.reasoning_summary_part.added',
  'response.reasoning_summary_part.done', 'response.reasoning_summary_text.delta',
  'response.reasoning_summary_text.done', 'response.reasoning_text.delta', 'response.reasoning_text.done',
]);

export function openStream(signal, consumer) {
  let abort;
  const stream = new TransformStream({ start(controller) { abort = () => controller.error(signal.reason); } });
  const writer = stream.writable.getWriter();
  signal.addEventListener('abort', abort, { once: true });
  writer.closed.catch(() => {
    if (!signal.aborted) consumer.abort();
  }).finally(() => signal.removeEventListener('abort', abort));
  return { readable: stream.readable, writer };
}

function matchesMessage(message, value) {
  if (!message) return false;
  const id = message.item.id;
  const index = message.output_index;
  if (id != null && value.item_id != null && id !== value.item_id) return false;
  if (index != null && value.output_index != null && index !== value.output_index) return false;
  return (typeof id === 'string' && id.length > 0 && id === value.item_id)
    || (Number.isSafeInteger(index) && index >= 0 && index === value.output_index);
}

export async function readStream(response, signal, open) {
  const reader = response.body.getReader();
  let interruptWrite;
  const cancel = () => {
    interruptWrite?.(signal.reason);
    reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder();
  const prior = { items: [] };
  let pending = '', buffered = '', message, writer, hold = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      pending += decoder.decode(chunk.value, { stream: !chunk.done });
      if (chunk.done) return { body: Buffer.from(buffered + pending) };
      let start = 0, flush = 0;
      for (const boundary of pending.matchAll(/\r?\n\r?\n/g)) {
        const end = boundary.index + boundary[0].length;
        const block = pending.slice(start, boundary.index);
        buffered += pending.slice(start, end);
        start = end;
        let event;
        try { event = parseEvent(block); } catch { hold = true; flush = 0; continue; }
        if (!event) continue;
        const { type, value } = event;
        if (terminal.has(type)) {
          cancel();
          return { body: Buffer.from(buffered) };
        }
        if (value.error || value.response?.error) { hold = true; flush = 0; continue; }
        if (type === 'response.output_text.done' || type === 'response.content_part.done' || (type === 'response.output_item.done' && value.item?.type === 'message')) {
          hold = true;
          continue;
        }
        if (hold) { flush = 0; continue; }
        if (preamble.has(type)) {
          if (typeof value.response?.id === 'string') prior.id ??= value.response.id;
        } else if (!message && value.item?.type === 'reasoning' && ['response.output_item.added', 'response.output_item.done'].includes(type)) {
          if (type === 'response.output_item.done') prior.items.push({ type: 'reasoning' });
        } else if (!message && type === 'response.output_item.added' && value.item?.type === 'message' && (!value.item.phase || value.item.phase === 'final_answer')) {
          message = value;
        } else if (type === 'response.content_part.added' && matchesMessage(message, value) && value.part?.type === 'output_text') {
          continue;
        } else if (type === 'response.output_text.delta' && matchesMessage(message, value) && typeof value.delta === 'string') {
          if (value.delta.trim() || writer) flush = buffered.length;
        } else {
          hold = true;
          flush = 0;
        }
      }
      pending = pending.slice(start);
      if (flush) {
        writer ??= open(response, prior);
        const interrupted = Promise.withResolvers();
        interruptWrite = interrupted.reject;
        await Promise.race([writer.write(Buffer.from(buffered.slice(0, flush))), interrupted.promise]);
        interruptWrite = undefined;
        buffered = buffered.slice(flush);
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export function streamFailure(live, assessment) {
  assessment.retry = false;
  assessment.terminal = true;
  assessment.response ??= { id: live.prior.id, itemTypes: live.prior.items };
  const error = { code: 'qiandao_stream_failed', message: '千刀已显示部分回答，' + assessment.reason + '。请重新发送。' };
  const value = { type: 'response.failed', response: { id: assessment.response.id, status: 'failed', error } };
  const body = Buffer.from('event: response.failed\ndata: ' + JSON.stringify(value) + '\n\n');
  return { ...live.meta, terminal: true, body };
}

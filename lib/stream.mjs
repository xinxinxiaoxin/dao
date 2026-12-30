import { ResponseEvents } from './classify.mjs';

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
  const events = new ResponseEvents();
  const boundary = /\r?\n\r?\n/g;
  let pending = '', buffered = '', message, writer, hold = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      const part = decoder.decode(chunk.value, { stream: !chunk.done });
      // Only the last three characters can be part of a split CRLF boundary.
      boundary.lastIndex = Math.max(0, pending.length - 3);
      pending += part;
      if (chunk.done) {
        if (pending) events.read(pending);
        return { body: buffered + pending, events };
      }
      if (!part.includes('\n')) continue;
      let start = 0, flush = 0;
      for (let match; (match = boundary.exec(pending));) {
        const event = events.read(pending.slice(start, match.index));
        start = boundary.lastIndex;
        if (event === null) { hold = true; flush = 0; continue; }
        if (!event) continue;
        const { type, value } = event;
        if (terminal.has(type)) {
          cancel();
          return { body: buffered + pending.slice(0, start), events };
        }
        if (value.error || value.response?.error) { hold = true; flush = 0; continue; }
        if (type === 'response.output_text.done' || type === 'response.content_part.done' || (type === 'response.output_item.done' && value.item?.type === 'message')) {
          hold = true;
          continue;
        }
        if (hold) { flush = 0; continue; }
        if (preamble.has(type)) {
          if (typeof value.response?.id === 'string') events.summary.id ??= value.response.id;
        } else if (!message && value.item?.type === 'reasoning' && ['response.output_item.added', 'response.output_item.done'].includes(type)) {
          continue;
        } else if (!message && type === 'response.output_item.added' && value.item?.type === 'message' && (!value.item.phase || value.item.phase === 'final_answer')) {
          message = value;
        } else if (type === 'response.content_part.added' && matchesMessage(message, value) && value.part?.type === 'output_text') {
          continue;
        } else if (type === 'response.output_text.delta' && matchesMessage(message, value) && typeof value.delta === 'string') {
          if (value.delta.trim() || writer) flush = start;
        } else {
          hold = true;
          flush = 0;
        }
      }
      if (flush) {
        writer ??= open(response, events.summary);
        events.sent = true;
        const interrupted = Promise.withResolvers();
        interruptWrite = interrupted.reject;
        await Promise.race([writer.write(Buffer.from(buffered + pending.slice(0, flush))), interrupted.promise]);
        interruptWrite = undefined;
        buffered = '';
      }
      buffered += pending.slice(flush, start);
      pending = pending.slice(start);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

export function streamFailure(live, assessment) {
  assessment.retry = false;
  assessment.terminal = true;
  assessment.response ??= live.summary;
  const error = { code: 'qiandao_stream_failed', message: '千刀已显示部分回答，' + assessment.reason + '。请重新发送。' };
  const value = { type: 'response.failed', response: { id: assessment.response.id, status: 'failed', error } };
  const body = Buffer.from('event: response.failed\ndata: ' + JSON.stringify(value) + '\n\n');
  return { ...live.meta, terminal: true, body };
}

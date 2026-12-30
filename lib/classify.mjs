const statuses = new Set([408, 425, 429, 500, 502, 503, 504, 522, 524]);
const rate = /\b(?:concurrency limit|too many requests|rate\s+limit(?:ed|\s+exceeded)?)\b/i;
const rateCode = /^(?:rate[_-]*limit(?:ed|[_-](?:exceeded|error))?|too_many_requests)$/i;
const messageCode = /^(?:error:\s*)?([\w-]+)(?:\s|:|$)/i;
const wrappedRate = /exceeded retry limit,?\s*last status:\s*(429)\b/i;
const transient = /please retry later/i;
const terminalCodes = new Set(['context_length_exceeded', 'invalid_api_key', 'authentication_error', 'permission_denied', 'model_not_found', 'unsupported_parameter', 'insufficient_quota', 'insufficient_balance', 'billing_hard_limit_reached']);

function errorIn(value) {
  if (!value || typeof value !== 'object') return null;
  return value.error || value.response?.error || (value.type === 'error' ? value : null);
}

function withoutOutput(value) {
  return Array.isArray(value?.output) && value.output.length ? { ...value, output: [] } : value;
}

function eventData(block) {
  const start = block.indexOf('data:');
  if (start === -1) return '';
  if ((start === 0 || block[start - 1] === '\n') && !block.includes('\n', start)) return block.slice(start + 5).trimStart();
  return block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
}

export function parseEvent(block) {
  const data = eventData(block);
  if (!data.trim()) return;
  if (data === '[DONE]') return { type: '[DONE]' };
  const value = JSON.parse(data);
  const type = value.type || block.split(/\r?\n/).find(line => line.startsWith('event:'))?.slice(6).trim();
  return { type, value };
}

function clientCall(item) {
  return item?.type === 'function_call' || item?.type === 'custom_tool_call' || (item?.type === 'tool_search_call' && item.execution === 'client');
}

function deliverable(item) {
  if (!item || typeof item.type !== 'string') return false;
  if (['reasoning', 'tool_search_output', 'web_search_call'].includes(item.type)) return false;
  if (item.type === 'tool_search_call') return item.execution === 'client' && typeof item.call_id === 'string' && !!item.call_id && !!item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments);
  if (item.type === 'function_call') return !!(item.call_id && item.name && typeof item.arguments === 'string');
  if (item.type === 'custom_tool_call') return !!(item.call_id && item.name && typeof item.input === 'string');
  if (item.type !== 'message') return true;
  return Array.isArray(item.content) && item.content.some(part =>
    (part?.type === 'refusal' && typeof part.refusal === 'string' && part.refusal.trim()) ||
    (item.phase !== 'commentary' && part?.type === 'output_text' && typeof part.text === 'string' && part.text.trim()));
}

// Both delivery modes inspect the same events. Keep only the structure needed
// to verify a completed batch, never the full text or tool arguments.
export class ResponseEvents {
  summary = { endEvent: '', status: '', aggregateOutput: 'missing', itemTypes: [], id: undefined };
  errors = [];
  completed = false;
  incomplete = false;
  failed = false;
  terminal = false;
  hasOutput = false;
  singleDelivery = false;

  read(block) {
    let event;
    try { event = parseEvent(block); }
    catch { (this.malformed ??= new Set()).add(block); return null; }
    if (!event) return;
    const { value, type } = event;
    if (type === '[DONE]') { this.terminal = true; return event; }
    const { summary } = this;
    if (type === 'response.created' && typeof value.response?.id === 'string') summary.id ??= value.response.id;
    const error = errorIn(value) || (type === 'error' ? value : null);
    if (error) this.errors.push(error);
    if (error || type === 'response.failed') {
      const response = withoutOutput(value.response);
      const clean = response !== value.response ? { ...value, response } : withoutOutput(value);
      this.errorBlock = block;
      this.errorBody = clean === value ? undefined : 'event: ' + (type || 'error') + '\ndata: ' + JSON.stringify(clean) + '\n\n';
    }
    if (type === 'response.output_item.done' && !this.terminal && value.item) {
      const item = value.item;
      summary.itemTypes.push({ type: item.type || 'unknown', ...(item.phase ? { phase: item.phase } : {}) });
      if (item.type !== 'message' && item.type !== 'reasoning') this.singleDelivery = true;
      if (deliverable(item)) {
        this.hasOutput = true;
        if (clientCall(item)) (this.delivered ??= new Set()).add(item.call_id);
      }
    }
    if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') {
      summary.endEvent = type;
      this.describe(value.response);
    }
    if (type === 'response.completed' && !this.terminal) {
      this.completed = true;
      const output = value.response?.output;
      this.missingCall = Array.isArray(output) && output.some(item => clientCall(item) && !this.delivered?.has(item.call_id));
    }
    if (type === 'response.incomplete' || (this.completed && value.response?.status === 'incomplete')) this.incomplete = true;
    if (type === 'response.failed' || type === 'error') this.failed = true;
    if (this.completed || this.incomplete || this.failed) this.terminal = true;
    return event;
  }

  describe(response) {
    this.summary.status = response?.status || '';
    this.summary.id = response?.id ?? this.summary.id;
    this.summary.aggregateOutput = Array.isArray(response?.output) ? response.output.map(item => item?.type || 'unknown') : 'missing';
  }
}

export function classify(status, contentType, bytes, expectsAnswer = true, streamed) {
  if (status >= 300 && status < 400) return { retry: false, terminal: true, reason: '上游重定向' };
  const text = typeof bytes === 'string' ? bytes : (Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)).toString('utf8');
  if (/text\/html/i.test(contentType) || /^\s*(?:<!doctype html|<html\b)/i.test(text)) return { retry: true, rate: status === 429, signIn: 'kept', reason: status === 429 ? '限流' : '站点暂时不可用或尚未开放' };
  const sse = /text\/event-stream/i.test(contentType) || /^\s*(?:event:|data:)/.test(text);
  const events = streamed ?? new ResponseEvents();
  let validJSON = false;
  if (sse && !streamed) {
    let start = 0;
    const boundary = /\r?\n\r?\n/g;
    for (let match; (match = boundary.exec(text)); start = boundary.lastIndex) {
      events.read(text.slice(start, match.index));
    }
    if (start < text.length) events.read(text.slice(start));
  } else if (!sse) {
    try {
      const value = JSON.parse(text);
      validJSON = value !== null && typeof value === 'object' && !Array.isArray(value);
      const error = errorIn(value);
      if (error) {
        events.errors.push(error);
        const clean = withoutOutput(value);
        if (clean !== value) events.errorBody = JSON.stringify(clean);
      }
      events.failed = value.status === 'failed';
      events.incomplete = value.status === 'incomplete';
      events.completed = value.status === 'completed' || (!value.status && Array.isArray(value.output));
      events.describe(value);
      if (expectsAnswer && events.completed && Array.isArray(value.output)) {
        events.hasOutput = value.output.some(deliverable);
        events.singleDelivery = value.output.some(item => !['message', 'reasoning'].includes(item?.type));
      }
    } catch { /* Plain HTTP errors are classified by their status and text. */ }
  }
  const { summary, errors, completed, incomplete, failed, malformed, errorBlock } = events;
  let { errorBody } = events;
  if (!errorBody && errorBlock && errorBlock.trim() !== text.trim()) errorBody = errorBlock + '\n\n';
  const words = errors.length ? errors.map(error => typeof error === 'string' ? error : error.message || '').join('\n') : (status >= 400 || /text\/plain/i.test(contentType) ? text : '');
  const codes = errors.flatMap(e => typeof e === 'object' ? [e.code, e.type] : []);
  const errorCode = codes.find(code => (typeof code === 'string' || typeof code === 'number') && /^\d{1,6}$/.test(code))
    ?? wrappedRate.exec(words)?.[1];
  const finish = result => ({ ...result, response: summary, errorCode: errorCode === undefined ? undefined : String(errorCode), ...(result.terminal && errorBody !== undefined ? { deliveryBody: errorBody } : {}) });
  const terminalCode = codes.find(code => terminalCodes.has(code)) || (/\bcontext_length_exceeded\b/.test(words) && 'context_length_exceeded');
  const authStatus = [401, 403].includes(status) ? status : Number(errorCode);
  if (terminalCode || [401, 403].includes(authStatus)) return finish({ retry: false, terminal: true, reason: terminalCode || (authStatus === 401 ? 'invalid_api_key' : 'permission_denied') });
  const embeddedStatus = Number(errorCode);
  const limited = status === 429 || embeddedStatus === 429 || wrappedRate.test(words) || codes.some(code => rateCode.test(code)) || rate.test(words) || rateCode.test(messageCode.exec(words.trim())?.[1]);
  if (limited) return finish({ retry: true, rate: true, reason: '限流' });
  if (statuses.has(status) || statuses.has(embeddedStatus) || transient.test(words) || codes.includes('server_error')) return finish({ retry: true, rate: false, reason: '上游服务报错' });
  if ((embeddedStatus >= 400 && embeddedStatus < 500) || (status >= 400 && status < 500) || codes.includes('invalid_request_error')) return finish({ retry: false, terminal: true, reason: '上游拒绝请求' });
  if (failed && sse) return finish({ retry: true, rate: false, reason: '上游服务报错' });
  if (errors.length && !sse) return finish({ retry: false, terminal: true, reason: codes[0] || '上游明确失败' });
  if (status >= 400) return finish({ retry: false, terminal: true, reason: '' });
  if (incomplete) {
    const result = { retry: false, incomplete: true, singleDelivery: true, reason: '响应未完成' };
    if (malformed) result.deliveryBody = text.split(/\r?\n\r?\n/).filter(block => !malformed.has(block)).join('\n\n');
    return finish(result);
  }
  if (!text.trim()) return finish({ retry: true, rate: false, reason: streamed?.sent ? '流未完整结束' : '上游空回复' });
  if (malformed) return finish({ retry: true, rate: false, reason: '响应格式无效' });
  if (sse && !completed) return finish({ retry: true, rate: false, reason: '流未完整结束' });
  if (!sse && !validJSON) return finish({ retry: true, rate: false, reason: '响应格式无效' });
  // Codex consumes output_item.done; the completed aggregate alone cannot deliver a tool call.
  if (expectsAnswer && (!completed || !events.hasOutput)) return finish({ retry: true, rate: false, reason: '响应已结束但没有有效答案或工具调用' });
  if (events.missingCall) return finish({ retry: true, rate: false, reason: '有工具调用没有完整交付' });
  if (failed || errors.length) return finish({ retry: false, terminal: true, reason: '上游明确失败' });
  const singleDelivery = expectsAnswer && events.singleDelivery;
  return finish({ retry: false, terminal: false, singleDelivery, reason: '' });
}

export function retryAfter(value, now = Date.now()) {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

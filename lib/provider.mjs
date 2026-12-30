import { join } from 'node:path';
import { createSettings } from './settings.mjs';
import { Scheduler } from './scheduler.mjs';
import { Relay } from './relay.mjs';
import { startPage } from './page-service.mjs';
import { configureProvider, manualModels, keepModelSelections, providerId } from './host-settings.mjs';
import { ModelCatalog, readUsage } from './upstream-info.mjs';

const base = 'https://qiandao.invalid/v1';
const operations = new Set(['responses', 'responses/compact', 'responses/input_tokens', 'models']);
const handoffs = new Set(['spawn_agent', 'send_message', 'followup_task']);
const handoffPrefix = 'collaboration__';
const ultraModels = new Set(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.2-astra', 'gpt-6.2-sol']);
const astraEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
const persistentFamily = /^gpt-(\d+)(?:\.(\d+))?-astra$/;
const fail = (status, code, message) => Response.json({ error: { type: code, code, message } }, { status });

function listedModel(id, existing, options) {
  const upstreamId = existing.api?.id || id;
  const modelName = upstreamId.split('/').at(-1).toLowerCase().replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, '');
  const astra = persistentFamily.exec(modelName);
  const persistent = astra && (Number(astra[1]) > 6 || (Number(astra[1]) === 6 && Number(astra[2]) >= 3));
  const serviceTiers = new Set(existing.serviceTiers || []);
  serviceTiers.add('priority');
  if (ultraModels.has(modelName)) serviceTiers.add('ultrafast');
  for (const tier of options?.tiers ?? []) serviceTiers.add(tier);
  const model = {
    ...existing, id, name: existing.name || id,
    api: { ...existing.api, id: upstreamId, npm: '@ai-sdk/openai', url: base },
    capabilities: { reasoning: true, ...existing.capabilities },
    serviceTiers: [...serviceTiers],
  };
  if (!model.capabilities.reasoning) return model;
  const variants = { ...existing.variants };
  for (const effort of options?.efforts ?? []) variants[effort] ??= {};
  if (persistent) {
    if (!Object.keys(variants).length) model.variants = Object.fromEntries(astraEfforts.map(level => [level, {}]));
    else model.variants = variants;
    model.variants.persistent ??= {};
  } else if (options?.efforts?.length) model.variants = variants;
  return model;
}

export async function createRuntime(directory, options = {}) {
  const settings = await createSettings(join(directory, 'qiandao-gateway'));
  const scheduler = new Scheduler(settings);
  return { settings, scheduler, relay: new Relay(scheduler, options) };
}

export function createProvider(overrides = {}) {
  return async function qiandao(input = {}, options = {}) {
    if (!input.directory) throw new Error('千刀网关需要 Magpie 插件目录。');
    const runtime = await createRuntime(input.directory, overrides);
    const catalog = new ModelCatalog(runtime.settings.directory, overrides.metadataFetch);
    const listModels = async (provider, { auth, signal } = {}) => {
      const settings = await runtime.settings.read();
      const remote = await catalog.read(settings.baseURL, auth, signal, input.magpie?.account?.(providerId));
      const names = new Set([...remote.models, ...settings.models, ...await manualModels(input.directory), ...Object.keys(provider.models || {})]);
      if (!remote.fallback) await keepModelSelections(input.directory, names);
      const list = Object.fromEntries([...names].map(id => {
        const existing = provider.models?.[id] || {};
        return [id, listedModel(id, existing, remote.options?.[existing.api?.id || id])];
      }));
      if (remote.fallback) {
        list[Symbol.for('magpie.fellBack')] = true;
        list[Symbol.for('magpie.fellBackWhy')] = '暂时无法获取千刀模型。千刀开放后可点「重新获取模型」。';
      }
      return list;
    };
    if (input.magpie) await configureProvider(input.directory);
    if (!overrides.noPage) {
      let pageError;
      const retry = () => setTimeout(ensurePage, 2000).unref();
      async function ensurePage() {
        try {
          const server = await startPage(runtime, options.settingsPort ?? 38418);
          pageError = undefined;
          if (server) return server.once('close', retry);
        } catch (error) {
          if (pageError !== error.message) console.warn(`dao 设置页：${error.message} 模型请求仍可使用；可在插件选项中修改 settingsPort。`);
          pageError = error.message;
        }
        retry();
      }
      await ensurePage();
    }
    return {
      config: async config => {
        config.provider ??= {};
        config.provider[providerId] ??= { name: 'dao', api: base, npm: '@ai-sdk/openai', searches: true, models: {} };
      },
      provider: {
        id: providerId,
        models: listModels,
      },
      auth: {
        provider: providerId,
        icon: options.providerIcon,
        methods: [{ type: 'api', label: 'dao API Key' }],
        async usage(getAuth, _provider, options) {
          const settings = await runtime.settings.read();
          return readUsage(settings.baseURL, await getAuth(), options?.signal, overrides.metadataFetch);
        },
        async loader(getAuth) {
          return { baseURL: base, async fetch(source, init) {
            // Magpie already supplies JSON text. Avoid materializing a second request body.
            const textBody = typeof init?.body === 'string' && init.method === 'POST' && !(source instanceof Request);
            const incoming = new Request(source, textBody ? { ...init, body: null } : init);
            if (textBody && !incoming.headers.has('content-type')) incoming.headers.set('content-type', 'text/plain;charset=UTF-8');
            const parsed = new URL(incoming.url);
            const operation = parsed.pathname.replace(/^\/v1\//, '');
            if (!operations.has(operation)) return fail(400, 'unsupported_endpoint', '千刀网关支持 Responses 接口。');
            if (operation === 'models') {
              const list = await listModels({ models: {} }, { auth: await getAuth(), signal: incoming.signal });
              return Response.json({ object: 'list', data: Object.keys(list).map(id => ({ id, object: 'model', owned_by: 'qiandao' })) });
            }
            const settings = await runtime.settings.read();
            if (!settings.baseURL) return fail(400, 'qiandao_not_configured', '请在 dao 设置页填写千刀 Base URL。');
            const auth = await getAuth();
            if (auth?.type !== 'api' || !auth.key?.trim()) return fail(401, 'invalid_api_key', '请在 dao 供应商中填写 API Key。');
            incoming.signal.throwIfAborted();
            const text = typeof init?.body === 'string' ? init.body : await incoming.text();
            let bytes, tag, stream = false;
            if (text) {
              let body;
              try { body = JSON.parse(text); } catch { return fail(400, 'invalid_request_error', '请求体必须是 JSON。'); }
              tag = body.client_metadata?._qiandao_request;
              if (tag) {
                delete body.client_metadata._qiandao_request;
                if (!Object.keys(body.client_metadata).length) delete body.client_metadata;
              }
              if (tag && (typeof tag.id !== 'string' || !Number.isSafeInteger(tag.attempt) || tag.attempt < 1)) tag = undefined;
              if (tag?.original && typeof tag.original === 'object' && !usesMagpieSearch(body, tag.original)) {
                const original = { ...tag.original, model: body.model };
                if (original.client_metadata?._qiandao_request) delete original.client_metadata._qiandao_request;
                if (body.service_tier !== undefined) original.service_tier = body.service_tier;
                if (body.reasoning?.effort !== undefined) original.reasoning = { ...original.reasoning, effort: body.reasoning.effort };
                body = original;
              }
              if (operation === 'responses') {
                useTextHandoffs(body);
                stream = settings.deliveryMode === 'stream' && body.stream === true;
              }
              bytes = Buffer.from(JSON.stringify(body));
            }
            const headers = incoming.headers;
            for (const name of [...headers.keys()]) if (name.startsWith('x-magpie-') || ['host', 'content-length', 'connection', 'cookie', 'proxy-authorization', 'x-api-key', 'api-key'].includes(name)) headers.delete(name);
            headers.set('authorization', `Bearer ${auth.key.trim()}`);
            const target = `${settings.baseURL}/${operation}${parsed.search}`;
            return runtime.relay.send({ url: target, method: incoming.method, headers, body: bytes, signal: incoming.signal, stream }, tag && { id: tag.id, attempt: tag.attempt });
          } };
        },
      },
    };
  };
}

function usesMagpieSearch(host, original) {
  if (!host.tools?.some(tool => tool.type === 'function' && tool.name === 'web_search')) return false;
  const native = tool => tool?.type === 'web_search' || tool?.type === 'web_search_preview';
  return original.tools?.some(native) || (Array.isArray(original.input) && original.input.some(item => item?.type === 'additional_tools' && item.tools?.some(native)));
}

function useTextHandoffs(body) {
  const asFunction = (tool, name) => {
    const message = tool.parameters?.properties?.message;
    if (message?.encrypted === true) delete message.encrypted;
    return { ...tool, name: handoffPrefix + name };
  };
  const prepare = owner => {
    if (!Array.isArray(owner.tools)) return;
    owner.tools = owner.tools.flatMap(tool => {
      if (tool?.type === 'namespace' && tool.name === 'collaboration' && Array.isArray(tool.tools)) {
        const remaining = [], plain = [];
        for (const member of tool.tools) {
          if (member?.type === 'function' && handoffs.has(member.name)) plain.push(asFunction(member, member.name));
          else remaining.push(member);
        }
        return [...(remaining.length ? [{ ...tool, tools: remaining }] : []), ...plain];
      }
      if (tool?.type === 'function' && tool.name?.startsWith(handoffPrefix)) {
        const name = tool.name.slice(handoffPrefix.length);
        if (handoffs.has(name)) return [asFunction(tool, name)];
      }
      return [tool];
    });
  };
  prepare(body);
  if (Array.isArray(body.input)) for (const item of body.input) {
    if (item?.type === 'additional_tools' || item?.type === 'tool_search_output') prepare(item);
    if (item?.type === 'function_call' && item.namespace === 'collaboration' && handoffs.has(item.name)) {
      item.name = handoffPrefix + item.name;
      delete item.namespace;
    }
  }
}

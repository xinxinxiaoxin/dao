import http from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { summarizeAttempts } from './attempt-history.mjs';
import { fileVersion } from './scheduler.mjs';
import manifest from '../package.json' with { type: 'json' };

export async function startPage(runtime, port) {
  const tokenFile = join(runtime.settings.directory, 'page-token');
  try { await writeFile(tokenFile, randomBytes(24).toString('hex'), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const token = await readFile(tokenFile, 'utf8');
  let idle;
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      const json = (status, data) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(data)); };
      if (path === '/_health' && req.method === 'GET') return json(200, { plugin: 'qiandao-gateway', version: manifest.version, directory: runtime.settings.directory, pid: process.pid });
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, PUT', 'access-control-allow-headers': 'content-type,x-qiandao-page' });
        return res.end();
      }
      if (path === '/' && req.method === 'GET') {
        const page = await readFile(new URL('../ui/settings.html', import.meta.url), 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(page.replaceAll('__PAGE_TOKEN__', token));
      }
      if (req.headers['x-qiandao-page'] !== token) return json(403, { error: '页面连接已失效，本次修改尚未保存。请关闭并重新打开 dao 页面。' });
      if (path === '/api/state' && req.method === 'GET') {
        const [config, schedule] = await Promise.all([fileVersion(runtime.settings.file), fileVersion(runtime.scheduler.file)]);
        const latest = runtime.relay.recent[0];
        const same = idle && idle.config === config && idle.schedule === schedule && idle.latest === latest;
        if (same && url.searchParams.get('since') === idle.revision) {
          res.writeHead(204, { 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
          return res.end();
        }
        const [settings, { recentAttempts, ...scheduler }] = await Promise.all([runtime.settings.read(), runtime.scheduler.snapshot()]);
        // Active owners can exit and queued requests can expire without a file change.
        if (!config || !schedule || scheduler.active || scheduler.queued) idle = null;
        else if (!same) idle = { config, schedule, latest, revision: randomBytes(12).toString('hex') };
        const { maxAttempts, rateDelays, errorDelays } = runtime.relay.policy;
        return json(200, { revision: idle?.revision, settings, scheduler, recent: runtime.relay.recent, upstreamHistory: summarizeAttempts(recentAttempts), retryPolicy: { maxAttempts, rateDelays, errorDelays } });
      }
      if (path === '/api/settings' && req.method === 'PUT') {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > 65536) return json(413, { error: '配置内容过大。' }); chunks.push(chunk); }
        return json(200, { settings: await runtime.settings.save(JSON.parse(Buffer.concat(chunks).toString())) });
      }
      return json(404, { error: '未找到此页面。' });
    } catch (error) { res.writeHead(400, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify({ error: error.message })); }
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
    server.unref();
    return server;
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    let existing;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/_health`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) existing = await response.json();
    } catch { /* An occupied port may belong to an unrelated service. */ }
    if (existing?.plugin !== 'qiandao-gateway' || existing.directory !== runtime.settings.directory) throw new Error(`设置端口 ${port} 已被其他程序使用。`);
    return null;
  }
}

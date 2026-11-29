import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import * as localAgents from './agents.mjs';

const web = fileURLToPath(new URL('./web/', import.meta.url));
const digest = value => createHash('sha256').update(value).digest();
const bodyLimit = 128 * 1024;
const failure = (status, message) => Object.assign(new Error(message), { status });
const busy = s => s.status === 'running' || s.status === 'approval';

function json(response, status, data, headers = {}) {
  const body = JSON.stringify(data);
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  response.end(body);
}

async function readJson(request) {
  if (!/^application\/json(?:\s*;.*)?$/i.test(request.headers['content-type'] || ''))
    throw failure(415, '请求需要 JSON 格式。');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > bodyLimit) throw failure(413, '消息过大。');
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* Invalid JSON below. */ }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw failure(400, '请求格式无效。');
  return data;
}

function messageText(data) {
  if (typeof data.text !== 'string' || !data.text.trim() || data.text.length > 32_000)
    throw failure(400, '请输入 1 至 32000 字符的消息。');
  return data.text.trim();
}

const mime = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.webp': 'image/webp', '.png': 'image/png',
  '.woff2': 'font/woff2', '.jpg': 'image/jpeg', '.webmanifest': 'application/manifest+json',
};

function staticFile(urlPath) {
  if (urlPath === '/') return 'index.html';
  if (/^\/(index\.html|style\.css|app\.js|app\.webmanifest)$/.test(urlPath)) return urlPath.slice(1);
  if (/^\/assets\/[A-Za-z0-9_-]+\.(webp|png|jpg|woff2)$/.test(urlPath)) return urlPath.slice(1);
}

function localDataDir() {
  const base = process.platform === 'win32'
    ? process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local')
    : process.env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state');
  return path.join(base, 'Trianon', 'mobile');
}

// Transcript files are per workspace. A new process can read previous turns,
// but cannot safely pretend to own the CLI process that generated them.
function transcripts(dataDir, workspace) {
  const folder = path.join(dataDir, digest(workspace).toString('hex').slice(0, 24));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const records = new Map();
  function save(s) {
    const file = path.join(folder, s.id + '.json');
    writeFileSync(file + '.tmp', JSON.stringify(s), { mode: 0o600 });
    renameSync(file + '.tmp', file);
  }
  for (const file of readdirSync(folder)) {
    if (!/^[0-9a-f-]{36}\.json$/.test(file)) continue;
    const s = JSON.parse(readFileSync(path.join(folder, file), 'utf8'));
    if (s.id + '.json' !== file || !Array.isArray(s.messages) || !Array.isArray(s.receipts))
      throw new Error('无法读取会话记录 ' + file);
    if (s.status !== 'archived') {
      if (busy(s)) s.messages.push({ role: 'event', text: '电脑端服务已重启，上一次操作已中断。' });
      s.status = 'archived';
      delete s.approval;
      // Only the process that created this UUID writes its snapshot. A second
      // launch (including one about to hit EADDRINUSE) must not alter it.
    }
    records.set(s.id, s);
  }
  return { records, save, folder };
}

function publicSession({ receipts, ...view }) { return view; }

const remoteHosts = new Map([
  ['antigravity', ['antigravity.google.com']],
  ['claude', ['claude.ai', 'www.claude.ai']],
  ['kimi', ['code-rc.kimi.com', 'code-rc.kimi.ai', 'kimi.com', 'www.kimi.com', 'code.kimi.com', 'kimi.ai', 'www.kimi.ai', 'code.kimi.ai']],
]);

function officialLink(data) {
  const hosts = remoteHosts.get(data.agentId);
  if (!hosts) throw failure(400, '该助手不支持保存官方远控链接。');
  if (typeof data.url !== 'string' || data.url.length > 4096 || !/^https:\/\//i.test(data.url) ||
      /[\s\\\u0000-\u001f\u007f]/u.test(data.url)) throw failure(400, '请输入完整的官方 HTTPS 链接。');
  let url;
  try { url = new URL(data.url); } catch { throw failure(400, '链接无效。'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !hosts.includes(url.hostname))
    throw failure(400, '此链接不属于所选助手的官方远控网站。');
  if (typeof data.title !== 'string' || !data.title.trim() || data.title.length > 100)
    throw failure(400, '请输入 1 至 100 字的链接名称。');
  const id = digest(data.agentId + '\n' + url.href).toString('hex').slice(0, 32);
  return { id, agentId: data.agentId, title: data.title.trim(), url: url.href };
}

function remoteLinkStore(folder) {
  const links = new Map();
  const filename = id => path.join(folder, 'link-' + id + '.json');
  for (const file of readdirSync(folder)) {
    if (!/^link-[0-9a-f]{32}\.json$/.test(file)) continue;
    const link = officialLink(JSON.parse(readFileSync(path.join(folder, file), 'utf8')));
    if (filename(link.id) !== path.join(folder, file)) throw new Error('远控链接记录不完整。');
    links.set(link.id, link);
  }
  function add(link) {
    if (!links.has(link.id) && links.size >= 64) throw failure(409, '已保存 64 个链接，请先移除不再使用的链接。');
    const target = filename(link.id);
    const temp = target + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temp, JSON.stringify(link), { mode: 0o600, flag: 'wx' });
      renameSync(temp, target);
    } finally { rmSync(temp, { force: true }); }
    links.set(link.id, link);
  }
  function remove(id) {
    rmSync(filename(id), { force: true });
    links.delete(id);
  }
  return { links, add, remove };
}

export async function startServer(options = {}, adapters = localAgents) {
  const host = options.host || '127.0.0.1';
  if (!isIP(host) || host === '0.0.0.0' || host === '::')
    throw new Error('--host 需要指定本机的具体 IP 地址。');
  const port = Number(options.port ?? 4317);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('端口无效。');
  const external = options.origin ? new URL(options.origin) : null;
  if (external && (!['127.0.0.1', '::1'].includes(host) || external.protocol !== 'https:' ||
      external.origin !== options.origin.replace(/\/$/, '')))
    throw new Error('--origin 仅支持回环监听后的 HTTPS 代理域名。');
  const key = options.key ?? process.env.TRIANON_PAIR_KEY ?? randomBytes(32).toString('base64url');
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(key)) throw new Error('配对密钥应为 32 至 128 位 URL 安全字符。');
  const keyHash = digest(key);
  const workspace = realpathSync(options.workspace || process.cwd());
  if (!statSync(workspace).isDirectory()) throw new Error('工作目录无效。');
  const { records, save, folder } = transcripts(options.dataDir || localDataDir(), workspace);
  const savedLinks = remoteLinkStore(folder);
  const agents = await adapters.discoverAgents(workspace);
  const runners = new Map();
  const dirty = new Map();
  const unsaved = new Set();
  const instance = randomBytes(12).toString('base64url');
  let revision = 0;
  let stopping = false;

  function flush(s) {
    clearTimeout(dirty.get(s.id));
    dirty.delete(s.id);
    try {
      save(s);
      if (unsaved.delete(s.id)) revision++;
    }
    catch {
      if (!unsaved.has(s.id)) {
        revision++;
        console.error('无法保存会话记录，请检查数据目录权限及剩余空间。');
      }
      unsaved.add(s.id);
    }
  }

  function changed(s, immediate = false) {
    revision++;
    s.updatedAt = new Date().toISOString();
    if (immediate) flush(s);
    else if (!dirty.has(s.id)) dirty.set(s.id, setTimeout(() => flush(s), 350));
  }

  function append(s, role, text) {
    if (typeof text !== 'string' || !text) return;
    const last = s.messages.at(-1);
    if (role === 'assistant' && last?.role === role) last.text += text;
    else s.messages.push({ role, text });
    changed(s);
  }

  function showApproval(s, r) {
    if (r.questions.length) {
      s.approval = r.questions[0].view;
      s.status = 'approval';
    } else {
      delete s.approval;
      if (s.status === 'approval') s.status = 'running';
    }
    changed(s, true);
  }

  function clearApprovals(s, r) {
    for (const q of r.questions.splice(0)) q.resolve(null);
    delete s.approval;
  }

  function callbacks(s, r) {
    const active = () => !stopping && r.active && !r.cancelled && runners.get(s.id) === r;
    return {
      cwd: workspace,
      model: s.model,
      onText(text) { if (active()) append(s, 'assistant', text); },
      onEvent(text) { if (active()) append(s, 'event', text); },
      onApproval(question) {
        if (!active() || !Array.isArray(question?.options) || !question.options.length) return Promise.resolve(null);
        const view = { ...question, id: randomUUID() };
        return new Promise(resolve => {
          r.questions.push({ view, resolve });
          showApproval(s, r);
        });
      },
    };
  }

  function dispose(r) {
    if (r.controller) Promise.resolve().then(() => r.controller.close()).catch(() => {});
  }

  async function run(s, r, text) {
    try {
      if (!r.controller) r.controller = await adapters.startAgent(s.agentId, callbacks(s, r));
      if (stopping || runners.get(s.id) !== r) { dispose(r); return; }
      if (!r.cancelled) await r.controller.prompt(text);
      s.status = r.cancelled ? 'cancelled' : 'idle';
    } catch (error) {
      if (stopping || runners.get(s.id) !== r) return;
      append(s, 'error', error?.message || '助手连接失败。');
      s.status = 'error';
      runners.delete(s.id);
      dispose(r);
    } finally {
      if (r.active && !stopping) {
        r.active = false;
        clearApprovals(s, r);
        changed(s, true);
      }
    }
  }

  function begin(s, text, receipt) {
    let r = runners.get(s.id);
    if (!r) {
      r = { controller: null, active: false, cancelled: false, questions: [] };
      runners.set(s.id, r);
    }
    r.active = true;
    r.cancelled = false;
    s.status = 'running';
    s.messages.push({ role: 'user', text });
    if (receipt) s.receipts.push(receipt);
    changed(s, true);
    if (unsaved.has(s.id)) {
      s.status = 'error';
      s.messages.push({ role: 'error', text: '会话存储失败，消息未发送。' });
      if (receipt) s.receipts.pop();
      runners.delete(s.id);
      r.active = false;
      dispose(r);
      changed(s, true);
      throw failure(507, '会话存储失败，消息未发送。');
    }
    void run(s, r, text);
  }

  function requireCapacity() {
    for (const id of [...unsaved]) flush(records.get(id));
    if (unsaved.size) throw failure(507, '会话存储不可用，请检查电脑端。');
    if ([...runners.values()].filter(r => r.active).length >= 6)
      throw failure(429, '同时运行的任务较多，请稍后再试。');
  }

  // Reuse the result when a phone retries a POST after losing connectivity.
  function checkReceipt(request, route, data) {
    const id = request.headers['idempotency-key'];
    if (id === undefined) return {};
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) throw failure(400, '操作编号无效。');
    const fields = [route, data.agentId || null, data.text];
    if (data.model) fields.push(data.model);
    const hash = digest(JSON.stringify(fields)).toString('hex');
    for (const s of records.values()) {
      const old = s.receipts.find(entry => entry.id === id);
      if (old) {
        if (old.hash !== hash) throw failure(409, '操作编号已用于另一条消息。');
        return { prior: s.id };
      }
    }
    return { receipt: { id, hash } };
  }

  async function api(req, res, route) {
    if (req.method === 'GET' && route === '/api/state') {
      const etag = '"' + instance + '-' + revision + '"';
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag });
        res.end();
        return;
      }
      const sessions = [...records.values()].sort((a,b) => b.updatedAt.localeCompare(a.updatedAt)).map(publicSession);
      json(res, 200, { agents, sessions, workspace, remoteLinks: [...savedLinks.links.values()], storageError: unsaved.size > 0 }, { ETag: etag });
      return;
    }
    if (req.method !== 'POST') throw failure(405, '不支持该请求方法。');
    const data = await readJson(req);
    if (stopping) throw failure(503, '电脑端服务正在关闭。');
    if (route === '/api/remote-links') {
      const link = officialLink(data);
      savedLinks.add(link);
      revision++;
      return json(res, 200, { id: link.id });
    }
    const removeLink = /^\/api\/remote-links\/([0-9a-f]{32})\/remove$/.exec(route);
    if (removeLink) {
      savedLinks.remove(removeLink[1]);
      revision++;
      return json(res, 200, { id: removeLink[1] });
    }
    if (route === '/api/sessions') {
      const text = messageText(data);
      const { prior, receipt } = checkReceipt(req, route, data);
      if (prior) return json(res, 200, { id: prior });
      const agent = agents.find(a => a.id === data.agentId && a.installed && a.mode === 'chat');
      if (!agent) throw failure(400, '该助手暂不可用。');
      const model = data.model;
      if (model !== undefined && model !== '' && (typeof model !== 'string' || !agent.models?.includes(model)))
        throw failure(400, '此助手未提供所选模型。');
      requireCapacity();
      if (runners.size >= 16) {
        const idle = [...records.values()].filter(s => runners.has(s.id) && !busy(s)).sort((a,b) => a.updatedAt.localeCompare(b.updatedAt))[0];
        if (idle) {
          dispose(runners.get(idle.id));
          runners.delete(idle.id);
          idle.status = 'archived';
          append(idle, 'event', '电脑端已释放较早的空闲助手进程，请新建会话继续工作。');
          changed(idle, true);
        }
      }
      const s = { id: randomUUID(), agentId: agent.id, title: Array.from(text.split(/\r?\n/)[0]).slice(0, 44).join(''), messages: [], receipts: [] };
      if (model) s.model = model;
      records.set(s.id, s);
      begin(s, text, receipt);
      return json(res, 201, { id: s.id });
    }
    const match = /^\/api\/sessions\/([0-9a-f-]{36})\/(messages|approve|cancel)$/.exec(route);
    const s = match && records.get(match[1]);
    if (!s) throw failure(404, '未找到会话。');
    const action = match[2];
    const r = runners.get(s.id);
    if (action === 'messages') {
      const text = messageText(data);
      const { prior, receipt } = checkReceipt(req, route, data);
      if (prior) return json(res, 200, { id: prior });
      if (!r) throw failure(409, '此会话已结束，请新建会话。');
      if (r.active) throw failure(409, '请等待当前回复完成。');
      requireCapacity();
      begin(s, text, receipt);
    } else if (action === 'approve') {
      const question = r?.questions[0];
      if (!question || data.approvalId !== question.view.id) throw failure(409, '该审批已过期。');
      const selected = question.view.options.find(option => option.id === data.optionId);
      if (!selected) throw failure(400, '审批选项无效。');
      r.questions.shift();
      append(s, 'event', '审批 · ' + selected.label + '\n' + question.view.description);
      showApproval(s, r);
      question.resolve(data.optionId);
    } else if (r?.active && !r.cancelled) {
      r.cancelled = true;
      clearApprovals(s, r);
      s.status = 'running';
      append(s, 'event', '正在停止回复…');
      try { await r.controller?.cancel(); } catch { dispose(r); }
    }
    json(res, 200, { id: s.id });
  }

  let internal;
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try {
      const hostHeader = req.headers.host;
      const routed = [internal, external].filter(Boolean).some(url => url.host === hostHeader);
      if (!routed) throw failure(403, '主机地址无效。');
      if (req.headers.origin && ![internal.origin, external?.origin].includes(req.headers.origin))
        throw failure(403, '请求来源无效。');
      if (!req.url.startsWith('/') || req.url.startsWith('//')) throw failure(400, '请求路径无效。');
      const pathname = new URL(req.url, internal).pathname;
      if (pathname.startsWith('/api/')) {
        const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(req.headers.authorization || '')?.[1];
        if (!token || !timingSafeEqual(digest(token), keyHash)) throw failure(401, '请使用电脑端的配对链接连接。');
        await api(req, res, pathname);
        return;
      }
      const file = staticFile(pathname);
      if (!file || !['GET','HEAD'].includes(req.method)) throw failure(404, '未找到页面。');
      const content = await readFile(path.join(web, file));
      res.writeHead(200, { 'Content-Type': mime[path.extname(file)] });
      res.end(req.method === 'HEAD' ? undefined : content);
    } catch (error) {
      if (!res.destroyed) json(res, error.status || 500, { error: error.status ? error.message : '服务暂时不可用。' });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      internal = new URL('http://' + (isIP(host) === 6 ? '[' + host + ']' : host) + ':' + server.address().port);
      resolve();
    });
  });
  async function close() {
    if (stopping) return;
    stopping = true;
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    const closing = [];
    for (const [id, r] of runners) {
      const s = records.get(id);
      if (r.active) append(s, 'event', '电脑端服务已关闭，本轮操作已中断。');
      clearApprovals(s, r);
      s.status = 'archived';
      changed(s, true);
      if (r.controller) closing.push(Promise.resolve().then(() => r.controller.close()));
    }
    runners.clear();
    for (const id of dirty.keys()) flush(records.get(id));
    await Promise.allSettled([...closing, closed]);
  }
  return { server, origin: internal.origin, pairUrl: (external || internal).origin + '/#key=' + key, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: {
      host: { type: 'string' }, port: { type: 'string' }, workspace: { type: 'string' },
      origin: { type: 'string' }, 'data-dir': { type: 'string' },
    } });
    const bridge = await startServer({ ...values, dataDir: values['data-dir'] });
    console.log('Pair: ' + bridge.pairUrl);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void bridge.close());
  } catch (error) {
    console.error('Trianon: ' + error.message);
    process.exitCode = 1;
  }
}

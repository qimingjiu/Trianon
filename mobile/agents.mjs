import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import { agentEnvironment } from './cli-env.mjs';

const windows = process.platform === 'win32';
const catalog = [
  {
    id: 'antigravity', name: 'Antigravity', command: 'agy',
    detail: '使用电脑上的 agy 和已有登录，在当前工作目录新建对话。',
    login: '请在电脑终端运行 agy 并完成登录。',
    url: 'https://antigravity.google.com/',
    remoteHint: '已有终端对话可输入 /remote-control，然后用同一 Google 账号打开官方面板。',
  },
  {
    id: 'kimi', name: 'Kimi Code', command: 'kimi',
    detail: '使用电脑上的 Kimi Code、新对话和已有模型配置。',
    login: '请在电脑终端运行 kimi login 或检查 Kimi 模型配置。',
    remoteHint: '已有 Kimi 终端对话可输入 /rc，手机扫描终端的设备二维码。官方远程访问需要使用同一付费 Kimi 账号。',
  },
  {
    id: 'opencode', name: 'OpenCode', command: 'opencode',
    detail: '使用电脑上 OpenCode 配置的模型，在当前工作目录新建对话。',
    login: '请在电脑终端运行 opencode auth login 或检查模型提供商配置。',
  },
  {
    id: 'codex', name: 'Codex', command: 'codex',
    detail: '通过本机 Codex CLI 新建对话，使用已有登录。',
    remoteHint: '使用 ChatGPT 移动应用的 Codex 或 Remote 入口可继续已配对电脑上的任务。',
  },
  {
    id: 'claude', name: 'Claude Code', command: 'claude',
    detail: '通过本机 Claude Code 新建对话，使用已有登录。',
    url: 'https://claude.ai/code',
    remoteHint: '已有终端对话可输入 /remote-control，然后用同一账号在官方面板选择该会话。',
  },
];

async function resolveExecutable(command) {
  const suffixes = windows ? ['.exe', '.cmd', '.bat'] : [''];
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const directory = entry.replace(/^"(.*)"$/, '$1');
    if (!path.isAbsolute(directory)) continue;
    for (const suffix of suffixes) {
      const filename = path.join(directory, command + suffix);
      try {
        if (!(await stat(filename)).isFile()) continue;
        await access(filename, windows ? constants.F_OK : constants.X_OK);
        return filename;
      } catch { /* Try the next PATH entry. */ }
    }
  }
  return null;
}

export async function discoverAgents(cwd = process.cwd()) {
  return Promise.all(catalog.map(async ({ command, login, ...agent }) => {
    const executable = await resolveExecutable(command);
    const result = { ...agent, installed: Boolean(executable), mode: 'chat' };
    if (agent.id === 'opencode' && executable) result.models = await listOpenCodeModels(executable, cwd);
    return result;
  }));
}

function launch(executable, cwd, agentId, command) {
  const env = agentEnvironment(agentId);
  const options = { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !windows };
  if (windows && /\.(cmd|bat)$/i.test(executable)) {
    // A batch wrapper needs cmd.exe. Only the validated local executable and
    // a fixed subcommand enter the command line. All prompts go over stdin.
    if (/["%!\r\n^&|<>]/.test(executable)) throw new Error('CLI 安装路径包含 Windows 批处理不支持的字符。');
    const cmd = path.join(process.env.SystemRoot, 'System32', 'cmd.exe');
    return spawn(cmd, ['/d', '/v:off', '/s', '/c', '""' + executable + '" ' + command + '"'], {
      ...options, windowsVerbatimArguments: true,
    });
  }
  return spawn(executable, [command], options);
}

async function listOpenCodeModels(executable, cwd) {
  try {
    const child = launch(executable, cwd, 'opencode', 'models');
    child.stdin.end();
    child.stderr.resume();
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', part => {
      if (output.length < 512 * 1024) output += part;
    });
    const code = await new Promise(resolve => {
      const timer = setTimeout(() => { stopProcessTree(child); resolve(null); }, 10_000);
      child.once('error', () => { clearTimeout(timer); resolve(null); });
      child.once('close', result => { clearTimeout(timer); resolve(result); });
    });
    if (code !== 0) return [];
    return [...new Set(output.trim().split(/\r?\n/).filter(id => /^[\w.-]+\/[\w.\-:/@+]+$/.test(id)))];
  } catch { return []; }
}

function stopProcessTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (windows) {
    const taskkill = path.join(process.env.SystemRoot, 'System32', 'taskkill.exe');
    const killer = spawn(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    killer.once('error', () => child.kill());
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
  }
}

function approvalDescription(call = {}) {
  const parts = [call.title || call.kind || '工具请求'];
  if (call.rawInput != null) parts.push(JSON.stringify(call.rawInput, null, 2));
  for (const location of call.locations || []) {
    if (typeof location.path === 'string') parts.push(location.path);
  }
  return parts.join('\n');
}

async function startAcp(agent, executable, { cwd, onText, onEvent, onApproval, model }) {
  const child = launch(executable, cwd, agent.id, 'acp');
  const pending = new Map();
  const approvals = new Map();
  let sequence = 0;
  let sessionId;
  let busy = false;
  let closed = false;
  let cancelling = false;
  let cancelTimer;
  let buffer = '';
  const initialized = new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

  function shutdown(error, terminate = true) {
    if (closed) return;
    closed = true;
    clearTimeout(cancelTimer);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
    approvals.clear();
    if (terminate) stopProcessTree(child);
    child.stdin.end();
  }

  function request(method, params, timeout) {
    if (closed) return Promise.reject(new Error('会话已关闭。'));
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => shutdown(new Error(agent.name + ' 响应超时，请重新连接。')), timeout);
      pending.set(id, { resolve, reject, timer });
      try { send({ method, id, params }); } catch (err) { shutdown(err); }
    });
  }

  function finishApproval(id, selected) {
    const options = approvals.get(id);
    if (!options) return;
    approvals.delete(id);
    const outcome = options.some(option => option.id === selected)
      ? { outcome: 'selected', optionId: selected }
      : { outcome: 'cancelled' };
    send({ id, result: { outcome } });
  }

  function handle(message) {
    if (closed) return;
    const { id, method, params } = message;
    if (!method) {
      const active = pending.get(id);
      if (!active) return;
      pending.delete(id);
      clearTimeout(active.timer);
      if (message.error) {
        const err = message.error;
        const detail = err.code === -32000 ? agent.login : (err.message || 'ACP 请求失败。');
        active.reject(new Error(detail));
      } else active.resolve(message.result);
      return;
    }
    if (method === 'session/request_permission' && id != null) {
      const options = (params?.options || []).filter(o => typeof o.optionId === 'string')
        .map(o => ({ id: o.optionId, label: o.name || o.optionId }));
      approvals.set(id, options);
      if (!sessionId || params.sessionId !== sessionId || cancelling || !onApproval) {
        finishApproval(id, null);
      } else {
        Promise.resolve().then(() => onApproval({
          id: String(id), options, description: approvalDescription(params.toolCall),
        })).then(choice => finishApproval(id, choice), () => finishApproval(id, null))
          .catch(err => shutdown(err));
      }
      return;
    }
    if (id != null) {
      send({ id, error: { code: -32601, message: 'Unsupported client method: ' + method } });
      return;
    }
    if (method !== 'session/update' || !sessionId || params?.sessionId !== sessionId) return;
    const update = params.update;
    switch (update?.sessionUpdate) {
      case 'agent_message_chunk':
        if (update.content?.type === 'text') onText?.(update.content.text);
        else if (update.content?.type) onEvent?.('收到内容 · ' + update.content.type);
        break;
      case 'tool_call':
      case 'tool_call_update':
        if (update.title || update.status) onEvent?.([update.title || update.toolCallId, update.status].filter(Boolean).join(' · '));
        break;
      case 'plan':
        if (Array.isArray(update.entries)) onEvent?.(update.entries.map(e => e.content).join('\n'));
        break;
      case 'session_info_update': {
        const retry = update._meta?.['opencode/retry'];
        if (retry?.attempt) {
          const reason = retry.error?.message || '模型暂时未响应';
          onEvent?.('模型正在重试（' + retry.attempt + '）· ' + String(reason).slice(0, 600));
        }
        break;
      }
    }
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', data => {
    try {
      buffer += data;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      if (buffer.length > 16 * 1024 * 1024) throw new Error('ACP 消息过大。');
      for (const line of lines) if (line.trim()) handle(JSON.parse(line));
    } catch (error) {
      shutdown(new Error(agent.name + ' 返回了无效的 ACP 消息。', { cause: error }));
    }
  });
  // Agent diagnostics can contain credentials and prompts. Keep them off the network.
  child.stderr.resume();
  child.stdin.on('error', err => shutdown(err));
  child.on('error', err => shutdown(err));
  child.on('close', (code, signal) => {
    if (closed) return;
    const message = agent.name + ' 进程已退出 (' + (code ?? signal) + ')。';
    shutdown(new Error(message), false);
    onEvent?.(message);
  });

  try {
    await initialized;
    const hello = await request('initialize', {
      protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: 'trianon-mobile', version: '1.0.0' },
    }, 30_000);
    if (hello?.protocolVersion !== 1) throw new Error('CLI 不支持 ACP v1。');
    const session = await request('session/new', { cwd, mcpServers: [] }, 60_000);
    if (typeof session?.sessionId !== 'string' || !session.sessionId) throw new Error('CLI 未返回会话编号。');
    sessionId = session.sessionId;
    if (model && agent.id === 'opencode') {
      const option = session.configOptions?.find(o => o.id === 'model');
      const models = option?.options?.flatMap(o => o.options ?? [o]).map(o => o.value) ?? [];
      if (!models.includes(model)) throw new Error('当前 OpenCode 会话不提供所选模型，请另选模型。');
      await request('session/set_config_option', { sessionId, configId: 'model', value: model }, 15_000);
    }
  } catch (error) {
    shutdown(error);
    throw error;
  }

  return {
    async prompt(text) {
      if (busy) throw new Error('请等待当前回复完成。');
      if (typeof text !== 'string' || !text.trim()) throw new Error('请输入消息。');
      busy = true;
      try {
        const response = await request('session/prompt', {
          sessionId, prompt: [{ type: 'text', text }],
        }, 60 * 60_000);
        if (response?.stopReason && response.stopReason !== 'end_turn') onEvent?.('回合结束 · ' + response.stopReason);
        return response;
      } finally {
        busy = false;
        cancelling = false;
        clearTimeout(cancelTimer);
      }
    },
    cancel() {
      if (closed || cancelling || (!busy && !approvals.size)) return;
      cancelling = true;
      for (const id of approvals.keys()) finishApproval(id, null);
      send({ method: 'session/cancel', params: { sessionId } });
      if (busy) cancelTimer = setTimeout(() => shutdown(new Error('代理未响应取消请求，已关闭会话。')), 10_000);
      else cancelling = false;
    },
    close() { shutdown(new Error('会话已关闭。')); },
  };
}

export async function startAgent(agentId, context) {
  const agent = catalog.find(item => item.id === agentId);
  if (!agent) throw new Error('未知的代理。');
  const executable = await resolveExecutable(agent.command);
  if (!executable) throw new Error('电脑上找不到 ' + agent.command + '。');
  if (!context?.cwd || !path.isAbsolute(context.cwd) || !(await stat(context.cwd)).isDirectory()) {
    throw new Error('工作目录无效。');
  }
  if (agentId === 'codex' || agentId === 'claude') {
    const { startCodex, startClaude } = await import('./native.mjs');
    const start = agentId === 'codex' ? startCodex : startClaude;
    return start({ ...context, executable });
  }
  return startAcp(agent, executable, context);
}
